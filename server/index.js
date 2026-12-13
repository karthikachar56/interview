// server/index.js
// Express backend and WebSocket server for AI Interview App

const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') });

const express = require('express');
const fs = require('fs').promises;
const { MongoClient } = require('mongodb');
const http = require('http');
const { WebSocketServer } = require('ws');
const { GoogleGenAI } = require('@google/genai');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security HTTP Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss: https:; frame-ancestors 'self';"
  );
  next();
});

// Lightweight Bounded In-Memory Rate Limiter (NAT-safe & memory-capped)
const rateLimitMap = new Map();
const MAX_RATE_LIMIT_ENTRIES = 100000;

function rateLimit(keyPrefix, maxRequests, windowMs, keyResolver = null) {
  return (req, res, next) => {
    const resolved = keyResolver ? keyResolver(req) : (req.ip || req.connection.remoteAddress || '127.0.0.1');
    const key = `${keyPrefix}:${resolved}`;
    const now = Date.now();
    let record = rateLimitMap.get(key);
    if (!record || now > record.resetTime) {
      if (rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
        const oldestKey = rateLimitMap.keys().next().value;
        rateLimitMap.delete(oldestKey);
      }
      record = { count: 1, resetTime: now + windowMs };
      rateLimitMap.set(key, record);
      return next();
    }
    record.count++;
    if (record.count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    next();
  };
}

// Cleanup expired rate limit records periodically
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitMap.entries()) {
    if (now > v.resetTime) rateLimitMap.delete(k);
  }
}, 5 * 60 * 1000);

// Bounded TTL Cache to absorb polling & read storms at 15,000+ concurrent users
class TTLCache {
  constructor(maxSize = 20000, defaultTtlMs = 8000) {
    this.maxSize = maxSize;
    this.defaultTtlMs = defaultTtlMs;
    this.map = new Map();
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.map.size >= this.maxSize && !this.map.has(key)) {
      const oldestKey = this.map.keys().next().value;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
  delete(key) {
    this.map.delete(key);
  }
}

const sessionCache = new TTLCache(25000, 8000);
const questionsCache = new TTLCache(10, 5 * 60 * 1000);
const leaderboardCache = new TTLCache(5, 30 * 1000);

// Authentication & Cryptographic Security Helpers
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET is not set. Using ephemeral secret (sessions will reset across restarts/serverless instances).');
}
if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'admin123') {
  console.warn('WARNING: ADMIN_PASSWORD is using a weak or default value. Set a strong ADMIN_PASSWORD in environment variables.');
}

function isHttpsRequest(req) {
  return Boolean(
    req?.secure ||
    req?.headers?.['x-forwarded-proto'] === 'https' ||
    process.env.VERCEL ||
    process.env.NODE_ENV === 'production'
  );
}

function buildCookie(name, value, maxAgeSeconds, req, sameSite = 'Strict') {
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${maxAgeSeconds}${secureAttr}`;
}

function parseCookies(req) {
  const list = {};
  const rc = req?.headers?.cookie;
  if (!rc) return list;
  rc.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    if (parts.length >= 2) {
      const key = parts.shift().trim();
      try {
        list[key] = decodeURIComponent(parts.join('='));
      } catch {
        list[key] = parts.join('=');
      }
    }
  });
  return list;
}

function createAdminToken() {
  const expiresAt = Date.now() + 8 * 3600 * 1000; // 8 hours
  const payload = `admin:${expiresAt}`;
  const hmac = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}:${hmac}`;
}

function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split(':');
  if (parts.length !== 3) return false;
  const [role, expiresStr, signature] = parts;
  if (role !== 'admin') return false;
  const expiresAt = parseInt(expiresStr, 10);
  if (isNaN(expiresAt) || Date.now() > expiresAt) return false;
  const expectedPayload = `${role}:${expiresStr}`;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(expectedPayload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch {
    return false;
  }
}

function getAdminAuth(req) {
  if (!req) return false;
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    if (verifyAdminToken(bearerToken)) return true;
  }
  const cookies = parseCookies(req);
  return verifyAdminToken(cookies['admin_auth']);
}

