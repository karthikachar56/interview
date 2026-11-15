const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');
require('dotenv').config();
require('dotenv').config({ path: path.join(__dirname, '.env.local') });

const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/ai_interview';
const DB_NAME = 'ai_interview';

async function clearData() {
  console.log('Connecting to MongoDB...');
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    const db = client.db(DB_NAME);
    const result = await db.collection('interviewsessions').deleteMany({});
    console.log(`Deleted ${result.deletedCount} sessions from MongoDB.`);
  } catch (err) {
    console.error('Error clearing MongoDB:', err.message);
  } finally {
    await client.close();
  }

  const fallbackPath = path.join(__dirname, 'db', 'fallback-sessions.json');
  try {
    fs.writeFileSync(fallbackPath, '[]', 'utf8');
    console.log('Cleared fallback-sessions.json.');
  } catch (err) {
    console.error('Error clearing fallback-sessions.json:', err.message);
  }
}

clearData();
