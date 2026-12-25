const crypto = require('crypto');
const {
  VALID_CATEGORIES,
  CATEGORY_PREFIXES,
  VALID_HOSTEL_BLOCKS,
  getCampusNow,
  getTomorrowDateStr,
  getSlotById,
  isValidDateStr,
  isSlotPastOrStarted,
  getAvailableSlotDefsForDate,
  formatSpokenDateSlot,
  formatTicketForSpeech,
  normalizeRoom,
  normalizeE164Phone,
} = require('../config/campus');
const { getCollections } = require('../db/mongo');
const staffCache = require('./staff-cache.service');
const smsService = require('./sms.service');
const logger = require('../utils/logger');

const MAX_TICKET_ID_RETRIES = 3;

const JOB_LOOKUP_PROJECTION = Object.freeze({
  _id: 0,
  ticketId: 1,
  category: 1,
  status: 1,
  hostelBlock: 1,
  roomNumber: 1,
  issueSummary: 1,
  scheduledDate: 1,
  slotId: 1,
  slotLabel: 1,
  staffName: 1,
});

function generateTicketId(category) {
  const prefix = CATEGORY_PREFIXES[category] || 'HST';
  const num = crypto.randomInt(1000, 10000);
  return `${prefix}-${num}`;
}

function getFirstName(fullName) {
  if (!fullName || typeof fullName !== 'string') return null;
  return fullName.trim().split(/\s+/)[0] || null;
}

function isDuplicateKeyError(err) {
  return Boolean(err && err.code === 11000);
}

function isTicketIdCollision(err) {
  if (!isDuplicateKeyError(err)) return false;
  if (err.keyPattern && err.keyPattern.ticketId) return true;
  return typeof err.message === 'string' && err.message.includes('uniq_ticket_id');
}

function isSlotCollision(err) {
  if (!isDuplicateKeyError(err)) return false;
  if (err.keyPattern && (err.keyPattern.slotId || err.keyPattern.staffId)) return true;
  return typeof err.message === 'string' && err.message.includes('uniq_active_staff_slot');
}

function staffWorksSlot(member, slotId) {
  if (!Array.isArray(member.shiftSlotIds) || member.shiftSlotIds.length === 0) {
    return true;
  }
  return member.shiftSlotIds.includes(slotId);
}

function formatPublicJob(doc) {
  return {
    ticketId: doc.ticketId,
    spokenTicketId: formatTicketForSpeech(doc.ticketId),
    category: doc.category,
    status: doc.status,
    hostelBlock: doc.hostelBlock,
    roomNumber: doc.roomNumber,
    issueSummary: doc.issueSummary,
    scheduledDate: doc.scheduledDate || null,
    slotId: doc.slotId || null,
    slotLabel: doc.slotLabel || null,
    spokenSlot: formatSpokenDateSlot(doc.scheduledDate, doc.slotId),
    staffFirstName: getFirstName(doc.staffName),
  };
}

function normalizeCategory(category) {
  if (!category || typeof category !== 'string') return null;
  const normalized = category.trim().toLowerCase();
  return VALID_CATEGORIES.includes(normalized) ? normalized : null;
}

