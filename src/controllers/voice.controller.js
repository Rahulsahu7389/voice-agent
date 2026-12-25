const twilio = require('twilio');
const env = require('../config/env');
const logger = require('../utils/logger');

const VoiceResponse = twilio.twiml.VoiceResponse;

const WELCOME_GREETING =
  'Hello, you have reached Campus Hostel Maintenance. I can help with electrical, furniture, or cleaning issues. How can I help you today?';

function handleIncomingVoice(req, res) {
  const callSid = req.body && req.body.CallSid ? String(req.body.CallSid) : undefined;
  const callStatus = req.body && req.body.CallStatus ? String(req.body.CallStatus) : undefined;

  logger.info('Incoming Twilio voice webhook received', {
    callSid,
    callStatus,
    relayUrl: env.publicWssUrl,
  });

  const twiml = new VoiceResponse();
  const connect = twiml.connect();
  connect.conversationRelay({
    url: env.publicWssUrl,
    welcomeGreeting: WELCOME_GREETING,
  });

  res.type('text/xml');
  res.status(200).send(twiml.toString());
}

module.exports = {
  WELCOME_GREETING,
  handleIncomingVoice,
};
