const WebSocket = require('ws');
const logger = require('../utils/logger');

/**
 * Manages active ConversationRelay call sessions keyed by `callSid` (fallback `sessionId`).
 * No audio buffers or external STT connections are held here; Twilio handles STT/TTS.
 */
function createCallSessionManager() {
  const sessions = new Map();

  function startSession({ callSid, sessionId, ws }) {
    if (sessions.has(callSid)) {
      logger.warn('Duplicate ConversationRelay setup ignored for active session', {
        callSid,
        sessionId,
      });
      return sessions.get(callSid);
    }

    const session = {
      callSid,
      sessionId,
      ws,
      createdAt: Date.now(),
      cleanedUp: false,
    };

    sessions.set(callSid, session);

    logger.info('ConversationRelay session created', {
      callSid,
      sessionId,
      activeSessions: sessions.size,
    });

    return session;
  }

  function removeSession(callSid, reason = 'ws_close') {
    if (!callSid) return;
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return;
    }

    session.cleanedUp = true;
    sessions.delete(callSid);

    logger.info('ConversationRelay session cleaned up', {
      callSid,
      sessionId: session.sessionId,
      reason,
      activeSessions: sessions.size,
    });
  }

  async function closeAllSessions() {
    if (sessions.size === 0) {
      return;
    }

    logger.info('Closing all active ConversationRelay sessions', { count: sessions.size });

    for (const [callSid, session] of sessions.entries()) {
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        try {
          session.ws.close(1001, 'Server shutting down');
        } catch {
          // Ignore socket close errors during shutdown.
        }
      }
      removeSession(callSid, 'server_shutdown');
    }
  }

  function getActiveSessionCount() {
    return sessions.size;
  }

  function getSession(callSid) {
    return sessions.get(callSid);
  }

  return {
    startSession,
    removeSession,
    closeAllSessions,
    getActiveSessionCount,
    getSession,
  };
}

module.exports = {
  createCallSessionManager,
};