async function checkAvailability({ category, hostelBlock = null, preferredDate = null, preferredSlotId = null } = {}) {
  const cat = normalizeCategory(category);
  if (!cat) {
    return {
      categoryAvailable: false,
      reason: 'unsupported_category',
      supportedCategories: VALID_CATEGORIES,
    };
  }

  const { hostelBlock: normalizedBlock } = normalizeRoom(hostelBlock, '');
  const activeStaff = await staffCache.getActiveStaffByCategory(cat, normalizedBlock);

  // Short-circuit with 0 DB queries when no active staff exist in this category.
  if (activeStaff.length === 0) {
    return {
      categoryAvailable: false,
      category: cat,
      reason: 'no_active_staff',
      message: `No active ${cat} staff are available right now.`,
      openSlots: [],
    };
  }

  const campusNow = getCampusNow();
  const today = campusNow.dateStr;
  const tomorrow = getTomorrowDateStr(today);
  const validPreferredDate = preferredDate && isValidDateStr(preferredDate) ? preferredDate.trim() : null;

  const dates = validPreferredDate
    ? validPreferredDate === today
      ? [today, tomorrow]
      : [validPreferredDate]
    : [today, tomorrow];

  const { jobs } = getCollections();
  const booked = await jobs
    .find(
      {
        category: cat,
        scheduledDate: { $in: dates },
        status: 'scheduled',
      },
      {
        projection: {
          _id: 0,
          scheduledDate: 1,
          slotId: 1,
          staffId: 1,
        },
      }
    )
    .toArray();

  const bookedBySlot = new Map();
  for (const row of booked) {
    const key = `${row.scheduledDate}|${row.slotId}`;
    let set = bookedBySlot.get(key);
    if (!set) {
      set = new Set();
      bookedBySlot.set(key, set);
    }
    set.add(row.staffId);
  }

  const openSlots = [];
  for (const date of dates) {
    const slotDefs = getAvailableSlotDefsForDate(date);
    for (const slot of slotDefs) {
      const bookedSet = bookedBySlot.get(`${date}|${slot.slotId}`) || new Set();
      const freeCount = activeStaff.filter(
        (member) => staffWorksSlot(member, slot.slotId) && !bookedSet.has(member._id)
      ).length;

      if (freeCount > 0) {
        openSlots.push({
          date,
          slotId: slot.slotId,
          label: slot.label,
          spokenLabel: formatSpokenDateSlot(date, slot.slotId),
          freeCount,
        });
      }
    }
  }

  let requestedSlotStatus = 'unspecified';
  if (validPreferredDate && preferredSlotId) {
    const slotDef = getSlotById(preferredSlotId);
    if (!slotDef) {
      requestedSlotStatus = 'invalid';
    } else if (isSlotPastOrStarted(validPreferredDate, preferredSlotId)) {
      requestedSlotStatus = 'past';
    } else {
      const match = openSlots.find((s) => s.date === validPreferredDate && s.slotId === preferredSlotId);
      requestedSlotStatus = match ? 'open' : 'full';
    }
  }

  return {
    categoryAvailable: true,
    category: cat,
    activeStaffCount: activeStaff.length,
    openSlots: openSlots.slice(0, 8),
    requestedSlotStatus,
  };
}

async function insertWithTicketRetry(jobs, buildDoc) {
  for (let attempt = 0; attempt < MAX_TICKET_ID_RETRIES; attempt += 1) {
    const doc = buildDoc();
    try {
      await jobs.insertOne(doc);
      return { inserted: true, doc };
    } catch (err) {
      if (isTicketIdCollision(err) && attempt < MAX_TICKET_ID_RETRIES - 1) {
        continue;
      }
      if (isSlotCollision(err)) {
        return { inserted: false, slotCollision: true };
      }
      throw err;
    }
  }
  throw new Error('Failed to generate unique ticketId after retries.');
}

