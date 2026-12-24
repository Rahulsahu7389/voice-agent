const { WebSocketServer, WebSocket } = require('ws');
const defaultAgentService = require('../services/agent.service');
const defaultCallLogService = require('../services/call-log.service');
const logger = require('../utils/logger');

function sendRelayText(ws, { callSid, sessionId, token, last = false }) {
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

function createConversationRelayServer(
  httpServer,
  sessionManager,
  {
    relayPath = '/media',
    agentService = defaultAgentService,
    callLogService = defaultCallLogService,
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

    function cleanup(reason) {
      if (!callSid) return;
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
          }
          break;
        }

        case 'prompt': {
          const voicePrompt = typeof message.voicePrompt === 'string' ? message.voicePrompt.trim() : '';

          logger.info('ConversationRelay prompt received', {
            callSid,
            sessionId,
            lang: message.lang,
            last: message.last,
            voicePrompt,
          });

          if (!voicePrompt || message.last === false || !callSid) {
            break;
          }

          const turn = sessionManager.beginTurn(callSid);
          if (!turn) {
            break;
          }

          const { session, turnId, signal } = turn;
          const checkActive = () => sessionManager.isTurnActive(callSid, turnId);
          const sendToken = (token, last) => {
            if (!checkActive()) return false;
            return sendRelayText(ws, { callSid, sessionId, token, last });
          };

          agentService
            .handleUserTurn({
              session,
              sessionManager,
              userText: voicePrompt,
              turnId,
              signal,
              sendToken,
              isTurnActive: checkActive,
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
              sendToken(
                'Sorry, I ran into a temporary issue. Please repeat that in a moment.',
                true
              );
            });
          break;
        }

        case 'interrupt': {
          logger.info('ConversationRelay interrupt received', {
            callSid,
            sessionId,
            utteranceUntilInterrupt: message.utteranceUntilInterrupt,
            durationUntilInterruptMs: message.durationUntilInterruptMs,
          });

          if (callSid) {
            sessionManager.handleInterrupt(callSid, message.utteranceUntilInterrupt);
          }
          break;
        }

        case 'dtmf': {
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
};
