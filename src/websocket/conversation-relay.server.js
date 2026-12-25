const { WebSocketServer, WebSocket } = require('ws');
const defaultAgentService = require('../services/agent.service');
const defaultCallLogService = require('../services/call-log.service');
const { WELCOME_GREETING } = require('../controllers/voice.controller');
const {
  estimateTtsDurationMs,
  SILENCE_CHECKIN_MS,
  SILENCE_HANGUP_AFTER_CHECKIN_MS,
} = require('./call-session.manager');
const logger = require('../utils/logger');

const SILENCE_CHECKIN_TEXT =
  'Are you still there? I can help with electrical, furniture, or cleaning issues for your hostel room.';
const SILENCE_HANGUP_TEXT =
  "I haven't heard back, so I'll end the call now. Feel free to call again whenever you need hostel maintenance.";

function sendRelayText(ws, token, last = false) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }

  ws.send(
    JSON.stringify({
      type: 'text',
      token,
      last,
    })
  );
  return true;
}

function sendRelayEnd(ws) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }

  ws.send(JSON.stringify({ type: 'end' }));
  return true;
}

function isUnclearPrompt(rawPrompt) {
  if (typeof rawPrompt !== 'string') return true;
  const trimmed = rawPrompt.trim();
  if (trimmed.length < 2) return true;
  const meaningful = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '');
  return meaningful.length < 2;
}

