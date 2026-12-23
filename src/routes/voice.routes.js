const express = require('express');
const twilio = require('twilio');
const env = require('../config/env');
const logger = require('../utils/logger');
const voiceController = require('../controllers/voice.controller');

const router = express.Router();

function getExternalWebhookUrl(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const protocol = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  const forwardedHost = req.get('x-forwarded-host');
  const host = forwardedHost ? forwardedHost.split(',')[0].trim() : req.get('host');

  return `${protocol}://${host}${req.originalUrl}`;
}

function validateTwilioWebhook(req, res, next) {
  if (!env.validateTwilioSignature) {
    return next();
  }

  const signature = req.get('X-Twilio-Signature');
  if (!signature) {
    logger.warn('Rejected Twilio webhook: missing X-Twilio-Signature header', {
      path: req.originalUrl,
    });
    return res.status(403).type('text/plain').send('Missing Twilio signature.');
  }

  const webhookUrl = getExternalWebhookUrl(req);
  const params = req.body && typeof req.body === 'object' ? req.body : {};
  const isValid = twilio.validateRequest(env.twilioAuthToken, signature, webhookUrl, params);

  if (!isValid) {
    logger.warn('Rejected Twilio webhook: invalid X-Twilio-Signature', {
      webhookUrl,
      callSid: params.CallSid,
    });
    return res.status(403).type('text/plain').send('Invalid Twilio signature.');
  }

  return next();
}

router.post('/voice', validateTwilioWebhook, voiceController.handleIncomingVoice);

module.exports = router;
