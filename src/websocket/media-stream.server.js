const { WebSocketServer } = require('ws');
const logger = require('../utils/logger');

const EXPECTED_SAMPLE_RATE = 8000;
const EXPECTED_CHANNELS = 1;
const SUPPORTED_ENCODINGS = new Set(['audio/x-mulaw', 'mulaw']);
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isValidMediaFormat(mediaFormat) {
  if (!mediaFormat || typeof mediaFormat !== 'object') {
    return false;
  }

  return (
    SUPPORTED_ENCODINGS.has(mediaFormat.encoding) &&
    Number(mediaFormat.sampleRate) === EXPECTED_SAMPLE_RATE &&
    Number(mediaFormat.channels) === EXPECTED_CHANNELS
  );
}

function decodeBase64Audio(payload) {
  if (typeof payload !== 'string' || payload.length === 0) {
    return null;
  }

  const normalized = payload.trim();
  if (normalized.length === 0 || normalized.length % 4 !== 0 || !BASE64_PATTERN.test(normalized)) {
    return null;
  }

  const buffer = Buffer.from(normalized, 'base64');
  if (buffer.length === 0) {
    return null;
  }

  return buffer;
}

function createMediaStreamServer(httpServer, sessionManager) {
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

    if (pathname !== '/media') {
      logger.warn('Rejected WebSocket upgrade on unsupported path', { pathname });
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws) => {
    let callSid = null;
    let streamSid = null;
    let firstMediaLogged = false;

    logger.info('Twilio WebSocket connection established');

    ws.on('message', (rawMessage) => {
      let message;
      try {
        message = JSON.parse(rawMessage.toString('utf8'));
      } catch (err) {
        logger.warn('Ignoring malformed JSON message from Twilio WebSocket', {
          callSid,
          streamSid,
          error: err.message,
        });
        return;
      }

      if (!message || typeof message.event !== 'string') {
        logger.warn('Ignoring Twilio WebSocket message without event field', {
          callSid,
          streamSid,
        });
        return;
      }

      switch (message.event) {
        case 'connected': {
          logger.info('Twilio Media Stream connected event received', {
            protocol: message.protocol,
            version: message.version,
          });
          break;
        }

        case 'start': {
          const startMeta = message.start || {};
          const incomingStreamSid = startMeta.streamSid || message.streamSid;
          const incomingCallSid =
            startMeta.callSid ||
            (startMeta.customParameters && startMeta.customParameters.callId);

          if (!incomingCallSid || !incomingStreamSid) {
            logger.warn('Twilio Start event missing callSid or streamSid', {
              callSid: incomingCallSid,
              streamSid: incomingStreamSid,
            });
            return;
          }

          if (callSid) {
            logger.warn('Duplicate Start event ignored on existing WebSocket connection', {
              callSid,
              streamSid,
              duplicateStreamSid: incomingStreamSid,
            });
            return;
          }

          if (!isValidMediaFormat(startMeta.mediaFormat)) {
            logger.error('Unsupported Twilio media format', {
              callSid: incomingCallSid,
              streamSid: incomingStreamSid,
              mediaFormat: startMeta.mediaFormat,
            });
            ws.close(1003, 'Unsupported media format');
            return;
          }

          callSid = incomingCallSid;
          streamSid = incomingStreamSid;

          logger.info('Twilio Start event received', {
            callSid,
            streamSid,
            tracks: startMeta.tracks,
            mediaFormat: startMeta.mediaFormat,
          });

          sessionManager.startSession({
            callSid,
            streamSid,
            twilioSocket: ws,
          });
          break;
        }

        case 'media': {
          if (!callSid) {
            logger.warn('Media event received before Start event', {
              streamSid: message.streamSid,
            });
            return;
          }

          const media = message.media;
          if (!media || typeof media !== 'object') {
            logger.warn('Malformed Twilio media event payload', { callSid, streamSid });
            return;
          }

          // Only forward inbound caller audio; ignore outbound/other tracks.
          if (media.track && media.track !== 'inbound') {
            return;
          }

          const audioBuffer = decodeBase64Audio(media.payload);
          if (!audioBuffer) {
            logger.warn('Ignoring invalid or empty Base64 audio payload', {
              callSid,
              streamSid,
              chunk: media.chunk,
            });
            return;
          }

          if (!firstMediaLogged) {
            firstMediaLogged = true;
            logger.info('First inbound audio chunk received from Twilio', {
              callSid,
              streamSid,
              bytes: audioBuffer.length,
            });
          }

          sessionManager.forwardAudio(callSid, audioBuffer);
          break;
        }

        case 'stop': {
          const stopCallSid = callSid || (message.stop && message.stop.callSid);
          const stopStreamSid = streamSid || message.streamSid;

          logger.info('Twilio Stop event received', {
            callSid: stopCallSid,
            streamSid: stopStreamSid,
          });

          if (stopCallSid) {
            sessionManager.stopSession(stopCallSid, 'twilio_stop');
          }
          break;
        }

        default: {
          logger.info('Ignoring unhandled Twilio WebSocket event', {
            callSid,
            streamSid,
            event: message.event,
          });
          break;
        }
      }
    });

    ws.on('close', (code, reason) => {
      const reasonText = reason ? reason.toString('utf8') : undefined;
      logger.info('Twilio WebSocket disconnected', {
        callSid,
        streamSid,
        code,
        reason: reasonText,
      });

      if (callSid) {
        sessionManager.handleTwilioDisconnect(callSid, `ws_close_${code}`);
      }
    });

    ws.on('error', (err) => {
      logger.error('Twilio WebSocket error', {
        callSid,
        streamSid,
        error: err.message,
      });

      if (callSid) {
        sessionManager.handleTwilioDisconnect(callSid, 'ws_error');
      }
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
        logger.info('WebSocket server closed');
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
  createMediaStreamServer,
};
