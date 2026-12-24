const twilio = require('twilio');
const env = require('../config/env');
const { normalizeE164Phone } = require('../config/campus');
const { getCollections } = require('../db/mongo');
const logger = require('../utils/logger');

let twilioClient = null;

function getTwilioClient() {
  if (!twilioClient) {
    twilioClient = twilio(env.twilioAccountSid, env.twilioAuthToken);
  }
  return twilioClient;
}

function canSendSms(toPhone) {
  if (!env.enableSms) return false;
  if (!env.twilioAccountSid || !env.twilioAuthToken || !env.twilioSmsFrom) return false;
  return Boolean(normalizeE164Phone(toPhone));
}

function updateJobSmsStatusAsync(ticketId, smsStatus) {
  if (!ticketId) return;
  try {
    const { jobs } = getCollections();
    jobs
      .updateOne(
        { ticketId },
        { $set: { smsStatus, updatedAt: new Date() } },
        { writeConcern: { w: 1 } }
      )
      .catch((err) => {
        logger.warn('Failed to update job smsStatus', { ticketId, smsStatus, error: err.message });
      });
  } catch (err) {
    logger.warn('Skipping smsStatus update; DB unavailable', { ticketId, error: err.message });
  }
}

function sendSmsFireAndForget({ to, body, ticketId, purpose }) {
  const validTo = normalizeE164Phone(to);
  if (!validTo || !canSendSms(validTo)) {
    return false;
  }

  updateJobSmsStatusAsync(ticketId, 'queued');

  getTwilioClient()
    .messages.create({
      from: env.twilioSmsFrom,
      to: validTo,
      body,
    })
    .then((msg) => {
      logger.info('SMS notification sent', { ticketId, purpose, sid: msg.sid });
      updateJobSmsStatusAsync(ticketId, 'sent');
    })
    .catch((err) => {
      logger.warn('SMS notification failed', { ticketId, purpose, error: err.message });
      updateJobSmsStatusAsync(ticketId, 'failed');
    });

  return true;
}

function queueBookingSms({ ticketId, contactPhone, category, hostelBlock, roomNumber, spokenSlot, staffName }) {
  if (!canSendSms(contactPhone)) return false;
  const body = `Hostel Maintenance Ticket ${ticketId}: ${category} job scheduled for Block ${hostelBlock} Room ${roomNumber}, ${spokenSlot}. Assigned to ${staffName}.`;
  return sendSmsFireAndForget({ to: contactPhone, body, ticketId, purpose: 'booking_confirmation' });
}

function queueCancellationSms({ ticketId, contactPhone, category, hostelBlock, roomNumber }) {
  if (!canSendSms(contactPhone)) return false;
  const body = `Hostel Maintenance Ticket ${ticketId} (${category}, Block ${hostelBlock} Room ${roomNumber}) has been cancelled.`;
  return sendSmsFireAndForget({ to: contactPhone, body, ticketId, purpose: 'cancellation_confirmation' });
}

function queueEmergencyAlert({ ticketId, category, hostelBlock, roomNumber, issueSummary }) {
  logger.warn('EMERGENCY ESCALATION ALERT', {
    ticketId,
    category,
    hostelBlock,
    roomNumber,
    issueSummary,
  });

  if (!canSendSms(env.wardenPhone)) return false;
  const body = `URGENT Hostel Dispatch ${ticketId} (${category}) - Block ${hostelBlock} Room ${roomNumber}: ${issueSummary}`;
  return sendSmsFireAndForget({ to: env.wardenPhone, body, ticketId, purpose: 'emergency_warden_alert' });
}

module.exports = {
  canSendSms,
  queueBookingSms,
  queueCancellationSms,
  queueEmergencyAlert,
};