function createStudentToken(srn) {
  const cleanSrn = String(srn || '').trim().toUpperCase();
  const expiresAt = Date.now() + 24 * 3600 * 1000; // 24 hours
  const payload = `student:${cleanSrn}:${expiresAt}`;
  const hmac = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}:${hmac}`;
}

function verifyStudentToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split(':');
  if (parts.length !== 4) return null;
  const [role, srn, expiresStr, signature] = parts;
  if (role !== 'student' || !srn) return null;
  const expiresAt = parseInt(expiresStr, 10);
  if (isNaN(expiresAt) || Date.now() > expiresAt) return null;
  const expectedPayload = `${role}:${srn}:${expiresStr}`;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(expectedPayload).digest('hex');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSig, 'hex'))) {
      return null;
    }
    return { srn };
  } catch {
    return null;
  }
}

function getStudentAuth(req) {
  if (!req) return null;
  const cookies = parseCookies(req);
  return verifyStudentToken(cookies['student_auth']);
}

function timingSafeCompareStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPassword(password) {
  if (!password) return { hash: null, salt: null };
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

function verifyPassword(password, storedHash, storedSalt) {
  if (!password || !storedHash) return false;
  if (!storedSalt) {
    // Legacy plaintext password compatibility
    return password === storedHash;
  }
  const hash = crypto.scryptSync(password, storedSalt, 64).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(storedHash, 'hex'));
  } catch {
    return false;
  }
}

function sanitizeSession(session) {
  if (!session) return session;
  const copy = { ...session };
  delete copy.password;
  delete copy.passwordHash;
  delete copy.passwordSalt;
  return copy;
}

// Sensitive files and directories access guard (must run before static serving)
app.use((req, res, next) => {
  const cleanPath = req.path.toLowerCase().replace(/\\/g, '/');

  // Block direct access to internal server directories & hidden files
  if (
    cleanPath.startsWith('/server') ||
    cleanPath.startsWith('/db') ||
    cleanPath.startsWith('/node_modules') ||
    cleanPath.startsWith('/tmp') ||
    cleanPath.startsWith('/.') ||
    cleanPath.includes('/.')
  ) {
    return res.status(403).json({ error: 'Forbidden: Access to protected directory is denied.' });
  }

  // Block direct downloading of sensitive backend source/config/metadata files
  if (
    cleanPath.endsWith('.json') ||
    cleanPath.endsWith('.js') ||
    cleanPath.endsWith('.ts') ||
    cleanPath.endsWith('.py') ||
    cleanPath.endsWith('.md') ||
    cleanPath.endsWith('.yml') ||
    cleanPath.endsWith('.yaml') ||
    cleanPath.endsWith('.lock') ||
    cleanPath.endsWith('.conf') ||
    cleanPath.includes('dockerfile')
  ) {
    return res.status(403).json({ error: 'Forbidden: Direct access to source and configuration files is denied.' });
  }

  // Admin page protection: require authentication before loading admin HTML files
  if (cleanPath.startsWith('/admin') && cleanPath.endsWith('.html') && cleanPath !== '/admin_login.html') {
    if (!getAdminAuth(req)) {
      return res.redirect('/admin_login.html');
    }
  }

  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..'), {
  setHeaders: (res, filePath) => {
    const normalized = filePath.replace(/\\/g, '/');
    if (normalized.includes('/avatar_idle/') || normalized.includes('/avatar_speak/')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(css|jpeg|jpg|png|svg|ico)$/i.test(normalized)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
  }
}));

let cachedInstructions = null;


const sessions = new Map();
function getSession(id) {
  if (!sessions.has(id)) {
    sessions.set(id, { admins: new Set(), candidates: new Set(), lastDraft: null });
  }
  return sessions.get(id);
}

function broadcastDraft(id, text) {
  const session = getSession(id);
  session.lastDraft = text;
  console.log(`broadcastDraft: session=${id} adminCount=${session.admins.size}`);
  for (const ws of session.admins) {
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ type: 'draft', text }));
      } catch (err) {
        console.warn('broadcastDraft send failed:', err.message);
      }
    }
  }
}

function cleanupClient(ws) {
  if (!ws.sessionId) return;
  const session = sessions.get(ws.sessionId);
  if (!session) return;
  const target = ws.role === 'admin' ? session.admins : session.candidates;
  target.delete(ws);
  if (session.admins.size === 0 && session.candidates.size === 0) {
    sessions.delete(ws.sessionId);
  }
}

const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/ai_interview';
const DB_NAME = 'ai_interview';
const sessionsFallbackPath = path.join(__dirname, '..', 'db', 'fallback-sessions.json');
let dbClient = null;
let dbConnectPromise = null;
let mongoRetryAt = 0;
let indexesEnsured = false;
let mongoUnavailable = process.env.USE_LOCAL_DB === 'true';
let backupSessions = [];

function loadFallback() {
  const fsSync = require('fs');
  try {
    const content = fsSync.readFileSync(sessionsFallbackPath, 'utf8');
    backupSessions = JSON.parse(content);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Failed to load fallback sessions data', err);
    backupSessions = [];
  }
}

let fallbackWritePending = false;
async function saveSessionsFallback() {
  if (fallbackWritePending) return;
  fallbackWritePending = true;
  try {
    await fs.writeFile(sessionsFallbackPath, JSON.stringify(backupSessions, null, 2), 'utf8');
  } catch (err) {
    console.warn('Failed to save fallback sessions data', err);
  } finally {
    fallbackWritePending = false;
  }
}

async function ensureDbIndexes(db) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    const col = db.collection('interviewsessions');
    await Promise.all([
      col.createIndex({ sessionId: 1 }, { unique: true, background: true }),
      col.createIndex({ srn: 1, status: 1, completedAt: -1 }, { background: true }),
      col.createIndex({ usn: 1, status: 1, completedAt: -1 }, { background: true }),
      col.createIndex({ srn: 1, startTime: -1 }, { background: true }),
      col.createIndex({ updatedAt: -1 }, { background: true }),
      col.createIndex({ status: 1, score: -1 }, { background: true })
    ]);
  } catch (err) {
    console.warn('Index creation note:', err.message);
  }
}

async function connectDb() {
  if (process.env.USE_LOCAL_DB === 'true') {
    mongoUnavailable = true;
    return null;
  }
  if (dbClient) {
    mongoUnavailable = false;
    return dbClient;
  }
  if (Date.now() < mongoRetryAt) {
    return null;
  }
  if (dbConnectPromise) {
    return dbConnectPromise;
  }

  const client = new MongoClient(MONGO_URI, {
    maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 100),
    minPoolSize: 5,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
    socketTimeoutMS: 10000,
    retryWrites: true,
    family: 4,
  });

  dbConnectPromise = (async () => {
    try {
      await client.connect();
      dbClient = client;
      mongoUnavailable = false;
      mongoRetryAt = 0;
      console.log('Connected to MongoDB');
      void ensureDbIndexes(client.db(DB_NAME));
      return dbClient;
    } catch (err) {
      console.warn('MongoDB unavailable (retrying in 10s):', err.message);
      mongoUnavailable = true;
      mongoRetryAt = Date.now() + 10000; // Circuit breaker: auto-recover after 10s
      try {
        await client.close();
      } catch (cleanupErr) {
        console.warn('Failed to close Mongo client after connect failure:', cleanupErr.message);
      }
      return null;
    } finally {
      dbConnectPromise = null;
    }
  })();

  return dbConnectPromise;
}

async function get10QuestionsForRoundAndLevel(round, level = 1) {
  const normalizedRound = String(round || 'Technical Round').trim();
  let questionsObj = questionsCache.get('global_questions');

  if (!questionsObj) {
    try {
      if (mongoUnavailable) {
        const fsSync = require('fs');
        const questionsPath = path.join(__dirname, '..', 'db', 'fallback-questions.json');
        questionsObj = JSON.parse(fsSync.readFileSync(questionsPath, 'utf8'));
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          questionsObj = await db.collection('interviewquestions').findOne({ _id: 'global_questions' });
        }
      }
      if (questionsObj) {
        questionsCache.set('global_questions', questionsObj);
      }
    } catch (err) {
      console.error('Failed to fetch questions from DB/fallback:', err);
    }
  }

  if (!questionsObj) {
    return ["Can you tell me about yourself?", "What is your biggest achievement?", "What is your greatest strength?"];
  }

  // Try exact match or normalized match ignoring _id
  let poolKey = Object.keys(questionsObj).find(k => k !== '_id' && k.toLowerCase().replace(/\s+/g, '') === normalizedRound.toLowerCase().replace(/\s+/g, ''));
  if (!poolKey) poolKey = Object.keys(questionsObj).find(k => k !== '_id') || 'Basic Introduction';

  const pool = questionsObj[poolKey] || [];
  if (pool.length === 0) return ["Can you tell me about yourself?", "What is your biggest achievement?", "What is your greatest strength?"];

  const numLevel = Math.max(1, Math.min(25, parseInt(level) || 1));
  const startIndex = (numLevel - 1) * 10;

  let levelQuestions = pool.slice(startIndex, startIndex + 10);
  if (levelQuestions.length === 0) {
    levelQuestions = pool.slice(0, 10);
  }

  if (normalizedRound.toLowerCase().includes('basic introduction') && numLevel === 1) {
    const forcedQuestion = "Can you tell me about yourself?";
    const filtered = levelQuestions.filter(q => q.toLowerCase() !== forcedQuestion.toLowerCase());
    return [forcedQuestion, ...filtered].slice(0, 10);
  }

  return levelQuestions;
}



// AI Concurrency Semaphore & Circuit Breaker (prevents Gemini 429 cascade under heavy load)
const AI_MAX_CONCURRENT = Number(process.env.AI_MAX_CONCURRENT || 15);
const AI_MAX_QUEUE = Number(process.env.AI_MAX_QUEUE || 100);
let aiActiveCount = 0;
const aiWaitQueue = [];
let aiCooldownUntil = 0;

function acquireAiSlot(timeoutMs = 4000) {
  if (Date.now() < aiCooldownUntil) {
    return Promise.resolve(false);
  }
  if (aiActiveCount < AI_MAX_CONCURRENT) {
    aiActiveCount++;
    return Promise.resolve(true);
  }
  if (aiWaitQueue.length >= AI_MAX_QUEUE) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      const idx = aiWaitQueue.indexOf(grant);
      if (idx !== -1) aiWaitQueue.splice(idx, 1);
      resolve(false);
    }, timeoutMs);
    function grant() {
      clearTimeout(timer);
      aiActiveCount++;
      resolve(true);
    }
    aiWaitQueue.push(grant);
  });
}

function releaseAiSlot() {
  aiActiveCount = Math.max(0, aiActiveCount - 1);
  const next = aiWaitQueue.shift();
  if (next) next();
}

function computeHeuristicMetrics(cleanAnswer, questionAsked) {
  const lowerAnswer = cleanAnswer.toLowerCase();
  const fillerWords = ['hi', 'hello', 'hey', 'ok', 'okay', 'yes', 'no', 'yeah', 'idk', 'pass', "don't know", 'dont know', 'skip', 'nothing', 'hm', 'hmm'];
  const words = cleanAnswer.split(/\s+/).filter(w => w.length > 0);
  const isTrivial = words.length <= 3 || fillerWords.includes(lowerAnswer);

  if (isTrivial) {
    return {
      isTrivial: true,
      metrics: {
        confidence: 0,
        vocabulary: 0,
        answering: 0,
        nervousness: 8,
        faceExpression: 2,
        questionUnderstand: 0,
        answerScore: 0
      }
    };
  }

  const uniqueRatio = new Set(words.map(w => w.toLowerCase().replace(/[^a-z0-9]/g, ''))).size / Math.max(1, words.length);
  const qWords = new Set(String(questionAsked || '').toLowerCase().split(/\W+/).filter(w => w.length > 3));
  const aWords = new Set(lowerAnswer.split(/\W+/).filter(w => w.length > 3));
  let overlap = 0;
  for (const qw of qWords) {
    if (aWords.has(qw)) overlap++;
  }

  const lengthScore = Math.min(10, Math.max(3, Math.round(words.length / 5)));
  const vocabScore = Math.min(9, Math.max(4, Math.round(uniqueRatio * 9)));
  const relevanceBonus = overlap > 0 ? 2 : 0;
  const answerScore = Math.min(9, Math.max(3, Math.round((lengthScore + vocabScore) / 2) + (relevanceBonus > 0 ? 1 : 0)));

  return {
    isTrivial: false,
    metrics: {
      confidence: Math.min(9, Math.max(4, lengthScore)),
      vocabulary: vocabScore,
      answering: answerScore,
      nervousness: words.length > 15 ? 3 : 5,
      faceExpression: 6,
      questionUnderstand: Math.min(9, Math.max(4, answerScore + relevanceBonus)),
      answerScore
    }
  };
}

async function generateContentWithRetry(promptConfig, maxRetries = 3, delayMs = 3000) {
  let attempt = 0;
  while (attempt < maxRetries) {
    const acquired = await acquireAiSlot(5000);
    if (!acquired) {
      throw new Error('AI concurrency queue saturated or cooling down');
    }
    try {
      const response = await ai.models.generateContent(promptConfig);
      return response;
    } catch (err) {
      attempt++;
      const isRateLimit = err.message && (
        err.message.includes('429') ||
        err.message.toLowerCase().includes('quota') ||
        err.message.toLowerCase().includes('rate limit') ||
        err.message.toLowerCase().includes('resource_exhausted')
      );
      if (isRateLimit) {
        aiCooldownUntil = Date.now() + 5000;
      }
      if (isRateLimit && attempt < maxRetries) {
        console.warn(`Gemini API rate limited (429). Retrying attempt ${attempt}/${maxRetries} after ${delayMs}ms...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        delayMs *= 2;
      } else {
        throw err;
      }
    } finally {
      releaseAiSlot();
    }
  }
}