async function bookServiceJob({
  category,
  hostelBlock,
  roomNumber,
  issueSummary,
  scheduledDate = null,
  slotId = null,
  priority = 'normal',
  contactPhone = null,
  allowDuplicate = false,
  callSid = null,
  callerFrom = null,
}) {
  const cat = normalizeCategory(category);
  if (!cat) {
    return {
      booked: false,
      reason: 'unsupported_category',
      supportedCategories: VALID_CATEGORIES,
    };
  }

  const normalized = normalizeRoom(hostelBlock, roomNumber);
  if (!normalized.hostelBlock || !normalized.roomNumber) {
    return {
      booked: false,
      reason: 'missing_room_details',
      message: 'Hostel block and room number are required.',
    };
  }

  if (!VALID_HOSTEL_BLOCKS.includes(normalized.hostelBlock)) {
    return {
      booked: false,
      reason: 'invalid_hostel_block',
      validHostelBlocks: VALID_HOSTEL_BLOCKS,
    };
  }

  const cleanIssue = typeof issueSummary === 'string' && issueSummary.trim()
    ? issueSummary.trim().slice(0, 240)
    : `${cat} maintenance issue`;

  const validPhone = normalizeE164Phone(contactPhone) || normalizeE164Phone(callerFrom);
  const { jobs } = getCollections();
  const now = new Date();

  // Emergency / safety triage bypasses slot locking and staff schedules.
  if (priority === 'emergency') {
    const { doc } = await insertWithTicketRetry(jobs, () => ({
      ticketId: generateTicketId(cat),
      category: cat,
      priority: 'emergency',
      status: 'escalated',
      hostelBlock: normalized.hostelBlock,
      roomNumber: normalized.roomNumber,
      callerFrom: callerFrom || null,
      contactPhone: validPhone,
      issueSummary: cleanIssue,
      scheduledDate: null,
      slotId: null,
      slotLabel: null,
      staffId: null,
      staffName: null,
      callSid: callSid || null,
      cancelReason: null,
      cancelledAt: null,
      rescheduledFrom: null,
      smsStatus: 'skipped',
      createdAt: now,
      updatedAt: now,
    }));

    const alertQueued = smsService.queueEmergencyAlert({
      ticketId: doc.ticketId,
      category: cat,
      hostelBlock: doc.hostelBlock,
      roomNumber: doc.roomNumber,
      issueSummary: cleanIssue,
    });

    return {
      booked: true,
      escalated: true,
      ticketId: doc.ticketId,
      spokenTicketId: formatTicketForSpeech(doc.ticketId),
      category: cat,
      hostelBlock: doc.hostelBlock,
      roomNumber: doc.roomNumber,
      safetyAdviceRequired: true,
      alertQueued,
    };
  }

  // Duplicate active ticket guard across BOTH scheduled and waitlisted tickets.
  const existingPromise = allowDuplicate
    ? Promise.resolve(null)
    : jobs.findOne(
        {
          hostelBlock: normalized.hostelBlock,
          roomNumber: normalized.roomNumber,
          category: cat,
          status: { $in: ['scheduled', 'waitlisted'] },
        },
        { projection: JOB_LOOKUP_PROJECTION }
      );

  // Check active staff in cache first (0 DB queries).
  const activeStaff = await staffCache.getActiveStaffByCategory(cat, normalized.hostelBlock);
  if (activeStaff.length === 0) {
    const existing = await existingPromise;
    if (existing) {
      return {
        booked: false,
        reason: 'duplicate_active_ticket',
        existingTicket: formatPublicJob(existing),
      };
    }

    const { doc } = await insertWithTicketRetry(jobs, () => ({
      ticketId: generateTicketId(cat),
      category: cat,
      priority: 'normal',
      status: 'waitlisted',
      hostelBlock: normalized.hostelBlock,
      roomNumber: normalized.roomNumber,
      callerFrom: callerFrom || null,
      contactPhone: validPhone,
      issueSummary: cleanIssue,
      scheduledDate: null,
      slotId: null,
      slotLabel: null,
      staffId: null,
      staffName: null,
      callSid: callSid || null,
      cancelReason: null,
      cancelledAt: null,
      rescheduledFrom: null,
      smsStatus: 'skipped',
      createdAt: now,
      updatedAt: now,
    }));

    logger.info('Waitlisted job created (no active staff)', {
      callSid,
      ticketId: doc.ticketId,
      category: cat,
      hostelBlock: doc.hostelBlock,
      roomNumber: doc.roomNumber,
    });

    return {
      booked: false,
      waitlisted: true,
      reason: 'no_active_staff',
      ticketId: doc.ticketId,
      spokenTicketId: formatTicketForSpeech(doc.ticketId),
      category: cat,
      hostelBlock: doc.hostelBlock,
      roomNumber: doc.roomNumber,
    };
  }

  // Validate requested date & slot.
  const targetDate = scheduledDate && isValidDateStr(scheduledDate)
    ? scheduledDate.trim()
    : getCampusNow().dateStr;
  const slotDef = getSlotById(slotId);

  if (!slotDef || isSlotPastOrStarted(targetDate, slotId)) {
    const [existing, avail] = await Promise.all([
      existingPromise,
      checkAvailability({
        category: cat,
        hostelBlock: normalized.hostelBlock,
        preferredDate: targetDate,
      }),
    ]);

    if (existing) {
      return {
        booked: false,
        reason: 'duplicate_active_ticket',
        existingTicket: formatPublicJob(existing),
      };
    }

    return {
      booked: false,
      reason: slotDef ? 'slot_in_past' : 'invalid_slot',
      alternativeSlots: avail.openSlots.slice(0, 3),
    };
  }

  // Run duplicate guard and covered-index slot occupancy check in parallel to save 1 DB RTT.
  const [existing, bookedRows] = await Promise.all([
    existingPromise,
    jobs
      .find(
        {
          category: cat,
          scheduledDate: targetDate,
          slotId: slotDef.slotId,
          status: 'scheduled',
        },
        { projection: { _id: 0, staffId: 1 } }
      )
      .toArray(),
  ]);

  if (existing) {
    return {
      booked: false,
      reason: 'duplicate_active_ticket',
      existingTicket: formatPublicJob(existing),
    };
  }

  const bookedStaffIds = new Set(bookedRows.map((row) => row.staffId));
  const candidates = activeStaff.filter(
    (member) => staffWorksSlot(member, slotDef.slotId) && !bookedStaffIds.has(member._id)
  );

  if (candidates.length === 0) {
    const avail = await checkAvailability({
      category: cat,
      hostelBlock: normalized.hostelBlock,
      preferredDate: targetDate,
    });
    return {
      booked: false,
      reason: 'slot_full',
      alternativeSlots: avail.openSlots.slice(0, 3),
    };
  }

  // Atomic single-document insert loop; partial unique index prevents double-booking.
  for (const staffMember of candidates) {
    const result = await insertWithTicketRetry(jobs, () => ({
      ticketId: generateTicketId(cat),
      category: cat,
      priority: 'normal',
      status: 'scheduled',
      hostelBlock: normalized.hostelBlock,
      roomNumber: normalized.roomNumber,
      callerFrom: callerFrom || null,
      contactPhone: validPhone,
      issueSummary: cleanIssue,
      scheduledDate: targetDate,
      slotId: slotDef.slotId,
      slotLabel: slotDef.label,
      staffId: staffMember._id,
      staffName: staffMember.name,
      callSid: callSid || null,
      cancelReason: null,
      cancelledAt: null,
      rescheduledFrom: null,
      smsStatus: 'skipped',
      createdAt: now,
      updatedAt: now,
    }));

    if (result.inserted) {
      const { doc } = result;
      const spokenSlot = formatSpokenDateSlot(doc.scheduledDate, doc.slotId);
      const smsQueued = smsService.queueBookingSms({
        ticketId: doc.ticketId,
        contactPhone: doc.contactPhone,
        category: doc.category,
        hostelBlock: doc.hostelBlock,
        roomNumber: doc.roomNumber,
        spokenSlot,
        staffName: doc.staffName,
      });

      return {
        booked: true,
        ticketId: doc.ticketId,
        spokenTicketId: formatTicketForSpeech(doc.ticketId),
        category: doc.category,
        staffName: doc.staffName,
        staffFirstName: getFirstName(doc.staffName),
        scheduledDate: doc.scheduledDate,
        slotId: doc.slotId,
        slotLabel: doc.slotLabel,
        spokenSlot,
        hostelBlock: doc.hostelBlock,
        roomNumber: doc.roomNumber,
        smsQueued,
      };
    }

    if (result.slotCollision) {
      logger.warn('Concurrent slot collision; trying next staff member', {
        callSid,
        staffId: staffMember._id,
        scheduledDate: targetDate,
        slotId: slotDef.slotId,
      });
    }
  }

  const avail = await checkAvailability({
    category: cat,
    hostelBlock: normalized.hostelBlock,
    preferredDate: targetDate,
  });
  return {
    booked: false,
    reason: 'slot_full',
    alternativeSlots: avail.openSlots.slice(0, 3),
  };
}

