const { getCollections } = require('../db/mongo');
const logger = require('../utils/logger');

/**
 * Non-blocking fire-and-forget call log write (w: 1) so logging never adds latency to speech.
 */
function saveCallLog(doc) {
  if (!doc || !doc.callSid) {
    return;
  }

  try {
    const { callLogs } = getCollections();
    callLogs
      .updateOne(
        { callSid: doc.callSid },
        { $set: doc },
        { upsert: true, writeConcern: { w: 1 } }
      )
      .catch((err) => {
        logger.warn('Failed to save call log', { callSid: doc.callSid, error: err.message });
      });
  } catch (err) {
    logger.warn('Skipping call log write; DB unavailable', { callSid: doc.callSid, error: err.message });
  }
}

module.exports = {
  saveCallLog,
};