async function evaluateAndCorrectResponse(sessionId, rawAnswer, questionAsked) {
  const cleanAnswer = (rawAnswer || '').trim();
  const heuristic = computeHeuristicMetrics(cleanAnswer, questionAsked);
  const isTrivial = heuristic.isTrivial;

  let result = {
    correctedText: rawAnswer,
    metrics: heuristic.metrics
  };

  const allowPerAnswerAi = process.env.ENABLE_PER_ANSWER_AI !== 'false';
  if (!allowPerAnswerAi || !process.env.GEMINI_API_KEY || !rawAnswer || cleanAnswer.length === 0 || isTrivial) {
    // Still persist metrics even when skipping AI call under high scale or trivial answers
  } else {
    const prompt = `You are an expert, strict interview evaluator and speech-to-text transcription corrector.
Analyze this candidate response to the interview question.

Context:
Interviewer Asked: "${questionAsked}"
Raw Transcription: "${rawAnswer}"

CRITICAL SCORING RULES:
- If the candidate's answer is a trivial greeting, filler, refusal, or non-answer (e.g. "hi", "hello", "yes", "no", "idk", "pass", "ok", or very short irrelevant phrase under 5 words), you MUST score:
  answerScore = 0
  answering = 0
  vocabulary = 0
  confidence = 0
  questionUnderstand = 0
- "answerScore" measures how correctly, accurately, and completely the candidate answered the specific question:
  10 = Perfect, highly detailed, accurate answer
  5-7 = Average answer with partial detail
  1-3 = Very weak or barely relevant answer
  0 = Wrong, trivial greeting ("hi"), refusal ("idk"), or no actual answer provided.

Tasks:
1. Correct obvious garbled/misheard words in the Raw Transcription.
2. Evaluate performance on a scale of 0 to 10 for:
   "confidence", "vocabulary", "answering", "nervousness", "faceExpression", "questionUnderstand", "answerScore".

Respond ONLY with a valid JSON object in this exact format:
{
  "correctedText": "<corrected transcript string>",
  "metrics": {
    "confidence": <0-10>,
    "vocabulary": <0-10>,
    "answering": <0-10>,
    "nervousness": <0-10>,
    "faceExpression": <0-10>,
    "questionUnderstand": <0-10>,
    "answerScore": <0-10>
  }
}`;

    const slot = await acquireAiSlot(2500);
    if (slot) {
      try {
        let parsed = {};
        try {
          const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: prompt,
            config: { responseMimeType: "application/json" }
          });
          const raw = (response.text || '').trim();
          const jsonMatch = raw.match(/\{[\s\S]*\}/);
          parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw);
        } catch (aiErr) {
          if (aiErr.message && (aiErr.message.includes('429') || aiErr.message.toLowerCase().includes('quota'))) {
            aiCooldownUntil = Date.now() + 8000;
          }
          console.warn("evaluateAndCorrectResponse AI/Parse error (using heuristic fallback):", aiErr.message);
        }

        if (parsed.correctedText) {
          result.correctedText = parsed.correctedText;
        }

        if (parsed.metrics) {
          const fallbackVal = 4;
          const getMetric = (val) => (val === undefined || val === null || isNaN(Number(val))) ? fallbackVal : Number(val);

          let answerScoreVal = Math.min(10, Math.max(0, getMetric(parsed.metrics.answerScore)));
          let answeringVal = Math.min(10, Math.max(0, getMetric(parsed.metrics.answering)));
          let vocabVal = Math.min(10, Math.max(0, getMetric(parsed.metrics.vocabulary)));
          let confidenceVal = Math.min(10, Math.max(0, getMetric(parsed.metrics.confidence)));
          let qUnderstandVal = Math.min(10, Math.max(0, getMetric(parsed.metrics.questionUnderstand)));

          result.metrics = {
            confidence: confidenceVal,
            vocabulary: vocabVal,
            answering: answeringVal,
            nervousness: Math.min(10, Math.max(0, getMetric(parsed.metrics.nervousness))),
            faceExpression: Math.min(10, Math.max(0, getMetric(parsed.metrics.faceExpression))),
            questionUnderstand: qUnderstandVal,
            answerScore: answerScoreVal
          };
        }
      } finally {
        releaseAiSlot();
      }
    }
  }

  try {
    const calculateAverages = (history) => {
      const count = Math.max(1, history.length);
      return {
        confidence: Math.round(history.reduce((a, b) => a + (b.confidence || 0), 0) / count),
        vocabulary: Math.round(history.reduce((a, b) => a + (b.vocabulary || 0), 0) / count),
        answering: Math.round(history.reduce((a, b) => a + (b.answering || 0), 0) / count),
        nervousness: Math.round(history.reduce((a, b) => a + (b.nervousness || 0), 0) / count),
        faceExpression: Math.round(history.reduce((a, b) => a + (b.faceExpression || 0), 0) / count),
        questionUnderstand: Math.round(history.reduce((a, b) => a + (b.questionUnderstand || 0), 0) / count)
      };
    };

    if (mongoUnavailable) {
      let session = backupSessions.find(s => s.sessionId === sessionId);
      if (session) {
        if (Array.isArray(session.transcript)) {
          const msg = session.transcript.find(m => m.role === 'student' && m.text === rawAnswer);
          if (msg) msg.text = result.correctedText;
        }
        if (!session.vallyMetricsHistory) session.vallyMetricsHistory = [];
        session.vallyMetricsHistory.push(result.metrics);
        session.vallyMetrics = calculateAverages(session.vallyMetricsHistory);
        sessionCache.delete(sessionId);
        await saveSessionsFallback();
      }
    } else {
      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('interviewsessions').updateOne(
          { sessionId },
          {
            $push: { vallyMetricsHistory: result.metrics },
            $set: { updatedAt: new Date() }
          }
        );
        const session = await db.collection('interviewsessions').findOne(
          { sessionId },
          { projection: { vallyMetricsHistory: 1, transcript: 1 } }
        );
        if (session) {
          const updates = {
            vallyMetrics: calculateAverages(session.vallyMetricsHistory || [result.metrics])
          };
          if (result.correctedText !== rawAnswer && Array.isArray(session.transcript)) {
            const msg = session.transcript.find(m => m.role === 'student' && m.text === rawAnswer);
            if (msg) {
              msg.text = result.correctedText;
              updates.transcript = session.transcript;
            }
          }
          await db.collection('interviewsessions').updateOne({ sessionId }, { $set: updates });
        }
        sessionCache.delete(sessionId);
      }
    }
  } catch (err) {
    console.error("evaluateAndCorrectResponse save error:", err);
  }

  return result;
}

