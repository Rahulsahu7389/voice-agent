const { MongoClient } = require('mongodb');
const env = require('../config/env');
const logger = require('../utils/logger');

let client = null;
let db = null;

async function connectMongo() {
  if (db) {
    return db;
  }

  const startedAt = Date.now();
  client = new MongoClient(env.mongodbUri, {
    minPoolSize: 5,
    maxPoolSize: 20,
    maxIdleTimeMS: 60000,
    serverSelectionTimeoutMS: 5000,
    retryWrites: true,
  });

  await client.connect();
  db = client.db(env.mongodbDbName);

  // Warm the connection pool once at startup.
  await db.command({ ping: 1 });

  logger.info('MongoDB connected and warmed', {
    dbName: env.mongodbDbName,
    connectMs: Date.now() - startedAt,
  });

  return db;
}

function getDb() {
  if (!db) {
    throw new Error('MongoDB is not initialized. Call connectMongo() first.');
  }
  return db;
}

function getCollections() {
  const database = getDb();
  return {
    staff: database.collection('staff'),
    jobs: database.collection('jobs'),
    callLogs: database.collection('call_logs'),
  };
}

async function closeMongo() {
  if (!client) {
    return;
  }
  try {
    await client.close();
    logger.info('MongoDB connection closed');
  } finally {
    client = null;
    db = null;
  }
}

module.exports = {
  connectMongo,
  getDb,
  getCollections,
  closeMongo,
};
