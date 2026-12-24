const env = require('./env');

const CAMPUS_TIMEZONE = env.campusTimezone;

const VALID_CATEGORIES = Object.freeze(['electrical', 'furniture', 'cleaning']);

const CATEGORY_PREFIXES = Object.freeze({
  electrical: 'ELC',
  furniture: 'FRN',
  cleaning: 'CLN',
});

const VALID_HOSTEL_BLOCKS = Object.freeze(['A', 'B', 'C', 'D', 'H']);

const DAILY_SLOTS = Object.freeze([
  Object.freeze({ slotId: '09_11', startHour: 9, endHour: 11, label: '9 AM to 11 AM' }),
  Object.freeze({ slotId: '11_13', startHour: 11, endHour: 13, label: '11 AM to 1 PM' }),
  Object.freeze({ slotId: '14_16', startHour: 14, endHour: 16, label: '2 PM to 4 PM' }),
  Object.freeze({ slotId: '16_18', startHour: 16, endHour: 18, label: '4 PM to 6 PM' }),
  Object.freeze({ slotId: '18_20', startHour: 18, endHour: 20, label: '6 PM to 8 PM' }),
]);

const SLOT_MAP = new Map(DAILY_SLOTS.map((slot) => [slot.slotId, slot]));

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function getCampusNow(now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: CAMPUS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = {};
  for (const part of formatter.formatToParts(now)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  // Some engines emit "24" for midnight under hour12: false.
  const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
  const minute = Number(parts.minute);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;

  const timeLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: CAMPUS_TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now);

  return {
    dateStr,
    hour,
    minute,
    timeLabel,
    timezone: CAMPUS_TIMEZONE,
  };
}

function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + days));
  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utc.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTomorrowDateStr(todayDateStr) {
  const base = todayDateStr || getCampusNow().dateStr;
  return addDaysToDateStr(base, 1);
}

function getSlotById(slotId) {
  if (!slotId || typeof slotId !== 'string') return null;
  return SLOT_MAP.get(slotId.trim()) || null;
}

function isValidDateStr(dateStr) {
  return typeof dateStr === 'string' && DATE_REGEX.test(dateStr.trim());
}

/**
 * Returns true if the slot's start time has already arrived or passed in CAMPUS_TIMEZONE.
 */
function isSlotPastOrStarted(dateStr, slotId, now = new Date()) {
  const slot = getSlotById(slotId);
  if (!slot || !isValidDateStr(dateStr)) {
    return true;
  }

  const campusNow = getCampusNow(now);
  if (dateStr < campusNow.dateStr) {
    return true;
  }
  if (dateStr > campusNow.dateStr) {
    return false;
  }

  return slot.startHour <= campusNow.hour;
}

function getAvailableSlotDefsForDate(dateStr, now = new Date()) {
  if (!isValidDateStr(dateStr)) {
    return [];
  }
  return DAILY_SLOTS.filter((slot) => !isSlotPastOrStarted(dateStr, slot.slotId, now));
}

function formatSpokenDate(dateStr, now = new Date()) {
  const today = getCampusNow(now).dateStr;
  const tomorrow = getTomorrowDateStr(today);
  if (dateStr === today) return 'today';
  if (dateStr === tomorrow) return 'tomorrow';
  return dateStr;
}

function formatSpokenDateSlot(dateStr, slotId, now = new Date()) {
  const slot = getSlotById(slotId);
  if (!dateStr || !slot) {
    return 'unscheduled';
  }
  return `${formatSpokenDate(dateStr, now)} from ${slot.label}`;
}

function formatTicketForSpeech(ticketId) {
  if (!ticketId || typeof ticketId !== 'string') return '';
  const [prefix, digits] = ticketId.toUpperCase().split('-');
  if (!digits) return ticketId;
  return `${prefix.split('').join('-')} ${digits}`;
}

function normalizeRoom(hostelBlock, roomNumber) {
  let block = typeof hostelBlock === 'string' ? hostelBlock : '';
  let room = typeof roomNumber === 'string' || typeof roomNumber === 'number' ? String(roomNumber) : '';

  block = block
    .toUpperCase()
    .replace(/\b(HOSTEL|BLOCK|BLK|NO|NUMBER|WING)\b/g, '')
    .replace(/[^A-Z0-9]/g, '')
    .trim();

  room = room
    .toUpperCase()
    .replace(/\b(HOSTEL|BLOCK|BLK|ROOM|RM|NO|NUMBER)\b/g, '')
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/^-+|-+$/g, '')
    .trim();

  // Strip redundant leading block prefix (e.g., hostelBlock="B", roomNumber="B-204" or "B204").
  if (block && room.startsWith(`${block}-`)) {
    room = room.slice(block.length + 1);
  } else if (block && room.length > block.length && room.startsWith(block) && /^\d/.test(room.slice(block.length))) {
    room = room.slice(block.length);
  }

  room = room.replace(/-/g, '').trim();

  return {
    hostelBlock: block || null,
    roomNumber: room || null,
  };
}

function normalizeE164Phone(raw) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (/^sip:/i.test(trimmed) || /^client:/i.test(trimmed)) {
    return null;
  }
  const compact = trimmed.replace(/[\s()-]/g, '');
  return E164_REGEX.test(compact) ? compact : null;
}

module.exports = {
  CAMPUS_TIMEZONE,
  VALID_CATEGORIES,
  CATEGORY_PREFIXES,
  VALID_HOSTEL_BLOCKS,
  DAILY_SLOTS,
  getCampusNow,
  addDaysToDateStr,
  getTomorrowDateStr,
  getSlotById,
  isValidDateStr,
  isSlotPastOrStarted,
  getAvailableSlotDefsForDate,
  formatSpokenDate,
  formatSpokenDateSlot,
  formatTicketForSpeech,
  normalizeRoom,
  normalizeE164Phone,
};