async function runBackgroundEvaluation(sessionId, transcript, vallyMetricsHistory) {
  console.log(`Starting background evaluation for session ${sessionId}...`);
  try {
    let savedVallyMetrics = null;
    let historyForScore = vallyMetricsHistory || [];
    let warningsCount = 0;

    // Try to load the latest vallyMetricsHistory and cheatingWarnings from the DB/fallback if possible
    try {
      if (mongoUnavailable) {
        const s = backupSessions.find(x => x.sessionId === sessionId);
        if (s) {
          if (s.vallyMetricsHistory && s.vallyMetricsHistory.length > historyForScore.length) {
            historyForScore = s.vallyMetricsHistory;
          }
          if (s.cheatingWarnings !== undefined) {
            warningsCount = s.cheatingWarnings;
          }
        }
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          const s = await db.collection('interviewsessions').findOne({ sessionId });
          if (s) {
            if (s.vallyMetricsHistory && s.vallyMetricsHistory.length > historyForScore.length) {
              historyForScore = s.vallyMetricsHistory;
            }
            if (s.cheatingWarnings !== undefined) {
              warningsCount = s.cheatingWarnings;
            }
          }
        }
      }
    } catch (dbErr) {
      console.warn("Could not fetch latest history from DB on complete, using client history:", dbErr);
    }
    
    if (historyForScore.length > 0) {
      const count = historyForScore.length;
      savedVallyMetrics = {
        confidence: Math.round(historyForScore.reduce((a, b) => a + (b.confidence || 0), 0) / count),
        vocabulary: Math.round(historyForScore.reduce((a, b) => a + (b.vocabulary || 0), 0) / count),
        answering: Math.round(historyForScore.reduce((a, b) => a + (b.answering || 0), 0) / count),
        nervousness: Math.round(historyForScore.reduce((a, b) => a + (b.nervousness || 0), 0) / count),
        faceExpression: Math.round(historyForScore.reduce((a, b) => a + (b.faceExpression || 0), 0) / count),
        questionUnderstand: Math.round(historyForScore.reduce((a, b) => a + (b.questionUnderstand || 0), 0) / count)
      };
    }
    
    // Calculate real-time cumulative score from metrics instead of relying on the final AI evaluation
    const calculatedTotalScore = historyForScore.reduce((sum, item) => sum + (item.answerScore || 0), 0);
    const hasStudentAnswers = transcript.some(m => m.role === 'student');
    
    let score = Math.min(100, Math.max(0, calculatedTotalScore));
    let feedback = 'Good effort. Keep practicing to improve your interview skills.';
    let strengths = [
      { title: 'Willingness to Engage', detail: 'You showed great enthusiasm and active participation in answering the questions throughout the session.' }
    ];
    let improvements = [
      { title: 'Technical Depth', detail: 'Focus on providing deeper technical context and explaining underlying architectural concepts in your answers.' },
      { title: 'Clear Explanations', detail: 'Practice structuring your explanations step-by-step to improve clarity and logical coherence.' }
    ];

    if (warningsCount >= 1) {
      score = 0;
      feedback = 'The candidate was disqualified due to tab switching / window focus loss during the interview.';
      strengths = [
        { title: 'N/A', detail: 'No strengths recorded due to disqualification.' }
      ];
      improvements = [
        { title: 'Adhere to Guidelines', detail: 'Ensure you remain on the interview screen without switching tabs or losing window focus.' }
      ];
    } else if (!hasStudentAnswers) {
      score = 0;
      feedback = 'The candidate exited the interview without providing any answers.';
    } else {
      const transcriptStr = transcript.map(m => `${m.role === 'student' ? 'CANDIDATE' : 'INTERVIEWER'}: ${m.text}`).join('\n');
      
      let vallyMetricsStr = '';
      if (savedVallyMetrics) {
        vallyMetricsStr = `Here are the candidate's real-time behavioral metrics (out of 10) tracked during the interview:
Confidence: ${savedVallyMetrics.confidence}
Vocabulary: ${savedVallyMetrics.vocabulary}
Answering: ${savedVallyMetrics.answering}
Nervousness: ${savedVallyMetrics.nervousness}
Face Expression: ${savedVallyMetrics.faceExpression}
Understanding: ${savedVallyMetrics.questionUnderstand}\n`;
      }

      const evaluationPrompt = `You are an expert interview evaluator. Evaluate this interview transcript.
TRANSCRIPT:
${transcriptStr}
${vallyMetricsStr}
Evaluate the candidate and respond with ONLY valid JSON in this exact format:
{
  "feedback": "<A detailed, comprehensive overall evaluation of the candidate's performance, covering their technical skills, communication style, and confidence. Must be at least 2-3 sentences long.>",
  "strengths": [
    {
      "title": "<1-3 words title>",
      "detail": "<Detailed explanation of this strength with specific examples from their transcript and behavior. Must be 1-2 detailed sentences.>"
    }
  ],
  "improvements": [
    {
      "title": "<1-3 words title>",
      "detail": "<Detailed explanation of what to improve and concrete, actionable advice on how to improve. Must be 1-2 detailed sentences.>"
    }
  ]
}
Provide exactly 2-3 key strengths and exactly 2-3 key improvements based on the candidate's actual answers and behavioral metrics. Be detailed, constructive, and highly professional.`;

      if (process.env.GEMINI_API_KEY) {
        try {
          const response = await generateContentWithRetry({
            model: 'gemini-2.5-flash',
            contents: evaluationPrompt,
          }, 3, 5000);

          const raw = (response.text || '').trim();
          const jsonStr = raw.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
          const parsed = JSON.parse(jsonStr);

          if (parsed.feedback) feedback = parsed.feedback;
          if (Array.isArray(parsed.strengths)) strengths = parsed.strengths.slice(0, 3);
          if (Array.isArray(parsed.improvements)) improvements = parsed.improvements.slice(0, 3);
        } catch (aiErr) {
          console.error('AI evaluation failed, using defaults:', aiErr.message);
          feedback = "Excellent effort! You have successfully completed the interview. Keep practicing to refine your responses and communication delivery.";
          strengths = [
            { title: 'Active Engagement', detail: 'You actively engaged with the interviewer throughout the session, showing high motivation.' },
            { title: 'Logical Reasoning', detail: 'Your answers demonstrated a solid structured thought process and logical reasoning flow.' }
          ];
          improvements = [
            { title: 'Technical Depth', detail: 'Practice detailing the specific tools, libraries, and design choices relevant to the domain.' },
            { title: 'Articulation', detail: 'Work on refining your pacing and delivery structure to ensure your points are concise and clear.' }
          ];
        }
      } else {
        console.warn('GEMINI_API_KEY not set. Using fallback scoring.');
      }
    }

    const updateDoc = {
      status: 'completed',
      aiStatus: 'completed',
      completedAt: new Date(),
      updatedAt: new Date(),
      transcript,
      score,
      feedback,
      strengths,
      improvements,
      ...(savedVallyMetrics ? { vallyMetrics: savedVallyMetrics } : {})
    };

    if (mongoUnavailable) {
      let session = backupSessions.find(s => s.sessionId === sessionId);
      if (!session) {
        session = { sessionId, mode: 'ai', startTime: new Date() };
        backupSessions.unshift(session);
      }
      Object.assign(session, updateDoc);
      await saveSessionsFallback();
    } else {
      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('interviewsessions').updateOne(
          { sessionId },
          { $set: updateDoc }
        );
      } else {
        let session = backupSessions.find(s => s.sessionId === sessionId);
        if (!session) {
          session = { sessionId, mode: 'ai', startTime: new Date() };
          backupSessions.unshift(session);
        }
        Object.assign(session, updateDoc);
        await saveSessionsFallback();
      }
    }
    sessionCache.delete(sessionId);
    leaderboardCache.delete('top25');
    console.log(`Background evaluation completed successfully for session ${sessionId}`);
  } catch (backgroundErr) {
    console.error(`Error in runBackgroundEvaluation for session ${sessionId}:`, backgroundErr);
  }
}

async function findSessionById(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const cached = sessionCache.get(sessionId);
  if (cached) return cached;

  let session = null;
  if (mongoUnavailable) {
    session = backupSessions.find(s => s.sessionId === sessionId) || null;
  } else {
    const client = await connectDb();
    if (client) {
      const db = client.db(DB_NAME);
      session = await db.collection('interviewsessions').findOne({ sessionId });
    } else {
      session = backupSessions.find(s => s.sessionId === sessionId) || null;
    }
  }
  if (session) sessionCache.set(sessionId, session);
  return session;
}

async function authorizeSessionAccess(req, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return { authorized: false, status: 400, error: 'Missing sessionId' };
  }
  const session = await findSessionById(sessionId);
  if (getAdminAuth(req)) {
    if (!session) return { authorized: false, status: 404, error: 'Session not found' };
    return { authorized: true, isAdmin: true, session };
  }
  const studentAuth = getStudentAuth(req);
  if (!studentAuth) {
    return { authorized: false, status: 401, error: 'Authentication required' };
  }
  if (!session) {
    return { authorized: false, status: 404, error: 'Session not found' };
  }
  const ownerSrn = String(session.srn || session.usn || '').trim().toUpperCase();
  if (!ownerSrn || ownerSrn !== studentAuth.srn) {
    return { authorized: false, status: 403, error: 'Forbidden: Session belongs to another student' };
  }
  return { authorized: true, isAdmin: false, srn: studentAuth.srn, session };
}

