const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
const env = require('../config/env');
const logger = require('../utils/logger');

const DEEPGRAM_LIVE_OPTIONS = Object.freeze({
  model: 'nova-3',
  encoding: 'mulaw',
  sample_rate: 8000,
  channels: 1,
  interim_results: true,
  smart_format: true,
  punctuate: true,
  endpointing: 300,
});

function formatDeepgramError(err) {
  if (!err) return 'Unknown Deepgram error';
  if (typeof err === 'string') return err;
  if (err.message) return err.message;
  if (err.error && err.error.message) return err.error.message;
  if (err.type) return `Deepgram WebSocket event error (${err.type})`;
  return 'Unexpected Deepgram error';
}

function isConnectionOpen(connection) {
  return Boolean(connection && typeof connection.isConnected === 'function' && connection.isConnected());
}

function getBufferedAmount(connection) {
  if (!connection || !connection.conn || typeof connection.conn.bufferedAmount !== 'number') {
    return 0;
  }
  return connection.conn.bufferedAmount;
}

function createLiveConnection({ callSid, streamSid, onOpen, onTranscript, onError, onClose }) {
  const client = createClient(env.deepgramApiKey);
  const connection = client.listen.live({ ...DEEPGRAM_LIVE_OPTIONS });

  connection.on(LiveTranscriptionEvents.Open, () => {
    logger.info('Deepgram live connection opened', { callSid, streamSid });
    if (onOpen) {
      onOpen();
    }
  });

  connection.on(LiveTranscriptionEvents.Transcript, (data) => {
    const alternative = data && data.channel && data.channel.alternatives && data.channel.alternatives[0];
    const text = alternative && typeof alternative.transcript === 'string' ? alternative.transcript.trim() : '';

    if (!text) {
      return;
    }

    const isFinal = Boolean(data.is_final);
    const speechFinal = typeof data.speech_final === 'boolean' ? data.speech_final : undefined;
    const confidence = typeof alternative.confidence === 'number' ? alternative.confidence : undefined;

    if (onTranscript) {
      onTranscript({
        text,
        isFinal,
        speechFinal,
        confidence,
      });
    }
  });

  connection.on(LiveTranscriptionEvents.Error, (err) => {
    const message = formatDeepgramError(err);
    logger.error('Deepgram live connection error', {
      callSid,
      streamSid,
      error: message,
    });
    if (onError) {
      onError(new Error(message));
    }
  });

  connection.on(LiveTranscriptionEvents.Close, (event) => {
    logger.info('Deepgram live connection closed', {
      callSid,
      streamSid,
      code: event && event.code,
    });
    if (onClose) {
      onClose(event);
    }
  });

  return connection;
}

function sendAudio(connection, audioBuffer) {
  if (!isConnectionOpen(connection)) {
    return false;
  }
  connection.send(audioBuffer);
  return true;
}

function forceClose(connection) {
  if (!connection) {
    return;
  }
  try {
    connection.disconnect();
  } catch {
    // Ignore errors during forced socket teardown.
  }
}

function finalizeAndClose(connection, { callSid, streamSid, closeTimeoutMs = 2000 } = {}) {
  if (!connection) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      logger.warn('Deepgram close timeout elapsed; forcing disconnect', { callSid, streamSid });
      forceClose(connection);
      finish();
    }, closeTimeoutMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    connection.once(LiveTranscriptionEvents.Close, finish);

    if (isConnectionOpen(connection)) {
      try {
        connection.finalize();
        connection.requestClose();
      } catch (err) {
        logger.warn('Failed to send Deepgram finalize/close; forcing disconnect', {
          callSid,
          streamSid,
          error: err.message,
        });
        forceClose(connection);
        finish();
      }
    } else {
      forceClose(connection);
      finish();
    }
  });
}

module.exports = {
  DEEPGRAM_LIVE_OPTIONS,
  createLiveConnection,
  isConnectionOpen,
  getBufferedAmount,
  sendAudio,
  finalizeAndClose,
  forceClose,
};
