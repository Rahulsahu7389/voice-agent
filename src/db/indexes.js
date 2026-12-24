const { getCollections } = require('./mongo');
const logger = require('../utils/logger');

async function ensureIndexes() {
  const startedAt = Date.now();
  const { staff, jobs, callLogs } = getCollections();

  await Promise.all([
    staff.createIndex(
      { category: 1, isActive: 1 },
      { name: 'idx_staff_cat_active' }
    ),

    jobs.createIndex(
      { staffId: 1, scheduledDate: 1, slotId: 1 },
      {
        unique: true,
        name: 'uniq_active_staff_slot',
        partialFilterExpression: {
          status: 'scheduled',
          staffId: { $type: 'string' },
        },
      }
    ),
    jobs.createIndex(
      { ticketId: 1 },
      { unique: true, name: 'uniq_ticket_id' }
    ),
    jobs.createIndex(
      { hostelBlock: 1, roomNumber: 1, status: 1, category: 1 },
      { name: 'idx_room_status_cat' }
    ),
    jobs.createIndex(
      { contactPhone: 1, status: 1 },
      {
        name: 'idx_phone_status',
        partialFilterExpression: {
          contactPhone: { $type: 'string' },
        },
      }
    ),
    jobs.createIndex(
      { category: 1, scheduledDate: 1, status: 1, slotId: 1, staffId: 1 },
      { name: 'idx_avail_covered' }
    ),

    callLogs.createIndex(
      { callSid: 1 },
      { unique: true, name: 'uniq_call_sid' }
    ),
    callLogs.createIndex(
      { startedAt: -1 },
      { name: 'idx_started_at_desc' }
    ),
  ]);

  logger.info('MongoDB indexes ensured', { durationMs: Date.now() - startedAt });
}

module.exports = {
  ensureIndexes,
};
