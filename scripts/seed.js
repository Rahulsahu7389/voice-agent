const dotenv = require('dotenv');
dotenv.config();

const { MongoClient } = require('mongodb');

const ALL_BLOCKS = ['A', 'B', 'C', 'D', 'H'];
const ALL_SLOTS = ['09_11', '11_13', '14_16', '16_18', '18_20'];

const SEED_STAFF = [
  {
    _id: 'STF-ELC-01',
    name: 'Rajesh Verma',
    category: 'electrical',
    isActive: true,
    hostelZones: ALL_BLOCKS,
    shiftSlotIds: ALL_SLOTS,
    phone: null,
  },
  {
    _id: 'STF-ELC-02',
    name: 'Amit Sharma',
    category: 'electrical',
    isActive: true,
    hostelZones: ALL_BLOCKS,
    shiftSlotIds: ALL_SLOTS,
    phone: null,
  },
  {
    _id: 'STF-FRN-01',
    name: 'Suresh Kumar',
    category: 'furniture',
    isActive: true,
    hostelZones: ALL_BLOCKS,
    shiftSlotIds: ALL_SLOTS,
    phone: null,
  },
  {
    _id: 'STF-CLN-01',
    name: 'Meena Devi',
    category: 'cleaning',
    // Seeded inactive so Scenario 2 ("no active cleaning staff") works out of the box.
    // Toggle live via PATCH /admin/staff/STF-CLN-01 with { "isActive": true }.
    isActive: false,
    hostelZones: ALL_BLOCKS,
    shiftSlotIds: ALL_SLOTS,
    phone: null,
  },
];

async function runSeed() {
  const uri = (process.env.MONGODB_URI || '').trim();
  const dbName = (process.env.MONGODB_DB_NAME || 'hostel_dispatch').trim();

  if (!uri) {
    throw new Error('MONGODB_URI is required to run scripts/seed.js');
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db(dbName);
    const staff = db.collection('staff');
    const now = new Date();

    const ops = SEED_STAFF.map((doc) => ({
      updateOne: {
        filter: { _id: doc._id },
        update: {
          $set: {
            name: doc.name,
            category: doc.category,
            isActive: doc.isActive,
            hostelZones: doc.hostelZones,
            shiftSlotIds: doc.shiftSlotIds,
            phone: doc.phone,
            updatedAt: now,
          },
        },
        upsert: true,
      },
    }));

    const result = await staff.bulkWrite(ops);
    console.log(
      `Seeded staff collection in "${dbName}" (upserted=${result.upsertedCount}, modified=${result.modifiedCount}, matched=${result.matchedCount}).`
    );
  } finally {
    await client.close();
  }
}

runSeed().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
