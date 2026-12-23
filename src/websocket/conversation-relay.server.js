const { WebSocketServer, WebSocket } = require('ws');
const logger = require('../utils/logger');

function sendRelayText(ws, { callSid, sessionId, token, last = true }) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    logger.warn('Cannot send ConversationRelay text: WebSocket not open', {
      callSid,
      sessionId,
    });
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

function createConversationRelayServer(httpServer, sessionManager, { relayPath = '/media' } = {}) {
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

          logger.info('ConversationRelay setup received', {
            callSid,
            sessionId,
            direction: message.direction,
            customParameters: message.customParameters,
          });

          if (callSid) {
            sessionManager.startSession({ callSid, sessionId, ws });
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

          if (!voicePrompt || message.last === false) {
            break;
          }

          const reply = `You said: ${voicePrompt}`;
          const sent = sendRelayText(ws, {
            callSid,
            sessionId,
            token: reply,
            last: true,
          });

          if (sent) {
            logger.info('ConversationRelay reply sent', {
              callSid,
              sessionId,
              reply,
            });
          }
          break;
        }

        case 'interrupt': {
          logger.info('ConversationRelay interrupt received', {
            callSid,
            sessionId,
            utteranceUntilInterrupt: message.utteranceUntilInterrupt,
            durationUntilInterruptMs: message.durationUntilInterruptMs,
          });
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

      sessionManager.removeSession(callSid, `ws_close_${code}`);
    });

    ws.on('error', (err) => {
      logger.error('ConversationRelay WebSocket error', {
        callSid,
        sessionId,
        error: err.message,
      });

      sessionManager.removeSession(callSid, 'ws_error');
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
