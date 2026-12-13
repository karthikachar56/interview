// db/init-mongo.js
// Run: MONGO_URI=mongodb://localhost:27017 node db/init-mongo.js

const path = require('path');
require('dotenv').config();
require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') });
const { MongoClient } = require('mongodb');

const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017';
const DB_NAME = 'ai_interview';

async function run() {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    console.log('Connected to MongoDB');
    const db = client.db(DB_NAME);

    // Create collections
    const collections = await db.listCollections().toArray();
    const names = collections.map(c => c.name);

    if (!names.includes('interviewsessions')) await db.createCollection('interviewsessions');
    if (!names.includes('interviewquestions')) await db.createCollection('interviewquestions');
    if (!names.includes('aiconfigs')) await db.createCollection('aiconfigs');

    console.log('Collections ensured: interviewsessions, interviewquestions, aiconfigs');

    // High-concurrency indexes for 15,000+ simultaneous users
    await db.collection('interviewsessions').createIndex({ sessionId: 1 }, { unique: true });
    await db.collection('interviewsessions').createIndex({ srn: 1, status: 1, completedAt: -1 });
    await db.collection('interviewsessions').createIndex({ usn: 1, status: 1, completedAt: -1 });
    await db.collection('interviewsessions').createIndex({ srn: 1, startTime: -1 });
    await db.collection('interviewsessions').createIndex({ updatedAt: -1 });
    await db.collection('interviewsessions').createIndex({ status: 1, score: -1 });

    console.log('Production indexes created');

    // Seed interview questions
    const fs = require('fs');
    const path = require('path');
    const questionsCount = await db.collection('interviewquestions').countDocuments();
    if (questionsCount === 0) {
      try {
        const questionsPath = path.join(__dirname, 'fallback-questions.json');
        const questionsData = JSON.parse(fs.readFileSync(questionsPath, 'utf8'));
        const seedDoc = { _id: 'global_questions', ...questionsData };
        await db.collection('interviewquestions').insertOne(seedDoc);
        console.log('Seeded interview questions into the database');
      } catch (e) {
        console.error('Failed to seed questions:', e);
      }
    }

    console.log(`Database "${DB_NAME}" initialized successfully.`);
  } catch (err) {
    console.error('Error initializing database:', err);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

run();