async function lookupActiveJobs({
  ticketId = null,
  hostelBlock = null,
  roomNumber = null,
  contactPhone = null,
  includeWaitlisted = true,
} = {}) {
  const statuses = includeWaitlisted ? ['scheduled', 'waitlisted'] : ['scheduled'];
  const filter = { status: { $in: statuses } };

  const cleanTicketId = typeof ticketId === 'string' && ticketId.trim()
    ? ticketId.trim().toUpperCase().replace(/\s+/g, '')
    : null;
  const normalized = normalizeRoom(hostelBlock, roomNumber);
  const validPhone = normalizeE164Phone(contactPhone);

  if (cleanTicketId) {
    filter.ticketId = cleanTicketId;
  } else if (normalized.hostelBlock && normalized.roomNumber) {
    filter.hostelBlock = normalized.hostelBlock;
    filter.roomNumber = normalized.roomNumber;
  } else if (validPhone) {
    filter.contactPhone = validPhone;
  } else {
    return {
      found: false,
      reason: 'identifier_required',
      message: 'Provide ticketId, hostelBlock and roomNumber, or a valid E.164 contactPhone.',
      jobs: [],
    };
  }

  const { jobs } = getCollections();
  const docs = await jobs
    .find(filter, { projection: JOB_LOOKUP_PROJECTION })
    .limit(5)
    .toArray();

  return {
    found: docs.length > 0,
    count: docs.length,
    jobs: docs.map(formatPublicJob),
  };
}