function createConversationRelayServer(
  httpServer,
  sessionManager,
  {
    relayPath = '/media',
    agentService = defaultAgentService,
    callLogService = defaultCallLogService,
    silenceCheckinMs = SILENCE_CHECKIN_MS,
    silenceHangupAfterCheckinMs = SILENCE_HANGUP_AFTER_CHECKIN_MS,
    ttsDurationEstimator = estimateTtsDurationMs,
  } = {}
) {
  const wss = new WebSocketServer({ noServer: true });
  let isShuttingDown = false;

  httpServer.on('upgrade', (request, socket, head) => {
    if (isShuttingDown) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    let pathname;
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== relayPath) {
      logger.warn('Rejected WebSocket upgrade on unsupported path', { pathname, expectedPath: relayPath });
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws) => {
    let callSid = null;
    let sessionId = null;

    logger.info('ConversationRelay WebSocket connection established');

    function scheduleSilenceMonitor(spokenText) {
      if (!callSid || ws.readyState !== WebSocket.OPEN) {
        return;
      }

      const session = sessionManager.getSession(callSid);
      if (!session || session.cleanedUp) {
        return;
      }

      const baseDelay = session.silence.stage === 0 ? silenceCheckinMs : silenceHangupAfterCheckinMs;
      const delayMs = ttsDurationEstimator(spokenText) + baseDelay;

      sessionManager.armSilenceTimer(callSid, delayMs, (activeSession) => {
        if (activeSession.cleanedUp || activeSession.abortController || ws.readyState !== WebSocket.OPEN) {
          return;
        }

        if (activeSession.silence.stage === 0) {
          activeSession.silence.stage = 1;
          sendRelayText(ws, SILENCE_CHECKIN_TEXT, true);
          logger.info('silence_checkin_sent', {
            callSid: activeSession.callSid,
            sessionId: activeSession.sessionId,
          });
          scheduleSilenceMonitor(SILENCE_CHECKIN_TEXT);
        } else {
          sendRelayText(ws, SILENCE_HANGUP_TEXT, true);
          logger.info('silence_hangup_sent', {
            callSid: activeSession.callSid,
            sessionId: activeSession.sessionId,
          });
          sessionManager.recordOutcome(activeSession.callSid, 'ended:silence_timeout');
          sendRelayEnd(ws);
        }
      });
    }

    function cleanup(reason) {
      if (!callSid) return;
      sessionManager.clearSilenceTimer(callSid, reason);
      const callLog = sessionManager.buildCallLog(callSid);
      if (callLog) {
        callLogService.saveCallLog(callLog);
      }
      sessionManager.removeSession(callSid, reason);
    }

    ws.on('message', (rawMessage) => {
      let message;
      try {
        message = JSON.parse(rawMessage.toString('utf8'));
      } catch (err) {
        logger.warn('Ignoring malformed JSON message from ConversationRelay WebSocket', {
          callSid,
          sessionId,
          error: err.message,
        });
        return;
      }

      if (!message || typeof message.type !== 'string') {
        logger.warn('Ignoring ConversationRelay message without type field', {
          callSid,
          sessionId,
        });
        return;
      }

      switch (message.type) {
        case 'setup': {
          callSid = message.callSid || message.sessionId || null;
          sessionId = message.sessionId || callSid;
          const callerFrom = message.from || (message.customParameters && message.customParameters.from) || null;

          logger.info('ConversationRelay setup received', {
            callSid,
            sessionId,
            direction: message.direction,
            isSipCall: Boolean(callerFrom && /^sip:/i.test(callerFrom)),
          });

          if (callSid) {
            sessionManager.startSession({ callSid, sessionId, ws, callerFrom });
            scheduleSilenceMonitor(WELCOME_GREETING);
          }
          break;
        }

        case 'prompt': {
          if (message.last === false || !callSid) {
            break;
          }

          // Pause/clear silence timer immediately on caller speech.
          sessionManager.clearSilenceTimer(callSid, 'prompt');
          sessionManager.resetSilenceStage(callSid);

          const rawPrompt = typeof message.voicePrompt === 'string' ? message.voicePrompt : '';
          const voicePrompt = rawPrompt.trim();

          // Hard call duration / turn-count guardrails (zero LLM/DB cost).
          const limitReason = sessionManager.getCallLimitReason(callSid);
          if (limitReason) {
            logger.warn('ConversationRelay call limit reached; ending call', {
              callSid,
              sessionId,
              limitReason,
            });
            sessionManager.recordOutcome(callSid, `ended:${limitReason}`);
            sendRelayText(
              ws,
              'We have reached the maximum time for this call. Please call back if you need further help. Goodbye.',
              true
            );
            sendRelayEnd(ws);
            break;
          }

          // Unclear / empty / garbled speech guardrail (handled locally without calling Groq).
          if (isUnclearPrompt(rawPrompt)) {
            const count = sessionManager.incrementUnclear(callSid);
            logger.info('ConversationRelay unclear prompt handled locally', {
              callSid,
              sessionId,
              unclearCount: count,
              rawLength: voicePrompt.length,
            });

            if (count === 1) {
              const msg = "Sorry, I didn't catch that. You can report an electrical, furniture, or cleaning issue, or cancel a booking.";
              sendRelayText(ws, msg, true);
              scheduleSilenceMonitor(msg);
            } else if (count === 2) {
              const msg = 'Please say electrical, furniture, cleaning, or cancel.';
              sendRelayText(ws, msg, true);
              scheduleSilenceMonitor(msg);
            } else {
              sessionManager.recordOutcome(callSid, 'ended:unclear_speech');
              sendRelayText(
                ws,
                'I still cannot hear you clearly, so I will end the call now. Please call back with a clear connection. Goodbye.',
                true
              );
              sendRelayEnd(ws);
            }
            break;
          }

          sessionManager.resetUnclear(callSid);
          const turn = sessionManager.beginTurn(callSid);
          if (!turn) {
            break;
          }

          const { session, turnId, signal, promptTs, prevPromptTs, interruptToPromptMs } = turn;

          logger.info('ConversationRelay prompt received', {
            callSid,
            sessionId,
            turnId,
            promptTs,
            interruptToPromptMs,
            lang: message.lang,
            voicePrompt,
          });

          const checkActive = () => sessionManager.isTurnActive(callSid, turnId);
          const sendToken = (token, last) => {
            if (!checkActive()) return false;
            return sendRelayText(ws, token, last);
          };

          agentService
            .handleUserTurn({
              session,
              sessionManager,
              userText: voicePrompt,
              turnId,
              promptTs,
              prevPromptTs,
              signal,
              sendToken,
              isTurnActive: checkActive,
            })
            .then((outcome) => {
              if (!outcome || outcome.aborted || !checkActive()) {
                return;
              }
              if (outcome.endCall) {
                sessionManager.recordOutcome(callSid, `ended:${outcome.endReason || 'no_context_limit'}`);
                sendRelayEnd(ws);
              } else {
                scheduleSilenceMonitor(outcome.spokenText);
              }
            })
            .catch((err) => {
              if (!checkActive()) {
                return;
              }
              logger.error('Error handling ConversationRelay turn', {
                callSid,
                sessionId,
                turnId,
                error: err.message,
              });
              // Do not count internal errors toward MAX_TURNS_PER_CALL.
              sessionManager.markTurnCompleted(callSid, { countTurn: false });
              const errMsg = 'Sorry, I ran into a temporary issue. Please repeat that in a moment.';
              sendToken(errMsg, true);
              scheduleSilenceMonitor(errMsg);
            });
          break;
        }

        case 'interrupt': {
          // Abort in-flight LLM stream, bump turnId, and clear silence timer synchronously before logging.
          const interruptTs = callSid
            ? sessionManager.handleInterrupt(callSid, message.utteranceUntilInterrupt)
            : Date.now();

          logger.info('ConversationRelay interrupt received', {
            callSid,
            sessionId,
            interruptTs,
            utteranceUntilInterrupt: message.utteranceUntilInterrupt,
            durationUntilInterruptMs: message.durationUntilInterruptMs,
          });
          break;
        }

        case 'dtmf': {
          if (callSid) {
            sessionManager.clearSilenceTimer(callSid, 'dtmf');
            sessionManager.resetSilenceStage(callSid);
            const s = sessionManager.getSession(callSid);
            if (s && !s.abortController) {
              scheduleSilenceMonitor('');
            }
          }
          logger.info('ConversationRelay dtmf received', {
            callSid,
            sessionId,
            digit: message.digit,
          });
          break;
        }

        case 'error': {
          logger.error('ConversationRelay error event received', {
            callSid,
            sessionId,
            description: message.description,
          });
          break;
        }

        default: {
          logger.info('Ignoring unhandled ConversationRelay event', {
            callSid,
            sessionId,
            type: message.type,
          });
          break;
        }
      }
    });

    ws.on('close', (code, reason) => {
      const reasonText = reason ? reason.toString('utf8') : undefined;
      logger.info('ConversationRelay WebSocket disconnected', {
        callSid,
        sessionId,
        code,
        reason: reasonText,
      });

      cleanup(`ws_close_${code}`);
    });

    ws.on('error', (err) => {
      logger.error('ConversationRelay WebSocket error', {
        callSid,
        sessionId,
        error: err.message,
      });

      cleanup('ws_error');
    });
  });

  function rejectNewConnections() {
    isShuttingDown = true;
  }

  function close() {
    isShuttingDown = true;
    return new Promise((resolve) => {
      for (const client of wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          client.terminate();
        }
      }
      wss.close(() => {
        logger.info('ConversationRelay WebSocket server closed');
        resolve();
      });
    });
  }

  return {
    wss,
    rejectNewConnections,
    close,
  };
}

module.exports = {
  createConversationRelayServer,
  SILENCE_CHECKIN_TEXT,
  SILENCE_HANGUP_TEXT,
};
