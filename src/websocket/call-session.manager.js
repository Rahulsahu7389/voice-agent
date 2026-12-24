const WebSocket = require('ws');
const { normalizeE164Phone } = require('../config/campus');
const logger = require('../utils/logger');

// Keep latest 8 conversational turns (user + assistant = 16 messages).
const MAX_HISTORY_MESSAGES = 16;

/**
 * Manages active ConversationRelay call sessions keyed by `callSid` (fallback `sessionId`),
 * including sliding conversation history, AbortController barge-in state, and call metrics.
 */
function createCallSessionManager() {
  const sessions = new Map();

  function startSession({ callSid, sessionId, ws, callerFrom = null }) {
    if (sessions.has(callSid)) {
      logger.warn('Duplicate ConversationRelay setup ignored for active session', {
        callSid,
        sessionId,
      });
      return sessions.get(callSid);
    }

    const rawFrom = typeof callerFrom === 'string' && callerFrom.trim() ? callerFrom.trim() : null;
    const isSipCall = Boolean(rawFrom && /^sip:/i.test(rawFrom));
    const contactPhone = normalizeE164Phone(rawFrom);

    const session = {
      callSid,
      sessionId,
      ws,
      callerFrom: rawFrom,
      contactPhone,
      isSipCall,
      history: [],
      activeTicketId: null,
      pendingConfirmation: null,
      turnId: 0,
      abortController: null,
      startedAt: new Date(),
      createdAt: Date.now(),
      turnCount: 0,
      outcomes: [],
      metrics: {
        llmTtftMsSum: 0,
        llmTtftCount: 0,
        maxDbMs: 0,
        bargeInCount: 0,
      },
      cleanedUp: false,
    };

    sessions.set(callSid, session);

    logger.info('ConversationRelay session created', {
      callSid,
      sessionId,
      isSipCall,
      hasKnownPhone: Boolean(contactPhone),
      activeSessions: sessions.size,
    });

    return session;
  }

  function abortActiveTurn(session) {
    if (session && session.abortController) {
      try {
        session.abortController.abort();
      } catch {
        // Ignore abort errors.
      }
      session.abortController = null;
    }
  }

  function beginTurn(callSid) {
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return null;
    }

    abortActiveTurn(session);
    session.turnId += 1;
    session.turnCount += 1;
    session.abortController = new AbortController();

    return {
      session,
      turnId: session.turnId,
      signal: session.abortController.signal,
    };
  }

  function isTurnActive(callSid, turnId) {
    const session = sessions.get(callSid);
    return Boolean(session && !session.cleanedUp && session.turnId === turnId);
  }

  function handleInterrupt(callSid, utteranceUntilInterrupt) {
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return;
    }

    abortActiveTurn(session);
    // Bump turnId so any late async chunk from the interrupted turn is dropped.
    session.turnId += 1;
    session.metrics.bargeInCount += 1;

    if (typeof utteranceUntilInterrupt === 'string' && utteranceUntilInterrupt.trim()) {
      const truncated = utteranceUntilInterrupt.trim();
      const last = session.history[session.history.length - 1];
      if (last && last.role === 'assistant') {
        last.content = truncated;
      } else {
        appendHistory(callSid, 'assistant', truncated);
      }
    }
  }

  function appendHistory(callSid, role, content) {
    const session = sessions.get(callSid);
    if (!session || !content) return;

    session.history.push({ role, content });
    while (session.history.length > MAX_HISTORY_MESSAGES) {
      session.history.shift();
    }
  }

  function setActiveTicket(callSid, ticketId) {
    const session = sessions.get(callSid);
    if (session && ticketId) {
      session.activeTicketId = ticketId;
    }
  }

  function recordOutcome(callSid, tag) {
    const session = sessions.get(callSid);
    if (session && tag && !session.outcomes.includes(tag)) {
      session.outcomes.push(tag);
    }
  }

  function recordTtft(callSid, ms) {
    const session = sessions.get(callSid);
    if (session && typeof ms === 'number' && ms >= 0) {
      session.metrics.llmTtftMsSum += ms;
      session.metrics.llmTtftCount += 1;
    }
  }

  function recordDbMs(callSid, ms) {
    const session = sessions.get(callSid);
    if (session && typeof ms === 'number' && ms > session.metrics.maxDbMs) {
      session.metrics.maxDbMs = ms;
    }
  }

  function buildCallLog(callSid) {
    const session = sessions.get(callSid);
    if (!session) return null;

    const endedAt = new Date();
    const avgLlmTtftMs = session.metrics.llmTtftCount > 0
      ? Math.round(session.metrics.llmTtftMsSum / session.metrics.llmTtftCount)
      : null;

    return {
      callSid: session.callSid,
      callerFrom: session.callerFrom,
      startedAt: session.startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt.getTime() - session.startedAt.getTime()),
      turnCount: session.turnCount,
      outcomes: session.outcomes,
      metrics: {
        avgLlmTtftMs,
        maxDbMs: session.metrics.maxDbMs,
        bargeInCount: session.metrics.bargeInCount,
      },
    };
  }

  function removeSession(callSid, reason = 'ws_close') {
    if (!callSid) return;
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return;
    }

    abortActiveTurn(session);
    session.cleanedUp = true;
    sessions.delete(callSid);

    logger.info('ConversationRelay session cleaned up', {
      callSid,
      sessionId: session.sessionId,
      reason,
      turnCount: session.turnCount,
      bargeInCount: session.metrics.bargeInCount,
      activeSessions: sessions.size,
    });
  }

  async function closeAllSessions() {
    if (sessions.size === 0) {
      return;
    }

    logger.info('Closing all active ConversationRelay sessions', { count: sessions.size });

    for (const [callSid, session] of sessions.entries()) {
      abortActiveTurn(session);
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
    beginTurn,
    isTurnActive,
    handleInterrupt,
    appendHistory,
    setActiveTicket,
    recordOutcome,
    recordTtft,
    recordDbMs,
    buildCallLog,
    removeSession,
    closeAllSessions,
    getActiveSessionCount,
    getSession,
  };
}

module.exports = {
  createCallSessionManager,
  MAX_HISTORY_MESSAGES,
};