async function cancelServiceJob({ ticketId, hostelBlock = null, roomNumber = null, reason = null, contactPhone = null }) {
  const cleanTicketId = typeof ticketId === 'string' ? ticketId.trim().toUpperCase().replace(/\s+/g, '') : '';
  if (!cleanTicketId) {
    return {
      cancelled: false,
      reason: 'ticket_id_required',
    };
  }

  const filter = {
    ticketId: cleanTicketId,
    status: { $in: ['scheduled', 'waitlisted'] },
  };

  if (hostelBlock || roomNumber) {
    const normalized = normalizeRoom(hostelBlock, roomNumber);
    if (normalized.hostelBlock) filter.hostelBlock = normalized.hostelBlock;
    if (normalized.roomNumber) filter.roomNumber = normalized.roomNumber;
  }

  const { jobs } = getCollections();
  const now = new Date();
  const updated = await jobs.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'cancelled',
        cancelReason: (typeof reason === 'string' && reason.trim()) ? reason.trim().slice(0, 120) : 'caller_cancelled',
        cancelledAt: now,
        updatedAt: now,
      },
    },
    {
      returnDocument: 'after',
      projection: {
        ...JOB_LOOKUP_PROJECTION,
        contactPhone: 1,
      },
    }
  );

  if (!updated) {
    return {
      cancelled: false,
      reason: 'not_found_or_already_closed',
      ticketId: cleanTicketId,
    };
  }

  const notifyPhone = normalizeE164Phone(contactPhone) || normalizeE164Phone(updated.contactPhone);
  const smsQueued = smsService.queueCancellationSms({
    ticketId: updated.ticketId,
    contactPhone: notifyPhone,
    category: updated.category,
    hostelBlock: updated.hostelBlock,
    roomNumber: updated.roomNumber,
  });

  return {
    cancelled: true,
    ticketId: updated.ticketId,
    spokenTicketId: formatTicketForSpeech(updated.ticketId),
    category: updated.category,
    hostelBlock: updated.hostelBlock,
    roomNumber: updated.roomNumber,
    smsQueued,
  };
}