async function startServer() {
  loadFallback();
  console.log(`Loaded fallback sessions: ${backupSessions.length}`);

  // Healthcheck for load balancers & orchestrators
  app.get('/api/health', async (req, res) => {
    const client = await connectDb();
    res.json({
      ok: true,
      pid: process.pid,
      db: client ? 'mongodb' : 'fallback',
      uptimeSeconds: Math.round(process.uptime())
    });
  });

  // Admin Endpoints
  app.post('/api/admin/login', rateLimit('admin-login', 5, 5 * 60 * 1000), (req, res) => {
    const { password } = req.body;
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
    if (typeof password !== 'string' || !timingSafeCompareStrings(password, adminPassword)) {
      return res.status(401).json({ error: 'Invalid password' });
    }
    const token = createAdminToken();
    res.setHeader('Set-Cookie', buildCookie('admin_auth', token, 28800, req, 'Strict'));
    res.json({ success: true });
  });

  app.post('/api/admin/logout', (req, res) => {
    res.setHeader('Set-Cookie', buildCookie('admin_auth', '', 0, req, 'Strict'));
    res.json({ success: true });
  });

  app.get('/api/admin/sessions', async (req, res) => {
    if (!getAdminAuth(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    try {
      if (mongoUnavailable) {
        const sliced = backupSessions.slice(skip, skip + limit).map(s => {
          const clean = sanitizeSession(s);
          delete clean.transcript;
          delete clean.selectedQuestions;
          delete clean.vallyMetricsHistory;
          return clean;
        });
        return res.json({ sessions: sliced, page, limit, total: backupSessions.length });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        const col = db.collection('interviewsessions');
        const sessions = await col
          .find({}, {
            projection: {
              transcript: 0,
              selectedQuestions: 0,
              vallyMetricsHistory: 0,
              password: 0,
              passwordHash: 0,
              passwordSalt: 0
            }
          })
          .sort({ updatedAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray();
        return res.json({ sessions, page, limit });
      }

      const sliced = backupSessions.slice(skip, skip + limit).map(sanitizeSession);
      res.json({ sessions: sliced, page, limit });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch sessions' });
    }
  });

  app.get('/api/admin/ai-config', async (req, res) => {
    if (!getAdminAuth(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      if (mongoUnavailable) {
        if (cachedInstructions !== null) {
          return res.json({ instructions: cachedInstructions });
        }
        const configPath = path.join(__dirname, '..', 'db', 'fallback-aiconfig.json');
        const content = await fs.readFile(configPath, 'utf8')
          .then(JSON.parse)
          .catch(() => ({ instructions: '' }));
        cachedInstructions = content.instructions || '';
        return res.json({ instructions: cachedInstructions });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        const config = await db.collection('aiconfigs').findOne();
        cachedInstructions = config?.instructions || '';
        return res.json({ instructions: cachedInstructions });
      }

      if (cachedInstructions !== null) {
        return res.json({ instructions: cachedInstructions });
      }
      const configPath = path.join(__dirname, '..', 'db', 'fallback-aiconfig.json');
      const content = await fs.readFile(configPath, 'utf8')
        .then(JSON.parse)
        .catch(() => ({ instructions: '' }));
      cachedInstructions = content.instructions || '';
      res.json({ instructions: cachedInstructions });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch AI config' });
    }
  });

  app.post('/api/admin/ai-config', async (req, res) => {
    if (!getAdminAuth(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { instructions } = req.body;
    if (!instructions || typeof instructions !== 'string') {
      return res.status(400).json({ error: 'Missing instructions' });
    }

    try {
      if (mongoUnavailable) {
        cachedInstructions = instructions;
        const configPath = path.join(__dirname, '..', 'db', 'fallback-aiconfig.json');
        try {
          await fs.mkdir(path.dirname(configPath), { recursive: true });
          await fs.writeFile(configPath, JSON.stringify({ instructions }, null, 2), 'utf8');
        } catch (writeErr) {
          console.warn('Failed to write fallback config to read-only FS:', writeErr.message);
        }
        return res.json({ success: true });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('aiconfigs').updateOne(
          {},
          { $set: { instructions } },
          { upsert: true }
        );
        cachedInstructions = instructions;
        return res.json({ success: true });
      }

      cachedInstructions = instructions;
      const configPath = path.join(__dirname, '..', 'db', 'fallback-aiconfig.json');
      try {
        await fs.mkdir(path.dirname(configPath), { recursive: true });
        await fs.writeFile(configPath, JSON.stringify({ instructions }, null, 2), 'utf8');
      } catch (writeErr) {
        console.warn('Failed to write fallback config to read-only FS:', writeErr.message);
      }
      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save AI config' });
    }
  });

  app.post('/api/admin/training-feedback', async (req, res) => {
    if (!getAdminAuth(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { sessionId, issueType, correction } = req.body;
    if (!sessionId || !correction) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const note = `[TRAINING FEEDBACK - ${issueType}]: ${correction}`;

    try {
      if (mongoUnavailable) {
        let session = backupSessions.find(s => s.sessionId === sessionId);
        if (!session) {
          session = { sessionId, mode: 'ai', status: 'in_progress', aiStatus: 'active', transcript: [], improvements: [], startTime: new Date() };
          backupSessions.unshift(session);
        }
        if (!Array.isArray(session.improvements)) {
          session.improvements = [];
        }
        session.improvements.push(note);
        session.updatedAt = new Date();
        await saveSessionsFallback();
        return res.json({ success: true });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('interviewsessions').updateOne(
          { sessionId },
          {
            $push: { improvements: note },
            $set: { updatedAt: new Date() }
          }
        );
        return res.json({ success: true });
      }

      let session = backupSessions.find(s => s.sessionId === sessionId);
      if (!session) {
        session = { sessionId, mode: 'ai', status: 'in_progress', aiStatus: 'active', transcript: [], improvements: [], startTime: new Date() };
        backupSessions.unshift(session);
      }
      if (!Array.isArray(session.improvements)) {
        session.improvements = [];
      }
      session.improvements.push(note);
      session.updatedAt = new Date();
      await saveSessionsFallback();
      res.json({ success: true });
    } catch (err) {
      console.error('Error saving training feedback:', err);
      res.status(500).json({ error: 'Failed to save feedback' });
    }
  });

  // candidate login/register (campus NAT-safe limits: high IP ceiling + per-SRN protection)
  app.post('/api/student/register', rateLimit('student-register-ip', Number(process.env.REGISTER_RATE_LIMIT_MAX || 2000), 5 * 60 * 1000), async (req, res) => {
    const { studentName, srn, usn, college, branch, year, password } = req.body;
    if (typeof studentName !== 'string' || (!srn && !usn)) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    const rawSrn = srn || usn;
    if (typeof rawSrn !== 'string') {
      return res.status(400).json({ error: "Invalid SRN format" });
    }
    const finalSrn = rawSrn.trim().toUpperCase();
    if (!studentName.trim() || studentName.trim().length > 100 || !/^[A-Z0-9_\-]{2,40}$/.test(finalSrn)) {
      return res.status(400).json({ error: "Invalid name or SRN format" });
    }

    const sessionId = `${finalSrn}-${Date.now()}`;
    const studentAuth = getStudentAuth(req);
    const isAuthenticatedOwner = Boolean(studentAuth && studentAuth.srn === finalSrn);

    try {
      let existingSession = null;
      if (mongoUnavailable) {
        existingSession = backupSessions.find(s => (s.srn === finalSrn || s.usn === finalSrn) && (s.passwordHash || s.password));
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          existingSession = await db.collection('interviewsessions').findOne(
            {
              $and: [
                { $or: [{ srn: finalSrn }, { usn: finalSrn }] },
                { $or: [{ passwordHash: { $ne: null } }, { password: { $ne: null } }] }
              ]
            },
            { sort: { startTime: -1 } }
          );
        }
      }

      let passwordHash = null;
      let passwordSalt = null;

      if (existingSession) {
        const storedHash = existingSession.passwordHash || existingSession.password;
        const storedSalt = existingSession.passwordSalt || null;
        if (storedHash) {
          if (isAuthenticatedOwner) {
            if (existingSession.passwordHash && existingSession.passwordSalt) {
              passwordHash = existingSession.passwordHash;
              passwordSalt = existingSession.passwordSalt;
            } else {
              const hp = hashPassword(String(existingSession.password));
              passwordHash = hp.hash;
              passwordSalt = hp.salt;
            }
          } else if (typeof password === 'string' && password.trim() && verifyPassword(password.trim(), storedHash, storedSalt)) {
            const hp = hashPassword(password.trim());
            passwordHash = hp.hash;
            passwordSalt = hp.salt;
          } else {
            return res.status(401).json({ error: "This SRN is already registered. Please log in instead." });
          }
        }
      } else {
        if (typeof password !== 'string' || password.trim().length < 4 || password.trim().length > 128) {
          return res.status(400).json({ error: "Password must be between 4 and 128 characters." });
        }
        const hp = hashPassword(password.trim());
        passwordHash = hp.hash;
        passwordSalt = hp.salt;
      }

      const doc = {
        sessionId,
        mode: 'ai',
        adminMessage: null,
        studentAnswer: null,
        studentName: studentName.trim(),
        srn: finalSrn,
        usn: finalSrn, // Keep usn populated for legacy support
        college: typeof college === 'string' ? college.trim().slice(0, 120) : '',
        branch: typeof branch === 'string' ? branch.trim().slice(0, 80) : '',
        year: typeof year === 'string' ? year.slice(0, 30) : '4th Year',
        passwordHash,
        passwordSalt,
        status: 'in_progress',
        aiStatus: 'active',
        startTime: new Date(),
        updatedAt: new Date(),
        transcript: []
      };

      const studentToken = createStudentToken(finalSrn);
      res.setHeader('Set-Cookie', buildCookie('student_auth', studentToken, 86400, req, 'Lax'));

      if (mongoUnavailable) {
        backupSessions = backupSessions.filter(s => s.sessionId !== sessionId);
        backupSessions.unshift(doc);
        await saveSessionsFallback();
        return res.json({ success: true, sessionId, session: sanitizeSession(doc) });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('interviewsessions').replaceOne(
          { sessionId },
          doc,
          { upsert: true }
        );
        return res.json({ success: true, sessionId, session: sanitizeSession(doc) });
      }

      backupSessions = backupSessions.filter(s => s.sessionId !== sessionId);
      backupSessions.unshift(doc);
      await saveSessionsFallback();
      res.json({ success: true, sessionId, session: sanitizeSession(doc) });
    } catch (err) {
      console.error('/api/student/register error:', err);
      res.status(500).json({ error: "Failed to register student" });
    }
  });

  // student login lookup by SRN and Password (keyed per SRN to allow 15,000 students on shared campus NAT)
  app.post(
    '/api/student/login',
    rateLimit('student-login-srn', 15, 5 * 60 * 1000, req => String(req.body?.srn || req.ip || 'unknown').trim().toUpperCase()),
    async (req, res) => {
    const { srn, password } = req.body;
    const finalSrn = typeof srn === 'string' ? srn.trim().toUpperCase() : '';
    if (!finalSrn) return res.status(400).json({ error: "SRN is required for login" });
    if (typeof password !== 'string') return res.status(400).json({ error: "Password is required" });

    try {
      if (mongoUnavailable) {
        const session = backupSessions.find(s => (s.srn === finalSrn || s.usn === finalSrn) && s.studentName);
        if (!session) {
          return res.status(404).json({ error: "No profile found for this SRN. Please register first." });
        }
        const storedHash = session.passwordHash || session.password;
        const storedSalt = session.passwordSalt || null;
        if (storedHash && !verifyPassword(password, storedHash, storedSalt)) {
          return res.status(401).json({ error: "Incorrect password for this SRN." });
        }
        // Upgrade legacy plaintext password if needed
        if (session.password && !session.passwordSalt) {
          const hp = hashPassword(password);
          session.passwordHash = hp.hash;
          session.passwordSalt = hp.salt;
          delete session.password;
          await saveSessionsFallback();
        }
        const studentToken = createStudentToken(finalSrn);
        res.setHeader('Set-Cookie', buildCookie('student_auth', studentToken, 86400, req, 'Lax'));
        return res.json({
          success: true,
          studentName: session.studentName,
          srn: session.srn || session.usn,
          college: session.college,
          branch: session.branch,
          year: session.year
        });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        const session = await db.collection('interviewsessions').findOne(
          { $or: [{ srn: finalSrn }, { usn: finalSrn }] },
          { sort: { startTime: -1 } }
        );
        if (!session || !session.studentName) {
          return res.status(404).json({ error: "No profile found for this SRN. Please register first." });
        }
        const storedHash = session.passwordHash || session.password;
        const storedSalt = session.passwordSalt || null;
        if (storedHash && !verifyPassword(password, storedHash, storedSalt)) {
          return res.status(401).json({ error: "Incorrect password for this SRN." });
        }
        // Upgrade legacy plaintext password if needed
        if (session.password && !session.passwordSalt) {
          const hp = hashPassword(password);
          session.passwordHash = hp.hash;
          session.passwordSalt = hp.salt;
          delete session.password;
          await db.collection('interviewsessions').updateMany(
            { $or: [{ srn: finalSrn }, { usn: finalSrn }] },
            { $set: { passwordHash: hp.hash, passwordSalt: hp.salt }, $unset: { password: "" } }
          );
        }
        const studentToken = createStudentToken(finalSrn);
        res.setHeader('Set-Cookie', buildCookie('student_auth', studentToken, 86400, req, 'Lax'));
        return res.json({
          success: true,
          studentName: session.studentName,
          srn: session.srn || session.usn,
          college: session.college,
          branch: session.branch,
          year: session.year
        });
      }

      const session = backupSessions.find(s => (s.srn === finalSrn || s.usn === finalSrn) && s.studentName);
      if (!session) {
        return res.status(404).json({ error: "No profile found for this SRN. Please register first." });
      }
      const storedHash = session.passwordHash || session.password;
      const storedSalt = session.passwordSalt || null;
      if (storedHash && !verifyPassword(password, storedHash, storedSalt)) {
        return res.status(401).json({ error: "Incorrect password for this SRN." });
      }
      const studentToken = createStudentToken(finalSrn);
      res.setHeader('Set-Cookie', buildCookie('student_auth', studentToken, 86400, req, 'Lax'));
      res.json({
        success: true,
        studentName: session.studentName,
        srn: session.srn || session.usn,
        college: session.college,
        branch: session.branch,
        year: session.year
      });
    } catch (err) {
      console.error('/api/student/login error:', err);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post('/api/student/logout', (req, res) => {
    res.setHeader('Set-Cookie', buildCookie('student_auth', '', 0, req, 'Lax'));
    res.json({ success: true });
  });

  // check if SRN is already registered
  app.get('/api/student/check-srn', rateLimit('student-check-srn', 2000, 5 * 60 * 1000), async (req, res) => {
    const srn = req.query.srn;
    const finalSrn = typeof srn === 'string' ? srn.trim().toUpperCase() : '';
    if (!finalSrn) return res.status(400).json({ error: "Missing srn" });

    try {
      let exists = false;
      if (mongoUnavailable) {
        exists = backupSessions.some(s => (s.srn === finalSrn || s.usn === finalSrn) && (s.passwordHash || s.password));
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          const count = await db.collection('interviewsessions').countDocuments({
            $and: [
              { $or: [{ srn: finalSrn }, { usn: finalSrn }] },
              { $or: [{ passwordHash: { $ne: null } }, { password: { $ne: null } }] }
            ]
          });
          exists = count > 0;
        }
      }
      res.json({ exists: Boolean(exists) });
    } catch (err) {
      console.error('/api/student/check-srn error:', err);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // student sessions (history / dashboard stats)
  app.get('/api/student/sessions', async (req, res) => {
    const srn = typeof req.query.srn === 'string' ? req.query.srn : typeof req.query.usn === 'string' ? req.query.usn : '';
    if (!srn.trim()) return res.status(400).json({ error: 'Missing srn' });
    const cleanSrn = srn.trim().toUpperCase();

    const isAdmin = getAdminAuth(req);
    const studentAuth = getStudentAuth(req);
    if (!isAdmin) {
      if (!studentAuth) return res.status(401).json({ error: 'Authentication required' });
      if (studentAuth.srn !== cleanSrn) return res.status(403).json({ error: 'Forbidden' });
    }

    try {
      if (mongoUnavailable) {
        const filtered = backupSessions.filter(s => ((s.srn && s.srn === cleanSrn) || (s.usn && s.usn === cleanSrn)) && s.status === 'completed');
        filtered.sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));
        return res.json({ sessions: filtered.map(sanitizeSession) });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        const items = await db.collection('interviewsessions')
          .find({
            $or: [
              { srn: cleanSrn },
              { usn: cleanSrn }
            ],
            status: 'completed'
          })
          .sort({ completedAt: -1 })
          .toArray();
        const mapped = items.map(s => sanitizeSession({ ...s, srn: s.srn || s.usn }));
        return res.json({ sessions: mapped });
      }

      const filtered = backupSessions.filter(s => ((s.srn && s.srn === cleanSrn) || (s.usn && s.usn === cleanSrn)) && s.status === 'completed');
      filtered.sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));
      res.json({ sessions: filtered.map(sanitizeSession) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch sessions' });
    }
  });

  // Get student level progress for a specific round
  app.get('/api/student/levels', async (req, res) => {
    try {
      const srn = (typeof req.query.srn === 'string' ? req.query.srn : '').trim().toUpperCase();
      const round = (typeof req.query.round === 'string' ? req.query.round : 'Basic Introduction').trim();

      if (!srn) return res.status(400).json({ error: 'Missing srn parameter' });

      const isAdmin = getAdminAuth(req);
      const studentAuth = getStudentAuth(req);
      if (!isAdmin) {
        if (!studentAuth) return res.status(401).json({ error: 'Authentication required' });
        if (studentAuth.srn !== srn) return res.status(403).json({ error: 'Forbidden' });
      }

      let completedSessions = [];

      if (mongoUnavailable) {
        completedSessions = backupSessions.filter(s =>
          ((s.srn && s.srn.toUpperCase() === srn) || (s.usn && s.usn.toUpperCase() === srn)) &&
          s.status === 'completed'
        );
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          completedSessions = await db.collection('interviewsessions')
            .find({
              $or: [{ srn }, { usn: srn }],
              status: 'completed'
            })
            .toArray();
        }
      }

      const completedLevels = {};
      let highestPassedLevel = 0;

      completedSessions.forEach(s => {
        const sRound = String(s.round || '').trim().toLowerCase();
        const targetRound = round.trim().toLowerCase();
        if (sRound === targetRound || sRound.replace(/\s+/g, '') === targetRound.replace(/\s+/g, '')) {
          const lvl = parseInt(s.level) || 1;
          const scoreVal = (s.score !== undefined && s.score !== null) ? s.score : 0;
          const passed = scoreVal >= 40;

          if (!completedLevels[lvl] || ((s.score || 0) > (completedLevels[lvl].score || 0))) {
            completedLevels[lvl] = {
              score: scoreVal,
              passed,
              completedAt: s.completedAt
            };
          }

          if (passed && lvl > highestPassedLevel) {
            highestPassedLevel = lvl;
          }
        }
      });

      const highestUnlockedLevel = Math.min(25, highestPassedLevel + 1);

      res.json({
        srn,
        round,
        completedLevels,
        highestUnlockedLevel: Math.max(1, highestUnlockedLevel)
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch level progress' });
    }
  });



  // interview start
  app.post('/api/interview/start', async (req, res) => {
    try {
      const { sessionId } = req.body;
      const auth = await authorizeSessionAccess(req, sessionId);
      if (!auth.authorized) {
        return res.status(auth.status).json({ error: auth.error });
      }

      let round = auth.session.round || (typeof req.body.round === 'string' ? req.body.round : "Technical Round");
      let level = auth.session.level || 1;
      if (req.body.level) level = Math.max(1, Math.min(25, parseInt(req.body.level, 10) || 1));

      const questions = await get10QuestionsForRoundAndLevel(round, level);
      
      // Save selected questions and level to the session
      if (mongoUnavailable) {
        const s = backupSessions.find(x => x.sessionId === sessionId);
        if (s) {
          s.selectedQuestions = questions;
          s.level = level;
          await saveSessionsFallback();
        }
      } else {
        const client = await connectDb();
        if (client) {
          const db = client.db(DB_NAME);
          await db.collection('interviewsessions').updateOne({ sessionId }, { $set: { selectedQuestions: questions, level } });
        }
      }
      sessionCache.delete(sessionId);

      res.json({ question: questions[0], round, level, selectedQuestions: questions });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to start interview" });
    }
  });

  // interview answer
  app.post('/api/interview/answer', async (req, res) => {
    try {
      const { sessionId, history, selectedQuestions } = req.body;
      const auth = await authorizeSessionAccess(req, sessionId);
      if (!auth.authorized) {
        return res.status(auth.status).json({ error: auth.error });
      }

      let round = auth.session.round || "Technical Round";
      let level = auth.session.level || 1;
      let questions = Array.isArray(selectedQuestions) && selectedQuestions.length > 0
        ? selectedQuestions
        : auth.session.selectedQuestions;

      if (!questions || questions.length === 0) {
        questions = await get10QuestionsForRoundAndLevel(round, level);
      }

      const safeHistory = Array.isArray(history) ? history : [];
      const aiMessageCount = safeHistory.filter(msg => msg && (msg.role === 'ai' || msg.role === 'admin')).length;

      if (aiMessageCount < questions.length) {
        res.json({ question: questions[aiMessageCount] });
      } else {
        res.json({ question: "Thank you for your time today. That concludes our interview questions. We will get back to you soon!" });
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to get next question" });
    }
  });

  // interview evaluate (async background metrics evaluation & AI transcription correction)
  app.post(
    '/api/interview/evaluate',
    rateLimit('interview-eval-session', 30, 60 * 1000, req => String(req.body?.sessionId || req.ip || 'unknown')),
    async (req, res) => {
    try {
      const { sessionId, answer, question } = req.body;
      if (!sessionId || typeof answer !== 'string' || !answer.trim()) {
        return res.status(400).json({ error: 'Missing sessionId or answer' });
      }
      const auth = await authorizeSessionAccess(req, sessionId);
      if (!auth.authorized) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const evalResult = await evaluateAndCorrectResponse(sessionId, answer.slice(0, 8000), typeof question === 'string' ? question.slice(0, 1000) : "Unknown question");
      res.json({ metrics: evalResult.metrics, correctedText: evalResult.correctedText });
    } catch (err) {
      console.error("Async evaluation handler error:", err);
      res.status(500).json({ error: "Failed to evaluate metrics" });
    }
  });

  // interview sync (GET & POST)
  app.get('/api/interview/sync', async (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    const auth = await authorizeSessionAccess(req, sessionId);
    if (!auth.authorized) {
      return res.status(auth.status).json({ error: auth.error });
    }
    return res.json({ session: sanitizeSession(auth.session) });
  });

  app.post('/api/interview/sync', async (req, res) => {
    const { sessionId, mode, adminMessage, studentAnswer, status, aiStatus, round, level, score, cheatingWarnings } = req.body;
    const auth = await authorizeSessionAccess(req, sessionId);
    if (!auth.authorized) {
      return res.status(auth.status).json({ error: auth.error });
    }

    // Only authenticated admins can set supervisor/scoring fields
    if (!auth.isAdmin && (mode !== undefined || adminMessage !== undefined || aiStatus !== undefined || score !== undefined)) {
      return res.status(403).json({ error: "Forbidden: Admin privileges required for this action" });
    }

    const updates = {};
    if (auth.isAdmin) {
      if (mode === 'ai' || mode === 'admin') updates.mode = mode;
      if (typeof adminMessage === 'string' || adminMessage === null) updates.adminMessage = adminMessage;
      if (aiStatus === 'active' || aiStatus === 'paused' || aiStatus === 'completed') updates.aiStatus = aiStatus;
      if (score !== undefined) {
        const numericScore = Number(score);
        if (isNaN(numericScore) || numericScore < 0 || numericScore > 100) {
          return res.status(400).json({ error: "Score must be between 0 and 100" });
        }
        updates.score = numericScore;
        updates.status = 'completed';
        updates.aiStatus = 'completed';
        updates.completedAt = new Date();
        updates.feedback = "Admin manually evaluated and completed the interview.";
        updates.strengths = ["Completed supervised interview"];
        updates.improvements = ["N/A"];
      }
    }

    if (typeof studentAnswer === 'string' || studentAnswer === null) {
      updates.studentAnswer = typeof studentAnswer === 'string' ? studentAnswer.slice(0, 8000) : null;
    }
    if (cheatingWarnings !== undefined) {
      const warnCount = Number(cheatingWarnings);
      if (!isNaN(warnCount) && warnCount >= 0 && warnCount <= 100) {
        updates.cheatingWarnings = warnCount;
      }
    }
    if (status === 'in_progress' || status === 'completed') {
      updates.status = status;
      if (status === 'completed') {
        updates.aiStatus = 'completed';
      }
    }
    if (typeof round === 'string' && round.trim()) updates.round = round.trim().slice(0, 80);
    if (level !== undefined) {
      updates.level = Math.max(1, Math.min(25, parseInt(level, 10) || 1));
    }
    updates.updatedAt = new Date();

    if (updates.status === 'completed') {
      const wsSession = sessions.get(sessionId);
      if (wsSession) {
        const msg = JSON.stringify({ type: 'completed' });
        for (const ws of wsSession.candidates) {
          if (ws.readyState === 1) {
            try { ws.send(msg); } catch (e) { console.warn("Failed to notify candidate via WS completed:", e.message); }
          }
        }
      }
    }

    try {
      if (mongoUnavailable) {
        const session = backupSessions.find(s => s.sessionId === sessionId);
        Object.assign(session, updates);
        sessionCache.set(sessionId, session);
        await saveSessionsFallback();
        return res.json({ success: true, session: sanitizeSession(session) });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        await db.collection('interviewsessions').updateOne({ sessionId }, { $set: updates });
        const updated = await db.collection('interviewsessions').findOne({ sessionId });
        if (updated) sessionCache.set(sessionId, updated);
        return res.json({ success: true, session: sanitizeSession(updated) });
      }

      const session = backupSessions.find(s => s.sessionId === sessionId);
      Object.assign(session, updates);
      sessionCache.set(sessionId, session);
      await saveSessionsFallback();
      res.json({ success: true, session: sanitizeSession(session) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to update session" });
    }
  });

  // leaderboard (30s TTL cached to prevent aggregation storms at 15,000+ users)
  app.get('/api/leaderboard', async (req, res) => {
    try {
      const cachedLeaderboard = leaderboardCache.get('top25');
      if (cachedLeaderboard) {
        return res.json({ leaderboard: cachedLeaderboard });
      }

      const getAggregatedFallback = () => {
        const completed = backupSessions.filter(s => s.status === 'completed' && s.score !== undefined);
        const map = new Map();
        for (const s of completed) {
          const key = s.srn || s.usn;
          if (!map.has(key)) {
            map.set(key, { ...s, score: 0 });
          }
          const entry = map.get(key);
          entry.score += s.score;
          if (new Date(s.completedAt) > new Date(entry.completedAt)) {
            entry.completedAt = s.completedAt;
          }
        }
        const aggregated = Array.from(map.values());
        aggregated.sort((a, b) => b.score - a.score);
        return aggregated.slice(0, 25).map(s => ({
          studentName: s.studentName,
          srn: s.srn || s.usn,
          usn: s.srn || s.usn,
          college: s.college,
          branch: s.branch,
          score: s.score,
          completedAt: s.completedAt
        }));
      };

      if (mongoUnavailable) {
        const lb = getAggregatedFallback();
        leaderboardCache.set('top25', lb);
        return res.json({ leaderboard: lb });
      }

      const client = await connectDb();
      if (client) {
        const db = client.db(DB_NAME);
        const items = await db.collection('interviewsessions').aggregate([
          { $match: { status: 'completed', score: { $exists: true } } },
          { $group: {
              _id: { $ifNull: [ '$srn', '$usn' ] },
              studentName: { $first: '$studentName' },
              college: { $first: '$college' },
              branch: { $first: '$branch' },
              score: { $sum: '$score' },
              completedAt: { $max: '$completedAt' }
          }},
          { $sort: { score: -1 } },
          { $limit: 25 },
          { $project: {
              _id: 0,
              srn: '$_id',
              usn: '$_id',
              studentName: 1,
              college: 1,
              branch: 1,
              score: 1,
              completedAt: 1
          }}
        ]).toArray();
        leaderboardCache.set('top25', items);
        return res.json({ leaderboard: items });
      }

      const lb = getAggregatedFallback();
      leaderboardCache.set('top25', lb);
      res.json({ leaderboard: lb });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch leaderboard' });
    }
  });

  // interview complete (Gemini Evaluation with Vercel waitUntil support)
  app.post('/api/interview/complete', async (req, res) => {
    try {
      const { sessionId, transcript, vallyMetricsHistory } = req.body;
      if (!sessionId || !Array.isArray(transcript)) {
        return res.status(400).json({ error: 'Missing sessionId or transcript' });
      }
      const auth = await authorizeSessionAccess(req, sessionId);
      if (!auth.authorized) {
        return res.status(auth.status).json({ error: auth.error });
      }

      // Send immediate success response to client so navigation transitions instantly
      res.json({ success: true, message: "Evaluation initiated in the background." });

      // Run evaluation asynchronously in the background (keep alive on Vercel via waitUntil if available)
      const evalPromise = runBackgroundEvaluation(sessionId, transcript, vallyMetricsHistory);
      try {
        const { waitUntil } = require('@vercel/functions');
        if (typeof waitUntil === 'function') {
          waitUntil(evalPromise);
          return;
        }
      } catch {}
      void evalPromise;
    } catch (err) {
      console.error('Error starting complete interview request:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to complete interview' });
      }
    }
  });

  const PORT = process.env.PORT || 3000;
  const server = http.createServer(app);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 30000;
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', (ws, req) => {
    ws.role = null;
    ws.sessionId = null;
    console.log('ws connection established');

    ws.on('message', async (raw) => {
      try {
        const message = JSON.parse(raw.toString());
        if (message.type === 'register' && message.role && message.id) {
          if (message.role === 'admin') {
            if (!getAdminAuth(req)) {
              console.warn('Unauthorized admin WebSocket connection attempt rejected');
              try {
                ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized: Admin authentication required' }));
              } catch (e) {}
              return;
            }
          } else if (message.role === 'candidate') {
            const auth = await authorizeSessionAccess(req, String(message.id));
            if (!auth.authorized) {
              console.warn('Unauthorized candidate WebSocket connection attempt rejected');
              try {
                ws.send(JSON.stringify({ type: 'error', message: auth.error }));
              } catch (e) {}
              return;
            }
          } else {
            return;
          }

          ws.role = message.role;
          ws.sessionId = String(message.id);
          const session = getSession(ws.sessionId);
          console.log(`ws register: role=${message.role} id=${ws.sessionId}`);
          if (message.role === 'admin') {
            session.admins.add(ws);
            if (session.lastDraft) {
              ws.send(JSON.stringify({ type: 'draft', text: session.lastDraft }));
            }
          } else if (message.role === 'candidate') {
            session.candidates.add(ws);
          }
          return;
        }

        if (message.type === 'draft' && ws.role === 'candidate' && ws.sessionId) {
          const text = typeof message.text === 'string' ? message.text.trim() : '';
          if (!text) return;
          console.log(`ws draft: session=${ws.sessionId} length=${text.length}`);
          broadcastDraft(ws.sessionId, text);
        }

        if (message.type === 'cheating_warning' && ws.role === 'candidate' && ws.sessionId) {
          const { count, details } = message;
          console.log(`ws cheating_warning: session=${ws.sessionId} count=${count} details=${details}`);
          const session = getSession(ws.sessionId);
          const msg = JSON.stringify({ type: 'cheating_warning', count, details });
          for (const adminWs of session.admins) {
            if (adminWs.readyState === 1) {
              try { adminWs.send(msg); } catch (e) { console.warn("Failed to notify admin via WS cheating_warning:", e.message); }
            }
          }
        }
      } catch (err) {
        console.warn('ws parse error:', err.message);
      }
    });

    ws.on('close', () => cleanupClient(ws));
    ws.on('error', () => cleanupClient(ws));
  });

  if (require.main === module) {
    server.listen(PORT, () => console.log(`Server listening on http://localhost:${PORT}`));
  }
}

// Export the app for Vercel Serverless Function deployment
module.exports = app;

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
} else {
  startServer().catch(err => {
    console.error('Failed to initialize server routes:', err);
  });
}
