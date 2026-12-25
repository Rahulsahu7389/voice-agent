const WebSocket = require('ws');
const { normalizeE164Phone } = require('../config/campus');
const logger = require('../utils/logger');

// Keep latest 3 user + 3 assistant turns (6 messages) to keep per-turn token usage low.
const MAX_HISTORY_MESSAGES = 6;
const MAX_CALL_DURATION_MS = 240000;
const MAX_TURNS_PER_CALL = 25;
const MAX_UNCLEAR_STREAK = 3;
const MAX_NO_CONTEXT_STRIKES = 3;
const FRAGMENT_WINDOW_MS = 1000;

const SILENCE_CHECKIN_MS = 10000;
const SILENCE_HANGUP_AFTER_CHECKIN_MS = 10000;

function estimateTtsDurationMs(text) {
  const len = typeof text === 'string' ? text.length : 0;
  return 800 + Math.round(len * 65);
}

/**
 * Manages active ConversationRelay call sessions keyed by `callSid` (fallback `sessionId`),
 * including deterministic conversation state, sliding history, AbortController barge-in,
 * two-stage silence timers, and call metrics.
 */
function createCallSessionManager() {
  const sessions = new Map();

  function clearSilenceTimer(callSid, reason = 'cleared') {
    const session = sessions.get(callSid);
    if (!session || !session.silence || !session.silence.timer) {
      return false;
    }

    clearTimeout(session.silence.timer);
    session.silence.timer = null;
    logger.info('silence_timer_cleared', {
      callSid,
      sessionId: session.sessionId,
      reason,
      silenceStage: session.silence.stage,
    });
    return true;
  }

  function resetSilenceStage(callSid) {
    const session = sessions.get(callSid);
    if (session && session.silence) {
      session.silence.stage = 0;
    }
  }

  function armSilenceTimer(callSid, delayMs, onTimeout) {
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return;
    }

    clearSilenceTimer(callSid, 'rearmed');

    const timer = setTimeout(() => {
      const current = sessions.get(callSid);
      if (!current || current.cleanedUp) {
        return;
      }
      current.silence.timer = null;
      onTimeout(current);
    }, Math.max(0, delayMs));

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    session.silence.timer = timer;
  }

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
      state: {
        stage: 'IDLE',
        hasRelevantContext: false,
        noContextStrikes: 0,
        lastTurnCompletedAt: null,
        lastStrikeAt: null,
        lastPromptTs: null,
        draft: {
          intent: null,
          category: null,
          hostelBlock: null,
          roomNumber: null,
          issueSummary: null,
          scheduledDate: null,
          slotId: null,
        },
        pendingAction: null,
        activeTicket: null,
      },
      silence: {
        stage: 0,
        timer: null,
      },
      activeTicket: null,
      activeTicketId: null,
      lastActionSummary: null,
      availabilityCache: new Map(),
      turnId: 0,
      abortController: null,
      lastInterruptTs: null,
      unclearCount: 0,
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
    const promptTs = Date.now();
    const interruptToPromptMs = session.lastInterruptTs ? promptTs - session.lastInterruptTs : null;
    session.lastInterruptTs = null;
    const prevPromptTs = session.state.lastPromptTs;
    session.state.lastPromptTs = promptTs;

    session.turnId += 1;
    session.abortController = new AbortController();

    return {
      session,
      turnId: session.turnId,
      signal: session.abortController.signal,
      promptTs,
      prevPromptTs,
      interruptToPromptMs,
    };
  }

  function isTurnActive(callSid, turnId) {
    const session = sessions.get(callSid);
    return Boolean(session && !session.cleanedUp && session.turnId === turnId);
  }

  function markTurnCompleted(callSid, { countTurn = true } = {}) {
    const session = sessions.get(callSid);
    if (!session) return;
    session.state.lastTurnCompletedAt = Date.now();
    session.abortController = null;
    if (countTurn) {
      session.turnCount += 1;
    }
  }

  function handleInterrupt(callSid, utteranceUntilInterrupt) {
    const session = sessions.get(callSid);
    if (!session || session.cleanedUp) {
      return null;
    }

    // Abort in-flight LLM stream, bump turnId, and clear silence timer synchronously.
    abortActiveTurn(session);
    session.turnId += 1;
    clearSilenceTimer(callSid, 'interrupt');
    resetSilenceStage(callSid);

    const interruptTs = Date.now();
    session.lastInterruptTs = interruptTs;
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

    return interruptTs;
  }

  function appendHistory(callSid, role, content) {
    const session = sessions.get(callSid);
    if (!session || typeof content !== 'string') return;
    const cleaned = content.replace(/\[END_CALL\]/g, '').trim();
    if (!cleaned) return;

    session.history.push({ role, content: cleaned });
    while (session.history.length > MAX_HISTORY_MESSAGES) {
      session.history.shift();
    }
  }

  function setStage(callSid, stage) {
    const session = sessions.get(callSid);
    if (session && stage) {
      session.state.stage = stage;
    }
  }

  function markRelevantContext(callSid, reason) {
    const session = sessions.get(callSid);
    if (!session || session.state.hasRelevantContext) return;
    session.state.hasRelevantContext = true;
    if (session.state.stage === 'IDLE' || session.state.stage === 'CLARIFYING_SCOPE') {
      session.state.stage = 'COLLECTING_DETAILS';
    }
    logger.info('Hostel context established', {
      callSid,
      reason,
      stage: session.state.stage,
    });
  }

  function updateDraft(callSid, patch) {
    const session = sessions.get(callSid);
    if (!session || !patch || typeof patch !== 'object') return;
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined && v !== null && v !== '' && k in session.state.draft) {
        session.state.draft[k] = v;
      }
    }
  }

  function resetDraftAfterCompletion(callSid) {
    const session = sessions.get(callSid);
    if (!session) return;
    const { hostelBlock, roomNumber } = session.state.draft;
    session.state.draft = {
      intent: null,
      category: null,
      hostelBlock: hostelBlock || null,
      roomNumber: roomNumber || null,
      issueSummary: null,
      scheduledDate: null,
      slotId: null,
    };
  }

  function setPendingAction(callSid, pendingAction) {
    const session = sessions.get(callSid);
    if (session) {
      session.state.pendingAction = pendingAction || null;
    }
  }

  function setActiveTicket(callSid, ticketSummary) {
    const session = sessions.get(callSid);
    if (!session || !ticketSummary) return;

    if (typeof ticketSummary === 'string') {
      session.activeTicketId = ticketSummary;
      return;
    }

    const summary = {
      ticketId: ticketSummary.ticketId || null,
      category: ticketSummary.category || null,
      status: ticketSummary.status || null,
      hostelBlock: ticketSummary.hostelBlock || null,
      roomNumber: ticketSummary.roomNumber || null,
      slotLabel: ticketSummary.slotLabel || null,
      priority: ticketSummary.priority || null,
    };

    session.activeTicket = summary;
    session.state.activeTicket = summary;
    session.activeTicketId = summary.ticketId;
  }

  function setLastActionSummary(callSid, summary) {
    const session = sessions.get(callSid);
    if (session && summary) {
      session.lastActionSummary = summary;
    }
  }

  function getCachedAvailability(callSid, key) {
    const session = sessions.get(callSid);
    if (!session || !session.availabilityCache) return null;
    return session.availabilityCache.get(key) || null;
  }

  function setCachedAvailability(callSid, key, value) {
    const session = sessions.get(callSid);
    if (session && session.availabilityCache) {
      session.availabilityCache.set(key, value);
    }
  }

  function clearCachedAvailability(callSid) {
    const session = sessions.get(callSid);
    if (session && session.availabilityCache) {
      session.availabilityCache.clear();
    }
  }

  function isRapidFragment(session, promptTs, prevPromptTs) {
    const lastCompleted = session.state.lastTurnCompletedAt;
    const lastStrike = session.state.lastStrikeAt;
    if (lastCompleted && promptTs - lastCompleted < FRAGMENT_WINDOW_MS) {
      return true;
    }
    if (lastStrike && promptTs - lastStrike < FRAGMENT_WINDOW_MS) {
      return true;
    }
    if (prevPromptTs && promptTs - prevPromptTs < FRAGMENT_WINDOW_MS) {
      return true;
    }
    return false;
  }

  function incrementNoContextStrike(callSid, promptTs, prevPromptTs) {
    const session = sessions.get(callSid);
    if (!session || session.state.hasRelevantContext) {
      return { incremented: false, strikes: session ? session.state.noContextStrikes : 0 };
    }

    if (isRapidFragment(session, promptTs, prevPromptTs)) {
      logger.info('Skipped noContextStrike for rapid continuation fragment', {
        callSid,
        noContextStrikes: session.state.noContextStrikes,
      });
      return { incremented: false, strikes: session.state.noContextStrikes };
    }

    session.state.noContextStrikes += 1;
    session.state.lastStrikeAt = promptTs;
    if (session.state.stage === 'IDLE') {
      session.state.stage = 'CLARIFYING_SCOPE';
    }

    return { incremented: true, strikes: session.state.noContextStrikes };
  }

  function incrementUnclear(callSid) {
    const session = sessions.get(callSid);
    if (!session) return 0;
    session.unclearCount += 1;
    return session.unclearCount;
  }

  function resetUnclear(callSid) {
    const session = sessions.get(callSid);
    if (session) {
      session.unclearCount = 0;
    }
  }

  function getCallLimitReason(callSid) {
    const session = sessions.get(callSid);
    if (!session) return null;
    if (Date.now() - session.createdAt >= MAX_CALL_DURATION_MS) {
      return 'max_call_duration';
    }
    if (session.turnCount >= MAX_TURNS_PER_CALL) {
      return 'max_turns_per_call';
    }
    return null;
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

    clearSilenceTimer(callSid, reason);
    abortActiveTurn(session);
    session.cleanedUp = true;
    sessions.delete(callSid);

    logger.info('ConversationRelay session cleaned up', {
      callSid,
      sessionId: session.sessionId,
      reason,
      stage: session.state.stage,
      hasRelevantContext: session.state.hasRelevantContext,
      noContextStrikes: session.state.noContextStrikes,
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
      clearSilenceTimer(callSid, 'server_shutdown');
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
    markTurnCompleted,
    handleInterrupt,
    appendHistory,
    setStage,
    markRelevantContext,
    updateDraft,
    resetDraftAfterCompletion,
    setPendingAction,
    setActiveTicket,
    setLastActionSummary,
    getCachedAvailability,
    setCachedAvailability,
    clearCachedAvailability,
    incrementNoContextStrike,
    incrementUnclear,
    resetUnclear,
    getCallLimitReason,
    clearSilenceTimer,
    resetSilenceStage,
    armSilenceTimer,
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
  estimateTtsDurationMs,
  MAX_HISTORY_MESSAGES,
  MAX_CALL_DURATION_MS,
  MAX_TURNS_PER_CALL,
  MAX_UNCLEAR_STREAK,
  MAX_NO_CONTEXT_STRIKES,
  SILENCE_CHECKIN_MS,
  SILENCE_HANGUP_AFTER_CHECKIN_MS,
};