async function rescheduleServiceJob({ ticketId, newDate, newSlotId }) {
  const cleanTicketId = typeof ticketId === 'string' ? ticketId.trim().toUpperCase().replace(/\s+/g, '') : '';
  if (!cleanTicketId) {
    return { rescheduled: false, reason: 'ticket_id_required' };
  }

  const slotDef = getSlotById(newSlotId);
  if (!slotDef || !isValidDateStr(newDate) || isSlotPastOrStarted(newDate, newSlotId)) {
    return { rescheduled: false, reason: slotDef ? 'slot_in_past_or_invalid_date' : 'invalid_slot' };
  }

  const { jobs } = getCollections();
  const existing = await jobs.findOne(
    { ticketId: cleanTicketId, status: 'scheduled' },
    {
      projection: {
        _id: 0,
        ticketId: 1,
        category: 1,
        hostelBlock: 1,
        roomNumber: 1,
        scheduledDate: 1,
        slotId: 1,
        slotLabel: 1,
        staffId: 1,
        staffName: 1,
      },
    }
  );

  if (!existing) {
    return {
      rescheduled: false,
      reason: 'not_found_or_not_scheduled',
      ticketId: cleanTicketId,
    };
  }

  if (existing.scheduledDate === newDate && existing.slotId === slotDef.slotId) {
    return {
      rescheduled: true,
      unchanged: true,
      ...formatPublicJob({ ...existing, status: 'scheduled' }),
    };
  }

  const activeStaff = await staffCache.getActiveStaffByCategory(existing.category, existing.hostelBlock);
  if (activeStaff.length === 0) {
    return {
      rescheduled: false,
      reason: 'no_active_staff',
    };
  }

  const bookedRows = await jobs
    .find(
      {
        category: existing.category,
        scheduledDate: newDate,
        slotId: slotDef.slotId,
        status: 'scheduled',
      },
      { projection: { _id: 0, staffId: 1 } }
    )
    .toArray();

  const bookedStaffIds = new Set(bookedRows.map((r) => r.staffId));
  const eligible = activeStaff.filter(
    (member) => staffWorksSlot(member, slotDef.slotId) && !bookedStaffIds.has(member._id)
  );

  // Prefer keeping the currently assigned staff member if free in the new slot.
  eligible.sort((a, b) => (a._id === existing.staffId ? -1 : b._id === existing.staffId ? 1 : 0));

  if (eligible.length === 0) {
    const avail = await checkAvailability({
      category: existing.category,
      hostelBlock: existing.hostelBlock,
      preferredDate: newDate,
    });
    return {
      rescheduled: false,
      reason: 'slot_full',
      alternativeSlots: avail.openSlots.slice(0, 3),
    };
  }

  const now = new Date();
  for (const member of eligible) {
    try {
      const updated = await jobs.findOneAndUpdate(
        { ticketId: cleanTicketId, status: 'scheduled' },
        {
          $set: {
            scheduledDate: newDate,
            slotId: slotDef.slotId,
            slotLabel: slotDef.label,
            staffId: member._id,
            staffName: member.name,
            rescheduledFrom: {
              date: existing.scheduledDate,
              slotId: existing.slotId,
              staffId: existing.staffId,
            },
            updatedAt: now,
          },
        },
        {
          returnDocument: 'after',
          projection: JOB_LOOKUP_PROJECTION,
        }
      );

      if (!updated) {
        return {
          rescheduled: false,
          reason: 'not_found_or_not_scheduled',
          ticketId: cleanTicketId,
        };
      }

      return {
        rescheduled: true,
        ...formatPublicJob(updated),
      };
    } catch (err) {
      if (isSlotCollision(err)) {
        logger.warn('Reschedule slot collision; trying next staff member', {
          ticketId: cleanTicketId,
          staffId: member._id,
          newDate,
          newSlotId: slotDef.slotId,
        });
        continue;
      }
      throw err;
    }
  }

  const avail = await checkAvailability({
    category: existing.category,
    hostelBlock: existing.hostelBlock,
    preferredDate: newDate,
  });
  return {
    rescheduled: false,
    reason: 'slot_full',
    alternativeSlots: avail.openSlots.slice(0, 3),
  };
}

async function setStaffActiveStatus(staffId, isActive) {
  const { staff } = getCollections();
  const updated = await staff.findOneAndUpdate(
    { _id: staffId },
    { $set: { isActive: Boolean(isActive), updatedAt: new Date() } },
    {
      returnDocument: 'after',
      projection: {
        _id: 1,
        name: 1,
        category: 1,
        isActive: 1,
        hostelZones: 1,
        shiftSlotIds: 1,
        updatedAt: 1,
      },
    }
  );

  if (updated) {
    staffCache.invalidateStaffCache();
  }
  return updated;
}

module.exports = {
  checkAvailability,
  bookServiceJob,
  lookupActiveJobs,
  cancelServiceJob,
  rescheduleServiceJob,
  setStaffActiveStatus,
};
