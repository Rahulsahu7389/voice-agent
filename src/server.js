const http = require('http');
const env = require('./config/env');
const logger = require('./utils/logger');
const createApp = require('./app');
const { createCallSessionManager } = require('./websocket/call-session.manager');
const { createConversationRelayServer } = require('./websocket/conversation-relay.server');

const SHUTDOWN_TIMEOUT_MS = 5000;

function getRelayPath(publicWssUrl) {
  const pathname = new URL(publicWssUrl).pathname;
  return pathname && pathname !== '/' ? pathname : '/media';
}

function startServer() {
  const app = createApp();
  const httpServer = http.createServer(app);
  const relayPath = getRelayPath(env.publicWssUrl);
  const sessionManager = createCallSessionManager();
  const relayServer = createConversationRelayServer(httpServer, sessionManager, { relayPath });

  let isShuttingDown = false;

  async function shutdown(signal) {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    logger.info('Graceful shutdown initiated', { signal });

    const forceExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing process exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }

    try {
      const httpClosed = new Promise((resolve, reject) => {
        httpServer.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });

      relayServer.rejectNewConnections();
      await sessionManager.closeAllSessions();
      await relayServer.close();

      if (typeof httpServer.closeIdleConnections === 'function') {
        httpServer.closeIdleConnections();
      }
      await httpClosed;

      clearTimeout(forceExitTimer);
      logger.info('Server shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error('Error during graceful shutdown', { error: err.message });
      process.exit(1);
    }
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  httpServer.listen(env.port, () => {
    logger.info('HTTP server listening', {
      port: env.port,
      voiceWebhookPath: '/voice',
    });
    logger.info('ConversationRelay WebSocket server listening', {
      port: env.port,
      relayPath,
      publicWssUrl: env.publicWssUrl,
    });

    if (!env.validateTwilioSignature) {
      logger.warn('Twilio signature validation is DISABLED (VALIDATE_TWILIO_SIGNATURE=false). Enable it in deployed environments.');
    }
  });

  return {
    httpServer,
    sessionManager,
    relayServer,
    shutdown,
  };
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
