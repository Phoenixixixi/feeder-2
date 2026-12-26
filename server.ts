import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import session from 'express-session';
import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';
import MongoStore from 'connect-mongo';
import { MongoClient } from 'mongodb';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { INITIAL_SCHEDULES } from './src/data/scheduleData.js';
import {
  AUDIO_NORMALIZATION_VERSION,
  analyzeAudioBufferLoudness,
  normalizeExistingAudioFiles,
} from './server/audioNormalizer.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3000', 10);
const MONGODB_URI = process.env.MONGODB_URI || '';
const DB_NAME = process.env.MONGODB_DB_NAME || 'feeder-bdg';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 hari
const SESSION_SECRET = process.env.SESSION_SECRET || 'kcic-feeder-pids-session-secret-2026';

const app = express();

// High limits for handling base64 MP3 audio uploads reliably
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ limit: '60mb', extended: true }));

app.use(
  session({
    name: 'feeder.sid',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    ...(MONGODB_URI
      ? {
          store: MongoStore.create({
            mongoUrl: MONGODB_URI,
            dbName: DB_NAME,
            collectionName: 'sessions',
            ttl: Math.floor(SESSION_MAX_AGE_MS / 1000),
          }),
        }
      : {}),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: false, // LAN / local HTTP server
      maxAge: SESSION_MAX_AGE_MS,
    },
  })
);

app.use(passport.initialize());
app.use(passport.session());

function requireAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.isAuthenticated && req.isAuthenticated() && req.user) {
    return next();
  }
  return res.status(401).json({
    error: 'Unauthorized: akses hanya untuk akun petugas yang sudah login.',
  });
}

// Protect all /api/admin* routes from public access
app.use('/api/admin', requireAdminAuth);
app.get('/api/admin/session', (req, res) => {
  res.json({ ok: true, authenticated: true, account: req.user });
});

// MongoDB Connection
let mongoClient: MongoClient | null = null;
let db: any = null;
let connectingPromise: Promise<any> | null = null;

async function getDb() {
  if (db) return db;
  if (connectingPromise) return connectingPromise;

  connectingPromise = (async () => {
    try {
      mongoClient = new MongoClient(MONGODB_URI, {
        maxPoolSize: 20,
        serverSelectionTimeoutMS: 15000,
        family: 4,
      });
      await mongoClient.connect();
      db = mongoClient.db(DB_NAME);
      console.log(`[MongoDB] Connected successfully to ${DB_NAME}`);
      await autoSeedIfNeeded(db);
      return db;
    } catch (err) {
      db = null;
      mongoClient = null;
      throw err;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

async function autoSeedIfNeeded(database: any) {
  try {
    const schedulesColl = database.collection('schedules');
    const count = await schedulesColl.countDocuments();
    if (count === 0) {
      console.log('[MongoDB] Seeding 31 initial feeder schedules...');
      const docs = INITIAL_SCHEDULES.map((s) => ({
        ...s,
        _id: s.id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));
      await schedulesColl.insertMany(docs);
      console.log('[MongoDB] Seed completed successfully.');
    }

    const settingsColl = database.collection('settings');
    let settingsDoc = await settingsColl.findOne({ _id: 'pids_config' });
    if (!settingsDoc) {
      settingsDoc = {
        _id: 'pids_config',
        gateAnimationEnabled: false,
        masterVolume: 0.8,
        chimeVolumePercent: 20,
        tailDuckingEnabled: true,
        tailDuckingPercent: 10,
        tailDuckingSeconds: 6,
        segmentDuckingRules: [],
        universalPreOpenUrl: '',
        universalPreOpenFileName: null,
        universalPreOpenEnUrl: '',
        universalPreOpenEnFileName: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await settingsColl.insertOne(settingsDoc);
      console.log('[MongoDB] Default settings initialized.');
    }

    await ensureDefaultSoundAccount(database, settingsDoc);

    // Warm local disk + RAM audio cache in background without blocking startup
    void warmServerAudioCache(database).catch((err) => {
      console.warn('[AudioCache] Background pre-warm warning:', err?.message || err);
    });
  } catch (err) {
    console.error('[MongoDB] Error in autoSeedIfNeeded:', err);
  }
}

// ======================== API ROUTES ========================

// Health check
app.get('/api/health', async (req, res) => {
  try {
    const database = await getDb();
    res.json({
      status: 'ok',
      database: DB_NAME,
      time: new Date().toISOString(),
      serverNowMs: Date.now(),
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// Lightweight server clock endpoint for exact WIB synchronization across all PIDS devices
app.get('/api/time', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const nowMs = Date.now();
  res.json({
    serverNowMs: nowMs,
    iso: new Date(nowMs).toISOString(),
  });
});

// ======================== REAL-TIME MULTI-DEVICE BROADCAST HUB ========================
interface BroadcastCommand {
  commandId: string;
  action: 'play' | 'stop';
  issuedAtMs: number;
  expiresAtMs: number;
  scheduleId?: string;
  whooshTrainNo?: string;
  feederTrainNo?: string;
  departureTime?: string;
  announcementType?: string;
  audioUrlId?: string;
  audioUrlEn?: string;
  label?: string;
  includeChime?: boolean;
  triggeredBy?: string;
}

interface BroadcastClient {
  clientId: string;
  role: 'pids' | 'admin';
  accountName: string;
  connectedAt: string;
  res: express.Response;
}

const broadcastClients = new Map<string, BroadcastClient>();
let latestBroadcastCommand: BroadcastCommand | null = null;
const seenBroadcastIds = new Set<string>();

function getBroadcastPresenceSummary() {
  let pidsCount = 0;
  let adminCount = 0;
  const devices: Array<{ clientId: string; role: 'pids' | 'admin'; accountName: string; connectedAt: string }> = [];
  for (const client of broadcastClients.values()) {
    if (client.role === 'pids') pidsCount++;
    else adminCount++;
    devices.push({
      clientId: client.clientId,
      role: client.role,
      accountName: client.accountName,
      connectedAt: client.connectedAt,
    });
  }
  return {
    total: broadcastClients.size,
    pidsCount,
    adminCount,
    devices,
  };
}

function sendSseEvent(res: express.Response, eventName: string, data: unknown): boolean {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function fanoutBroadcastPresence() {
  const summary = getBroadcastPresenceSummary();
  for (const [id, client] of broadcastClients.entries()) {
    const ok = sendSseEvent(client.res, 'presence', summary);
    if (!ok) {
      broadcastClients.delete(id);
    }
  }
}

function fanoutBroadcastCommand(command: BroadcastCommand): number {
  latestBroadcastCommand = command;
  seenBroadcastIds.add(command.commandId);
  if (seenBroadcastIds.size > 100) {
    const first = seenBroadcastIds.values().next().value;
    if (first) seenBroadcastIds.delete(first);
  }

  let delivered = 0;
  const payload = { ...command, serverNowMs: Date.now() };
  for (const [id, client] of broadcastClients.entries()) {
    const ok = sendSseEvent(client.res, 'broadcast', payload);
    if (ok) {
      delivered++;
    } else {
      broadcastClients.delete(id);
    }
  }
  return delivered;
}

// Keep SSE connections alive & keep client clocks accurate every 20s
setInterval(() => {
  if (broadcastClients.size === 0) return;
  const payload = { serverNowMs: Date.now() };
  for (const [id, client] of broadcastClients.entries()) {
    const ok = sendSseEvent(client.res, 'ping', payload);
    if (!ok) {
      broadcastClients.delete(id);
    }
  }
}, 20000);

// Cross-instance MongoDB broadcast check (only runs when clients are connected on this instance)
let broadcastPollInFlight = false;
setInterval(() => {
  if (broadcastClients.size === 0 || broadcastPollInFlight) return;
  broadcastPollInFlight = true;
  void (async () => {
    try {
      const database = await getDb();
      const doc = await database.collection('settings').findOne({ _id: 'pids_broadcast' });
      const cmd = doc?.lastCommand as BroadcastCommand | undefined;
      if (
        cmd &&
        cmd.commandId &&
        !seenBroadcastIds.has(cmd.commandId) &&
        typeof cmd.expiresAtMs === 'number' &&
        cmd.expiresAtMs > Date.now()
      ) {
        fanoutBroadcastCommand(cmd);
      }
    } catch {
      // ignore transient DB check failures
    } finally {
      broadcastPollInFlight = false;
    }
  })();
}, 2500);

app.get('/api/broadcast/stream', (req, res) => {
  const rawClientId = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';
  const clientId = rawClientId || `dev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const role: 'pids' | 'admin' = req.query.role === 'admin' ? 'admin' : 'pids';
  const accountName =
    typeof req.query.accountName === 'string' && req.query.accountName.trim()
      ? req.query.accountName.trim().slice(0, 60)
      : 'Akun Utama (Default)';

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // Replace stale socket if same clientId reconnects
  const prev = broadcastClients.get(clientId);
  if (prev && prev.res !== res) {
    try {
      prev.res.end();
    } catch {
      // ignore
    }
  }

  broadcastClients.set(clientId, {
    clientId,
    role,
    accountName,
    connectedAt: new Date().toISOString(),
    res,
  });

  const nowMs = Date.now();
  const activeCommand =
    latestBroadcastCommand && latestBroadcastCommand.expiresAtMs > nowMs
      ? latestBroadcastCommand
      : null;

  sendSseEvent(res, 'hello', {
    clientId,
    serverNowMs: nowMs,
    summary: getBroadcastPresenceSummary(),
    lastCommand: activeCommand,
  });

  fanoutBroadcastPresence();

  req.on('close', () => {
    const current = broadcastClients.get(clientId);
    if (current && current.res === res) {
      broadcastClients.delete(clientId);
      fanoutBroadcastPresence();
    }
  });
});

app.get('/api/broadcast/state', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const nowMs = Date.now();
  let cmd = latestBroadcastCommand && latestBroadcastCommand.expiresAtMs > nowMs ? latestBroadcastCommand : null;
  if (!cmd) {
    try {
      const database = await getDb();
      const doc = await database.collection('settings').findOne({ _id: 'pids_broadcast' });
      const dbCmd = doc?.lastCommand as BroadcastCommand | undefined;
      if (dbCmd && dbCmd.expiresAtMs > nowMs) {
        cmd = dbCmd;
        latestBroadcastCommand = dbCmd;
      }
    } catch {
      // non-fatal
    }
  }
  res.json({
    serverNowMs: nowMs,
    summary: getBroadcastPresenceSummary(),
    lastCommand: cmd,
  });
});

app.post('/api/broadcast/play', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const nowMs = Date.now();
    const command: BroadcastCommand = {
      commandId: `bcast_${nowMs}_${crypto.randomBytes(4).toString('hex')}`,
      action: 'play',
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 15000,
      scheduleId: typeof body.scheduleId === 'string' ? body.scheduleId.trim() : undefined,
      whooshTrainNo: typeof body.whooshTrainNo === 'string' ? body.whooshTrainNo.trim() : undefined,
      feederTrainNo: typeof body.feederTrainNo === 'string' ? body.feederTrainNo.trim() : undefined,
      departureTime: typeof body.departureTime === 'string' ? body.departureTime.trim() : undefined,
      announcementType: typeof body.announcementType === 'string' ? body.announcementType.trim() : 'auto',
      audioUrlId: typeof body.audioUrlId === 'string' ? sanitizeAudioField(body.audioUrlId.trim()) : undefined,
      audioUrlEn: typeof body.audioUrlEn === 'string' ? sanitizeAudioField(body.audioUrlEn.trim()) : undefined,
      label: typeof body.label === 'string' ? body.label.trim().slice(0, 140) : 'Pengumuman Siaran Langsung',
      includeChime: body.includeChime !== false,
      triggeredBy: typeof body.triggeredBy === 'string' ? body.triggeredBy.trim().slice(0, 80) : 'Dashboard Admin',
    };

    if (!command.audioUrlId && !command.audioUrlEn && !command.scheduleId) {
      return res.status(400).json({ error: 'Target jadwal atau URL audio wajib diisi untuk siaran.' });
    }

    const deliveredClients = fanoutBroadcastCommand(command);

    // Persist asynchronously to MongoDB so any other Cloud Run instance receives it too
    void getDb()
      .then((database) =>
        database.collection('settings').updateOne(
          { _id: 'pids_broadcast' },
          { $set: { lastCommand: command, updatedAt: new Date(nowMs).toISOString() } },
          { upsert: true }
        )
      )
      .catch(() => {});

    res.json({
      ok: true,
      command,
      deliveredClients,
      summary: getBroadcastPresenceSummary(),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal mengirim perintah siaran: ' + err.message });
  }
});

app.post('/api/broadcast/stop', requireAdminAuth, async (req, res) => {
  try {
    const nowMs = Date.now();
    const command: BroadcastCommand = {
      commandId: `bstop_${nowMs}_${crypto.randomBytes(4).toString('hex')}`,
      action: 'stop',
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 10000,
      triggeredBy:
        typeof req.body?.triggeredBy === 'string' ? req.body.triggeredBy.trim().slice(0, 80) : 'Dashboard Admin',
    };

    const deliveredClients = fanoutBroadcastCommand(command);

    void getDb()
      .then((database) =>
        database.collection('settings').updateOne(
          { _id: 'pids_broadcast' },
          { $set: { lastCommand: command, updatedAt: new Date(nowMs).toISOString() } },
          { upsert: true }
        )
      )
      .catch(() => {});

    res.json({
      ok: true,
      command,
      deliveredClients,
      summary: getBroadcastPresenceSummary(),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal menghentikan siaran: ' + err.message });
  }
});

function isLargeBase64OrDataUrl(val: unknown): boolean {
  return typeof val === 'string' && (val.startsWith('data:') || val.length > 4096);
}

function buildAudioStreamUrl(key: string, updatedAt?: string): string {
  const version = updatedAt ? `?v=${encodeURIComponent(updatedAt)}` : '';
  return `/api/audio/stream/${encodeURIComponent(key)}${version}`;
}

function sanitizeAudioField(val: unknown): string {
  if (typeof val !== 'string') return '';
  if (isLargeBase64OrDataUrl(val)) return '';
  return val;
}

function sanitizeScheduleWritePayload(updates: Record<string, any>): Record<string, any> {
  const cleanUpdates = { ...updates };
  delete cleanUpdates._id;

  const urlFields = [
    'audioUrl',
    'audioPreOpenUrl',
    'audioGateOpenUrl',
    'audioClosingUrl',
    'audioEnUrl',
    'audioPreOpenEnUrl',
    'audioGateOpenEnUrl',
    'audioClosingEnUrl',
  ];

  for (const field of urlFields) {
    if (field in cleanUpdates) {
      cleanUpdates[field] = sanitizeAudioField(cleanUpdates[field]);
    }
  }

  if (Array.isArray(cleanUpdates.customAudioAlerts)) {
    cleanUpdates.customAudioAlerts = cleanUpdates.customAudioAlerts.map((ca: any) => ({
      ...ca,
      audioUrl: sanitizeAudioField(ca?.audioUrl),
      audioEnUrl: sanitizeAudioField(ca?.audioEnUrl),
    }));
  }

  return cleanUpdates;
}

async function resolveAudioMetaMap(database: any): Promise<Map<string, { key: string; fileName?: string; updatedAt?: string; aliasFor?: string | null }>> {
  const audioColl = database.collection('audio_files');
  const records = await audioColl
    .find({}, { projection: { _id: 1, key: 1, fileName: 1, aliasFor: 1, updatedAt: 1 } })
    .toArray();

  const rawMap = new Map<string, any>();
  for (const rec of records) {
    const k = rec.key || rec._id;
    if (k) rawMap.set(k, rec);
  }

  const resolvedMap = new Map<string, { key: string; fileName?: string; updatedAt?: string; aliasFor?: string | null }>();
  for (const [k, rec] of rawMap.entries()) {
    const target = rec.aliasFor && rawMap.has(rec.aliasFor) ? rawMap.get(rec.aliasFor) : rec;
    resolvedMap.set(k, {
      key: target.key || target._id || k,
      fileName: rec.fileName || target.fileName,
      updatedAt: target.updatedAt || rec.updatedAt,
      aliasFor: rec.aliasFor || null,
    });
  }
  return resolvedMap;
}

// Short-TTL in-memory cache for /api/schedules so 5+ polling TVs never saturate MongoDB Atlas WAN
let cachedSchedulesResponse: { data: any[]; fetchedAt: number } | null = null;
const SCHEDULES_RESPONSE_CACHE_TTL_MS = 4000;

function invalidateSchedulesResponseCache() {
  cachedSchedulesResponse = null;
}

// GET all schedules (lightweight metadata + /api/audio/stream/... links, zero base64 payload)
app.get('/api/schedules', async (req, res) => {
  try {
    if (
      cachedSchedulesResponse &&
      Date.now() - cachedSchedulesResponse.fetchedAt < SCHEDULES_RESPONSE_CACHE_TTL_MS &&
      req.query.fresh !== '1'
    ) {
      return res.json(cachedSchedulesResponse.data);
    }

    const database = await getDb();
    const schedulesColl = database.collection('schedules');
    const [items, audioMetaMap] = await Promise.all([
      schedulesColl
        .find(
          {},
          {
            projection: {
              audioPreOpenUrl: 0,
              audioGateOpenUrl: 0,
              audioClosingUrl: 0,
              audioUrl: 0,
              audioPreOpenEnUrl: 0,
              audioGateOpenEnUrl: 0,
              audioClosingEnUrl: 0,
              audioEnUrl: 0,
              'customAudioAlerts.audioUrl': 0,
              'customAudioAlerts.audioEnUrl': 0,
            },
          }
        )
        .toArray(),
      resolveAudioMetaMap(database),
    ]);

    // Sort cleanly in Node.js JavaScript
    items.sort((a: any, b: any) => (a.tripIndex ?? 0) - (b.tripIndex ?? 0));

    const resolveStreamUrl = (candidateKeys: string[]): { url: string; fileName?: string } => {
      for (const k of candidateKeys) {
        const meta = audioMetaMap.get(k);
        if (meta) {
          return {
            url: buildAudioStreamUrl(meta.key, meta.updatedAt),
            fileName: meta.fileName,
          };
        }
      }
      return { url: '' };
    };

    const sanitized = items.map((item: any) => {
      const { _id, ...rest } = item;
      const cleanDoc: any = { ...rest, id: _id };
      const cleanNo = String(cleanDoc.whooshTrainNo || '').replace(/[^a-zA-Z0-9]/g, '_');

      const preOpenId = resolveStreamUrl([`${cleanDoc.id}_pre_open`, `${cleanNo}_pre_open`]);
      const gateOpenId = resolveStreamUrl([`${cleanDoc.id}_gate_open`, `${cleanNo}_gate_open`]);
      const closingId = resolveStreamUrl([`${cleanDoc.id}_closing`, `${cleanNo}_closing`, `${cleanDoc.id}_default`, `${cleanNo}_default`]);

      const preOpenEn = resolveStreamUrl([`${cleanDoc.id}_pre_open_en`, `${cleanNo}_pre_open_en`]);
      const gateOpenEn = resolveStreamUrl([`${cleanDoc.id}_gate_open_en`, `${cleanNo}_gate_open_en`]);
      const closingEn = resolveStreamUrl([`${cleanDoc.id}_closing_en`, `${cleanNo}_closing_en`, `${cleanDoc.id}_default_en`, `${cleanNo}_default_en`]);

      cleanDoc.audioPreOpenUrl = preOpenId.url;
      cleanDoc.audioPreOpenFileName = cleanDoc.audioPreOpenFileName || preOpenId.fileName || undefined;
      cleanDoc.audioGateOpenUrl = gateOpenId.url;
      cleanDoc.audioGateOpenFileName = cleanDoc.audioGateOpenFileName || gateOpenId.fileName || undefined;
      cleanDoc.audioClosingUrl = closingId.url;
      cleanDoc.audioClosingFileName = cleanDoc.audioClosingFileName || closingId.fileName || undefined;
      cleanDoc.audioUrl = closingId.url;

      cleanDoc.audioPreOpenEnUrl = preOpenEn.url;
      cleanDoc.audioPreOpenEnFileName = cleanDoc.audioPreOpenEnFileName || preOpenEn.fileName || undefined;
      cleanDoc.audioGateOpenEnUrl = gateOpenEn.url;
      cleanDoc.audioGateOpenEnFileName = cleanDoc.audioGateOpenEnFileName || gateOpenEn.fileName || undefined;
      cleanDoc.audioClosingEnUrl = closingEn.url;
      cleanDoc.audioClosingEnFileName = cleanDoc.audioClosingEnFileName || closingEn.fileName || undefined;
      cleanDoc.audioEnUrl = closingEn.url;

      if (Array.isArray(cleanDoc.customAudioAlerts)) {
        cleanDoc.customAudioAlerts = cleanDoc.customAudioAlerts.map((ca: any) => {
          const customId = resolveStreamUrl([
            `${cleanDoc.id}_custom_${ca.id}`,
            `${cleanNo}_custom_${ca.id}`,
            `global_custom_${ca.id}`,
          ]);
          const customEn = resolveStreamUrl([
            `${cleanDoc.id}_custom_${ca.id}_en`,
            `${cleanNo}_custom_${ca.id}_en`,
            `global_custom_${ca.id}_en`,
          ]);
          return {
            ...ca,
            audioUrl: customId.url,
            audioEnUrl: customEn.url,
          };
        });
      }

      return cleanDoc;
    });

    cachedSchedulesResponse = { data: sanitized, fetchedAt: Date.now() };
    res.json(sanitized);
  } catch (err: any) {
    console.error('Error fetching schedules:', err);
    res.status(500).json({ error: 'Failed to fetch schedules: ' + err.message });
  }
});

// UPDATE single schedule
app.put('/api/schedules/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body || {};
    const database = await getDb();
    const schedulesColl = database.collection('schedules');

    const cleanUpdates = sanitizeScheduleWritePayload(updates);
    cleanUpdates.id = id;
    cleanUpdates.updatedAt = new Date().toISOString();

    await schedulesColl.updateOne(
      { _id: id },
      { $set: cleanUpdates },
      { upsert: true }
    );
    invalidateSchedulesResponseCache();

    const updated = await schedulesColl.findOne(
      { _id: id },
      {
        projection: {
          audioPreOpenUrl: 0,
          audioGateOpenUrl: 0,
          audioClosingUrl: 0,
          audioUrl: 0,
          audioPreOpenEnUrl: 0,
          audioGateOpenEnUrl: 0,
          audioClosingEnUrl: 0,
          audioEnUrl: 0,
          'customAudioAlerts.audioUrl': 0,
          'customAudioAlerts.audioEnUrl': 0,
        },
      }
    );
    if (updated) {
      const { _id, ...rest } = updated;
      res.json({ id: _id, ...rest });
    } else {
      res.json({ id, ...cleanUpdates });
    }
  } catch (err: any) {
    console.error('Error updating schedule:', err);
    res.status(500).json({ error: 'Failed to update schedule: ' + err.message });
  }
});

// DELETE schedule
app.delete('/api/schedules/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const database = await getDb();
    const schedulesColl = database.collection('schedules');
    const audioColl = database.collection('audio_files');

    await schedulesColl.deleteOne({ _id: id });
    await audioColl.deleteMany({ scheduleId: id });
    invalidateSchedulesResponseCache();

    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete schedule: ' + err.message });
  }
});

// CLEAR ALL AUDIOS from all schedules
app.post('/api/schedules/clear-audios', requireAdminAuth, async (req, res) => {
  try {
    const database = await getDb();
    const schedulesColl = database.collection('schedules');
    const audioColl = database.collection('audio_files');
    const settingsColl = database.collection('settings');

    await schedulesColl.updateMany(
      {},
      {
        $set: {
          audioUrl: '',
          audioFileName: null,
          audioPreOpenUrl: '',
          audioPreOpenFileName: null,
          audioGateOpenUrl: '',
          audioGateOpenFileName: null,
          audioClosingUrl: '',
          audioClosingFileName: null,
          audioEnUrl: '',
          audioEnFileName: null,
          audioPreOpenEnUrl: '',
          audioPreOpenEnFileName: null,
          audioGateOpenEnUrl: '',
          audioGateOpenEnFileName: null,
          audioClosingEnUrl: '',
          audioClosingEnFileName: null,
          customAudioAlerts: [],
          updatedAt: new Date().toISOString(),
        },
      }
    );

    await settingsColl.updateOne(
      { _id: 'pids_config' },
      {
        $set: {
          universalPreOpenUrl: '',
          universalPreOpenFileName: null,
          universalPreOpenEnUrl: '',
          universalPreOpenEnFileName: null,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    await audioColl.deleteMany({
      slot: { $ne: 'bgm' },
      _id: { $not: /^bgm_/ },
    });
    await clearServerAudioCache();
    invalidateSchedulesResponseCache();
    res.json({ success: true, message: 'All schedule audios cleared (BGM playlist preserved)' });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to clear audios: ' + err.message });
  }
});

// RESET schedules to default
app.post('/api/schedules/reset', requireAdminAuth, async (req, res) => {
  try {
    const database = await getDb();
    const schedulesColl = database.collection('schedules');
    await schedulesColl.deleteMany({});

    const docs = INITIAL_SCHEDULES.map((s) => ({
      ...s,
      _id: s.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    await schedulesColl.insertMany(docs);
    invalidateSchedulesResponseCache();

    res.json({ message: 'Schedules reset to defaults', count: docs.length });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to reset schedules: ' + err.message });
  }
});

const DEFAULT_SOUND_ACCOUNT_ID = 'default';
const DEFAULT_SOUND_ACCOUNT_PIN = '121234';

function sanitizeSegmentDuckingRules(raw: any) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 300)
    .filter(
      (r) =>
        r &&
        (r.category === 'pre_open' || r.category === 'gate_open' || r.category === 'closing') &&
        Number.isFinite(Number(r.startSec)) &&
        Number.isFinite(Number(r.endSec)) &&
        Number(r.endSec) > Number(r.startSec)
    )
    .map((r) => {
      const rawKeys: string[] = Array.isArray(r.audioKeys)
        ? Array.from(
            new Set(
              r.audioKeys
                .filter((k: unknown) => typeof k === 'string' && k.trim() !== '')
                .map((k: string) => k.trim().slice(0, 180))
            )
          ).slice(0, 100)
        : [];
      const singleKey =
        rawKeys.length === 1
          ? rawKeys[0]
          : rawKeys.length === 0 && typeof r.audioKey === 'string' && r.audioKey.trim()
          ? r.audioKey.trim().slice(0, 180)
          : undefined;
      const multiKeys = rawKeys.length > 1 ? rawKeys : undefined;

      return {
        id: String(
          r.id ||
            `${r.category}_${singleKey || (multiKeys ? `multi${multiKeys.length}` : 'all')}_${r.startSec}_${r.endSec}`
        ).slice(0, 120),
        category: r.category as 'pre_open' | 'gate_open' | 'closing',
        ...(singleKey ? { audioKey: singleKey } : {}),
        ...(multiKeys ? { audioKeys: multiKeys } : {}),
        ...(singleKey && typeof r.fileName === 'string' && r.fileName.trim()
          ? { fileName: r.fileName.trim().slice(0, 200) }
          : {}),
        ...(typeof r.label === 'string' && r.label.trim()
          ? { label: r.label.trim().slice(0, 120) }
          : {}),
        startSec: Math.max(0, Number(Number(r.startSec).toFixed(2))),
        endSec: Math.max(0.1, Number(Number(r.endSec).toFixed(2))),
        volumePercent: Math.max(5, Math.min(100, Math.round(Number(r.volumePercent) || 50))),
        enabled: r.enabled !== false,
      };
    });
}

function isValidHHMM(val: unknown): val is string {
  return typeof val === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(val.trim());
}

function sanitizeBgmTimeRanges(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const cleaned: Array<{
    id: string;
    startTime: string;
    endTime: string;
    label?: string;
    enabled: boolean;
  }> = [];
  for (let i = 0; i < raw.length && cleaned.length < 24; i++) {
    const r = raw[i];
    if (!r || typeof r !== 'object') continue;
    const startTime = typeof r.startTime === 'string' ? r.startTime.trim() : '';
    const endTime = typeof r.endTime === 'string' ? r.endTime.trim() : '';
    if (!isValidHHMM(startTime) || !isValidHHMM(endTime)) continue;
    if (startTime === endTime) continue;
    const id =
      typeof r.id === 'string' && r.id.trim()
        ? r.id.trim().slice(0, 80)
        : `bgm_range_${i + 1}_${startTime.replace(':', '')}_${endTime.replace(':', '')}`;
    const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 80) : undefined;
    cleaned.push({
      id,
      startTime,
      endTime,
      ...(label ? { label } : {}),
      enabled: r.enabled !== false,
    });
  }
  return cleaned;
}

function sanitizeBgmTracks(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const seenKeys = new Set<string>();
  const cleaned: Array<{
    id: string;
    audioKey: string;
    fileName: string;
    durationSec?: number;
    order: number;
    enabled: boolean;
    updatedAt?: string;
  }> = [];
  for (let i = 0; i < raw.length && cleaned.length < 100; i++) {
    const t = raw[i];
    if (!t || typeof t !== 'object') continue;
    const audioKey = typeof t.audioKey === 'string' ? t.audioKey.trim().slice(0, 120) : '';
    if (!audioKey || seenKeys.has(audioKey)) continue;
    seenKeys.add(audioKey);
    const id =
      typeof t.id === 'string' && t.id.trim() ? t.id.trim().slice(0, 120) : audioKey;
    const fileName =
      typeof t.fileName === 'string' && t.fileName.trim()
        ? t.fileName.trim().slice(0, 180)
        : `${audioKey}.mp3`;
    const dur = Number(t.durationSec);
    const updatedAt = typeof t.updatedAt === 'string' && t.updatedAt.trim() ? t.updatedAt.trim() : undefined;
    cleaned.push({
      id,
      audioKey,
      fileName,
      ...(Number.isFinite(dur) && dur > 0 ? { durationSec: Number(dur.toFixed(1)) } : {}),
      order: cleaned.length,
      enabled: t.enabled !== false,
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return cleaned;
}

function resolveGlobalBgmSettings(src: any) {
  const scheduleMode = src?.bgmScheduleMode === 'time_ranges' ? 'time_ranges' : 'all_day';
  const fadeOutMs = Number(src?.bgmFadeOutMs);
  const fadeInMs = Number(src?.bgmFadeInMs);
  const resumeDelayMs = Number(src?.bgmResumeDelayMs);
  return {
    bgmEnabled: src?.bgmEnabled === true,
    bgmScheduleMode: scheduleMode as 'all_day' | 'time_ranges',
    bgmTimeRanges: sanitizeBgmTimeRanges(src?.bgmTimeRanges),
    bgmTracks: sanitizeBgmTracks(src?.bgmTracks),
    bgmFadeOutMs: Number.isFinite(fadeOutMs)
      ? Math.max(200, Math.min(5000, Math.round(fadeOutMs)))
      : 1200,
    bgmFadeInMs: Number.isFinite(fadeInMs)
      ? Math.max(200, Math.min(6000, Math.round(fadeInMs)))
      : 1500,
    bgmResumeDelayMs: Number.isFinite(resumeDelayMs)
      ? Math.max(0, Math.min(5000, Math.round(resumeDelayMs)))
      : 500,
    bgmShuffle: src?.bgmShuffle === true,
  };
}

function resolveAudioSettings(src: any) {
  return {
    masterVolume:
      typeof src?.masterVolume === 'number' && Number.isFinite(src.masterVolume)
        ? Math.max(0.1, Math.min(1, Number(src.masterVolume.toFixed(2))))
        : 0.8,
    bgmVolume:
      typeof src?.bgmVolume === 'number' && Number.isFinite(src.bgmVolume)
        ? Math.max(0.05, Math.min(1, Number(src.bgmVolume.toFixed(2))))
        : 0.25,
    chimeVolumePercent:
      typeof src?.chimeVolumePercent === 'number' && Number.isFinite(src.chimeVolumePercent)
        ? Math.max(5, Math.min(100, Math.round(src.chimeVolumePercent)))
        : 20,
    tailDuckingEnabled:
      typeof src?.tailDuckingEnabled === 'boolean' ? src.tailDuckingEnabled : true,
    tailDuckingPercent:
      typeof src?.tailDuckingPercent === 'number' && Number.isFinite(src.tailDuckingPercent)
        ? Math.max(5, Math.min(100, Math.round(src.tailDuckingPercent)))
        : 10,
    tailDuckingSeconds:
      typeof src?.tailDuckingSeconds === 'number' && Number.isFinite(src.tailDuckingSeconds)
        ? Math.max(1.0, Math.min(15.0, Number(src.tailDuckingSeconds.toFixed(2))))
        : 6,
    segmentDuckingRules: sanitizeSegmentDuckingRules(src?.segmentDuckingRules),
  };
}

function sanitizeSoundPin(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length < 4 || digits.length > 6) return null;
  return digits;
}

function buildSoundAccountSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${slug || 'akun'}-${suffix}`;
}

function toPublicSoundAccount(doc: any) {
  return {
    id: String(doc._id || doc.id),
    name: String(doc.name || 'Akun Utama (Default)'),
    hardwareLabel: String(doc.hardwareLabel || ''),
    isDefault: doc._id === DEFAULT_SOUND_ACCOUNT_ID || doc.isDefault === true,
    pinLength: typeof doc.pin === 'string' ? doc.pin.length : 6,
    soundConfig: resolveAudioSettings(doc.soundConfig),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

async function ensureDefaultSoundAccount(database: any, existingSettingsDoc?: any) {
  const accountsColl = database.collection('sound_accounts');
  const existingDefault = await accountsColl.findOne({ _id: DEFAULT_SOUND_ACCOUNT_ID });
  if (existingDefault) {
    return existingDefault;
  }

  const settingsDoc =
    existingSettingsDoc || (await database.collection('settings').findOne({ _id: 'pids_config' }));
  const now = new Date().toISOString();
  const doc = {
    _id: DEFAULT_SOUND_ACCOUNT_ID,
    name: 'Akun Utama (Default)',
    hardwareLabel: 'Perangkat Utama / Default TOA',
    pin: DEFAULT_SOUND_ACCOUNT_PIN,
    isDefault: true,
    soundConfig: resolveAudioSettings(settingsDoc),
    createdAt: now,
    updatedAt: now,
  };
  try {
    await accountsColl.insertOne(doc);
    console.log('[MongoDB] Default sound configuration account initialized from pids_config.');
    return doc;
  } catch {
    return (await accountsColl.findOne({ _id: DEFAULT_SOUND_ACCOUNT_ID })) || doc;
  }
}

// ======================== SOUND CONFIG ACCOUNTS ROUTES ========================

// LIST all sound configuration accounts (PIN is never exposed)
app.get('/api/sound-accounts', async (_req, res) => {
  try {
    const database = await getDb();
    await ensureDefaultSoundAccount(database);
    const docs = await database
      .collection('sound_accounts')
      .find({})
      .sort({ isDefault: -1, createdAt: 1 })
      .toArray();
    res.json(docs.map(toPublicSoundAccount));
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal memuat daftar akun konfigurasi sound: ' + err.message });
  }
});

// Passport LocalStrategy for sound_accounts PIN authentication
passport.use(
  new LocalStrategy(
    {
      usernameField: 'accountId',
      passwordField: 'pin',
      passReqToCallback: true,
    },
    async (_req, accountId, pin, done) => {
      try {
        const cleanPin = sanitizeSoundPin(pin);
        if (!cleanPin) {
          return done(null, false, { message: 'PIN harus berupa 4 hingga 6 digit angka.' });
        }

        const database = await getDb();
        await ensureDefaultSoundAccount(database);
        const accountsColl = database.collection('sound_accounts');

        const requestedAccountId =
          typeof accountId === 'string' && accountId.trim() && accountId.trim() !== 'auto'
            ? accountId.trim()
            : null;

        if (requestedAccountId) {
          const target = await accountsColl.findOne({ _id: requestedAccountId });
          if (!target) {
            return done(null, false, { message: 'Akun konfigurasi sound tidak ditemukan.' });
          }
          if (String(target.pin) !== cleanPin) {
            return done(null, false, { message: `PIN salah untuk akun "${target.name}".` });
          }
          return done(null, toPublicSoundAccount(target));
        }

        const matched = await accountsColl.findOne({ pin: cleanPin });
        if (!matched) {
          return done(null, false, {
            message: 'PIN salah atau tidak cocok dengan akun konfigurasi mana pun.',
          });
        }
        return done(null, toPublicSoundAccount(matched));
      } catch (err: any) {
        return done(err);
      }
    }
  )
);

passport.serializeUser((user: any, done) => {
  done(null, user.id);
});

passport.deserializeUser(async (id: string, done) => {
  try {
    const database = await getDb();
    const doc = await database.collection('sound_accounts').findOne({ _id: id });
    if (!doc) return done(null, false);
    return done(null, toPublicSoundAccount(doc));
  } catch (err) {
    return done(err);
  }
});

function handlePassportPinLogin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.body) req.body = {};
  if (!req.body.accountId || typeof req.body.accountId !== 'string' || !req.body.accountId.trim()) {
    req.body.accountId = 'auto';
  }
  passport.authenticate('local', (err: any, user: any, info: any) => {
    if (err) {
      return res.status(500).json({ error: 'Gagal memverifikasi PIN: ' + err.message });
    }
    if (!user) {
      return res.status(401).json({
        error: info?.message || 'PIN salah atau akun tidak ditemukan.',
      });
    }
    req.logIn(user, (loginErr) => {
      if (loginErr) {
        return res.status(500).json({ error: 'Gagal membuat session login: ' + loginErr.message });
      }
      return res.json({ ok: true, authenticated: true, account: user });
    });
  })(req, res, next);
}

// Check current 30-day Passport session
app.get('/api/auth/session', (req, res) => {
  if (req.isAuthenticated && req.isAuthenticated() && req.user) {
    return res.json({ authenticated: true, account: req.user });
  }
  return res.json({ authenticated: false, account: null });
});

// LOGIN via Passport LocalStrategy (creates 30-day session)
app.post('/api/auth/login', handlePassportPinLogin);

// LOGOUT (destroys Passport session & clears cookie)
app.post('/api/auth/logout', (req, res) => {
  req.logout((err) => {
    if (err) {
      return res.status(500).json({ error: 'Gagal logout: ' + err.message });
    }
    req.session.destroy(() => {
      res.clearCookie('feeder.sid');
      res.json({ ok: true });
    });
  });
});

// LOGIN via PIN (backwards-compatible endpoint backed by Passport session)
app.post('/api/sound-accounts/login', handlePassportPinLogin);

// CREATE new sound configuration account
app.post('/api/sound-accounts', requireAdminAuth, async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const hardwareLabel =
      typeof req.body?.hardwareLabel === 'string'
        ? req.body.hardwareLabel.trim().slice(0, 120)
        : '';
    const cleanPin = sanitizeSoundPin(req.body?.pin);
    const copyFromAccountId =
      typeof req.body?.copyFromAccountId === 'string' && req.body.copyFromAccountId.trim()
        ? req.body.copyFromAccountId.trim()
        : null;

    if (!name) {
      return res.status(400).json({ error: 'Nama akun wajib diisi.' });
    }
    if (!cleanPin) {
      return res.status(400).json({ error: 'PIN login harus 4 hingga 6 digit angka.' });
    }

    const database = await getDb();
    const defaultAcc = await ensureDefaultSoundAccount(database);
    const accountsColl = database.collection('sound_accounts');

    const duplicatePin = await accountsColl.findOne({ pin: cleanPin });
    if (duplicatePin) {
      return res.status(409).json({
        error: `PIN sudah dipakai oleh akun "${duplicatePin.name}". Gunakan PIN yang berbeda.`,
      });
    }

    let sourceConfig = resolveAudioSettings(defaultAcc.soundConfig);
    if (copyFromAccountId) {
      const sourceAcc = await accountsColl.findOne({ _id: copyFromAccountId });
      if (sourceAcc) {
        sourceConfig = resolveAudioSettings(sourceAcc.soundConfig);
      }
    } else if (req.body?.soundConfig && typeof req.body.soundConfig === 'object') {
      sourceConfig = resolveAudioSettings(req.body.soundConfig);
    }

    const now = new Date().toISOString();
    const doc = {
      _id: buildSoundAccountSlug(name),
      name,
      hardwareLabel,
      pin: cleanPin,
      isDefault: false,
      soundConfig: sourceConfig,
      createdAt: now,
      updatedAt: now,
    };

    await accountsColl.insertOne(doc);
    res.status(201).json(toPublicSoundAccount(doc));
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal membuat akun konfigurasi sound: ' + err.message });
  }
});

// UPDATE sound configuration account metadata / PIN
app.put('/api/sound-accounts/:id', requireAdminAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'ID akun tidak valid.' });
    }

    const database = await getDb();
    await ensureDefaultSoundAccount(database);
    const accountsColl = database.collection('sound_accounts');

    const existing = await accountsColl.findOne({ _id: id });
    if (!existing) {
      return res.status(404).json({ error: 'Akun konfigurasi sound tidak ditemukan.' });
    }

    const updates: Record<string, any> = { updatedAt: new Date().toISOString() };

    if (typeof req.body?.name === 'string') {
      const cleanName = req.body.name.trim().slice(0, 80);
      if (!cleanName) {
        return res.status(400).json({ error: 'Nama akun tidak boleh kosong.' });
      }
      updates.name = cleanName;
    }

    if (typeof req.body?.hardwareLabel === 'string') {
      updates.hardwareLabel = req.body.hardwareLabel.trim().slice(0, 120);
    }

    if (req.body?.pin !== undefined && String(req.body.pin).trim() !== '') {
      const cleanPin = sanitizeSoundPin(req.body.pin);
      if (!cleanPin) {
        return res.status(400).json({ error: 'PIN baru harus 4 hingga 6 digit angka.' });
      }
      const duplicatePin = await accountsColl.findOne({ pin: cleanPin, _id: { $ne: id } });
      if (duplicatePin) {
        return res.status(409).json({
          error: `PIN sudah dipakai oleh akun "${duplicatePin.name}". Gunakan PIN lain.`,
        });
      }
      updates.pin = cleanPin;
    }

    if (req.body?.soundConfig && typeof req.body.soundConfig === 'object') {
      const mergedSound = resolveAudioSettings({
        ...(existing.soundConfig || {}),
        ...req.body.soundConfig,
      });
      updates.soundConfig = mergedSound;
      if (id === DEFAULT_SOUND_ACCOUNT_ID) {
        await database.collection('settings').updateOne(
          { _id: 'pids_config' },
          { $set: { ...mergedSound, updatedAt: updates.updatedAt } },
          { upsert: true }
        );
      }
    }

    await accountsColl.updateOne({ _id: id }, { $set: updates });
    const updated = await accountsColl.findOne({ _id: id });
    res.json(toPublicSoundAccount(updated));
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal memperbarui akun konfigurasi sound: ' + err.message });
  }
});

// DELETE non-default sound configuration account
app.delete('/api/sound-accounts/:id', requireAdminAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id || id === DEFAULT_SOUND_ACCOUNT_ID) {
      return res.status(400).json({ error: 'Akun Utama (Default) tidak dapat dihapus.' });
    }

    const database = await getDb();
    const accountsColl = database.collection('sound_accounts');
    const result = await accountsColl.deleteOne({ _id: id });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Akun konfigurasi sound tidak ditemukan.' });
    }

    res.json({ deleted: true, id });
  } catch (err: any) {
    res.status(500).json({ error: 'Gagal menghapus akun konfigurasi sound: ' + err.message });
  }
});

// GET settings (merges global PIDS config with requested sound account's audio config)
app.get('/api/settings', async (req, res) => {
  try {
    const database = await getDb();
    const settingsColl = database.collection('settings');
    const audioColl = database.collection('audio_files');
    const accountsColl = database.collection('sound_accounts');
    const requestedAccountId =
      typeof req.query?.accountId === 'string' && req.query.accountId.trim()
        ? req.query.accountId.trim()
        : DEFAULT_SOUND_ACCOUNT_ID;

    const [settings, universalDocs, bgmAudioDocs] = await Promise.all([
      settingsColl.findOne({ _id: 'pids_config' }),
      audioColl
        .find(
          { _id: { $in: ['universal_pre_open', 'universal_pre_open_en'] } },
          { projection: { _id: 1, key: 1, fileName: 1, updatedAt: 1 } }
        )
        .toArray(),
      audioColl
        .find(
          { $or: [{ slot: 'bgm' }, { _id: /^bgm_/ }] },
          { projection: { _id: 1, key: 1, fileName: 1, durationSec: 1, updatedAt: 1 } }
        )
        .toArray(),
    ]);

    const defaultAccount = await ensureDefaultSoundAccount(database, settings);
    let activeAccount = defaultAccount;
    if (requestedAccountId !== DEFAULT_SOUND_ACCOUNT_ID) {
      const found = await accountsColl.findOne({ _id: requestedAccountId });
      if (found) {
        activeAccount = found;
      }
    }

    const universalIdDoc = universalDocs.find((d: any) => d._id === 'universal_pre_open');
    const universalEnDoc = universalDocs.find((d: any) => d._id === 'universal_pre_open_en');

    // Auto-clean legacy huge base64 strings from settings doc if found
    if (settings && (isLargeBase64OrDataUrl(settings.universalPreOpenUrl) || isLargeBase64OrDataUrl(settings.universalPreOpenEnUrl))) {
      await settingsColl
        .updateOne(
          { _id: 'pids_config' },
          {
            $set: {
              ...(isLargeBase64OrDataUrl(settings.universalPreOpenUrl) ? { universalPreOpenUrl: '' } : {}),
              ...(isLargeBase64OrDataUrl(settings.universalPreOpenEnUrl) ? { universalPreOpenEnUrl: '' } : {}),
            },
          }
        )
        .catch(() => {});
    }

    const activeAudioSource =
      activeAccount && activeAccount.soundConfig ? activeAccount.soundConfig : settings;

    const baseRest = settings ? (({ _id, ...rest }) => rest)(settings) : { gateAnimationEnabled: false };
    const resolvedBgm = resolveGlobalBgmSettings(baseRest);

    // Reconcile pids_config.bgmTracks with actual audio_files BGM documents so newly uploaded tracks never vanish
    const bgmDocByKey = new Map<string, any>();
    for (const d of bgmAudioDocs) {
      const k = String(d.key || d._id || '').trim();
      if (k) bgmDocByKey.set(k, d);
    }

    const mergedTracks: Array<{
      id: string;
      audioKey: string;
      fileName: string;
      streamUrl: string;
      durationSec?: number;
      order: number;
      enabled: boolean;
      updatedAt?: string;
    }> = [];
    const seenTrackKeys = new Set<string>();

    for (const t of resolvedBgm.bgmTracks) {
      const doc = bgmDocByKey.get(t.audioKey);
      // Skip tracks whose binary has already been deleted from audio_files (unless audio_files query was empty due to transient state)
      if (!doc && bgmAudioDocs.length > 0) continue;
      if (!doc && !t.updatedAt) continue;
      seenTrackKeys.add(t.audioKey);
      const effectiveUpdatedAt = doc?.updatedAt || t.updatedAt;
      const effectiveDur =
        typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) && t.durationSec > 0
          ? t.durationSec
          : typeof doc?.durationSec === 'number' && Number.isFinite(doc.durationSec) && doc.durationSec > 0
          ? doc.durationSec
          : undefined;
      mergedTracks.push({
        ...t,
        fileName: t.fileName || doc?.fileName || `${t.audioKey}.mp3`,
        ...(effectiveDur ? { durationSec: effectiveDur } : {}),
        ...(effectiveUpdatedAt ? { updatedAt: effectiveUpdatedAt } : {}),
        streamUrl: buildAudioStreamUrl(t.audioKey, effectiveUpdatedAt),
        order: mergedTracks.length,
      });
    }

    // Append any BGM audio docs that exist in audio_files but weren't yet saved into pids_config.bgmTracks
    const extraBgmDocs = bgmAudioDocs
      .filter((d: any) => {
        const k = String(d.key || d._id || '').trim();
        return k && !seenTrackKeys.has(k);
      })
      .sort((a: any, b: any) => String(a.updatedAt || a._id || '').localeCompare(String(b.updatedAt || b._id || '')));

    for (const doc of extraBgmDocs) {
      const k = String(doc.key || doc._id).trim();
      const dur = Number(doc.durationSec);
      mergedTracks.push({
        id: k,
        audioKey: k,
        fileName: String(doc.fileName || `${k}.mp3`),
        streamUrl: buildAudioStreamUrl(k, doc.updatedAt),
        ...(Number.isFinite(dur) && dur > 0 ? { durationSec: Number(dur.toFixed(1)) } : {}),
        order: mergedTracks.length,
        enabled: true,
        ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
      });
    }

    res.json({
      ...baseRest,
      ...resolvedBgm,
      bgmTracks: mergedTracks,
      ...resolveAudioSettings(activeAudioSource),
      soundAccountId: String(activeAccount?._id || DEFAULT_SOUND_ACCOUNT_ID),
      soundAccountName: String(activeAccount?.name || 'Akun Utama (Default)'),
      soundAccountHardware: String(activeAccount?.hardwareLabel || ''),
      universalPreOpenUrl: universalIdDoc
        ? buildAudioStreamUrl('universal_pre_open', universalIdDoc.updatedAt)
        : '',
      universalPreOpenFileName: baseRest.universalPreOpenFileName || universalIdDoc?.fileName || null,
      universalPreOpenEnUrl: universalEnDoc
        ? buildAudioStreamUrl('universal_pre_open_en', universalEnDoc.updatedAt)
        : '',
      universalPreOpenEnFileName: baseRest.universalPreOpenEnFileName || universalEnDoc?.fileName || null,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch settings: ' + err.message });
  }
});

// UPDATE settings (routes sound settings to active sound account, global settings to pids_config)
app.put('/api/settings', requireAdminAuth, async (req, res) => {
  try {
    const updates = req.body || {};
    const database = await getDb();
    const settingsColl = database.collection('settings');
    const accountsColl = database.collection('sound_accounts');

    const requestedAccountId =
      (typeof req.query?.accountId === 'string' && req.query.accountId.trim()) ||
      (typeof updates.accountId === 'string' && updates.accountId.trim()) ||
      DEFAULT_SOUND_ACCOUNT_ID;

    const defaultAccount = await ensureDefaultSoundAccount(database);
    let targetAccount = defaultAccount;
    if (requestedAccountId !== DEFAULT_SOUND_ACCOUNT_ID) {
      const found = await accountsColl.findOne({ _id: requestedAccountId });
      if (found) {
        targetAccount = found;
      }
    }
    const targetAccountId = String(targetAccount?._id || DEFAULT_SOUND_ACCOUNT_ID);

    const now = new Date().toISOString();
    const globalUpdates: Record<string, any> = {};
    const soundUpdates: Record<string, any> = {};

    if ('gateAnimationEnabled' in updates) {
      globalUpdates.gateAnimationEnabled = Boolean(updates.gateAnimationEnabled);
    }
    if ('universalPreOpenUrl' in updates) {
      globalUpdates.universalPreOpenUrl = sanitizeAudioField(updates.universalPreOpenUrl);
    }
    if ('universalPreOpenFileName' in updates) {
      globalUpdates.universalPreOpenFileName = updates.universalPreOpenFileName ?? null;
    }
    if ('universalPreOpenEnUrl' in updates) {
      globalUpdates.universalPreOpenEnUrl = sanitizeAudioField(updates.universalPreOpenEnUrl);
    }
    if ('universalPreOpenEnFileName' in updates) {
      globalUpdates.universalPreOpenEnFileName = updates.universalPreOpenEnFileName ?? null;
    }

    // Global BGM (Musik Latar) configuration
    if ('bgmEnabled' in updates) {
      globalUpdates.bgmEnabled = Boolean(updates.bgmEnabled);
    }
    if ('bgmScheduleMode' in updates) {
      globalUpdates.bgmScheduleMode = updates.bgmScheduleMode === 'time_ranges' ? 'time_ranges' : 'all_day';
    }
    if ('bgmTimeRanges' in updates) {
      globalUpdates.bgmTimeRanges = sanitizeBgmTimeRanges(updates.bgmTimeRanges);
    }
    if ('bgmTracks' in updates) {
      globalUpdates.bgmTracks = sanitizeBgmTracks(updates.bgmTracks);
    }
    if ('bgmFadeOutMs' in updates) {
      const fOut = Number(updates.bgmFadeOutMs);
      globalUpdates.bgmFadeOutMs = Number.isFinite(fOut)
        ? Math.max(200, Math.min(5000, Math.round(fOut)))
        : 1200;
    }
    if ('bgmFadeInMs' in updates) {
      const fIn = Number(updates.bgmFadeInMs);
      globalUpdates.bgmFadeInMs = Number.isFinite(fIn)
        ? Math.max(200, Math.min(6000, Math.round(fIn)))
        : 1500;
    }
    if ('bgmResumeDelayMs' in updates) {
      const rDelay = Number(updates.bgmResumeDelayMs);
      globalUpdates.bgmResumeDelayMs = Number.isFinite(rDelay)
        ? Math.max(0, Math.min(5000, Math.round(rDelay)))
        : 500;
    }
    if ('bgmShuffle' in updates) {
      globalUpdates.bgmShuffle = Boolean(updates.bgmShuffle);
    }

    if ('masterVolume' in updates) {
      const v = Number(updates.masterVolume);
      soundUpdates.masterVolume = Number.isFinite(v)
        ? Math.max(0.1, Math.min(1, Number(v.toFixed(2))))
        : 0.8;
    }
    if ('bgmVolume' in updates) {
      const bv = Number(updates.bgmVolume);
      soundUpdates.bgmVolume = Number.isFinite(bv)
        ? Math.max(0.05, Math.min(1, Number(bv.toFixed(2))))
        : 0.25;
    }
    if ('chimeVolumePercent' in updates) {
      const c = Number(updates.chimeVolumePercent);
      soundUpdates.chimeVolumePercent = Number.isFinite(c)
        ? Math.max(5, Math.min(100, Math.round(c)))
        : 20;
    }
    if ('tailDuckingEnabled' in updates) {
      soundUpdates.tailDuckingEnabled = Boolean(updates.tailDuckingEnabled);
    }
    if ('tailDuckingPercent' in updates) {
      const p = Number(updates.tailDuckingPercent);
      soundUpdates.tailDuckingPercent = Number.isFinite(p)
        ? Math.max(5, Math.min(100, Math.round(p)))
        : 10;
    }
    if ('tailDuckingSeconds' in updates) {
      const s = Number(updates.tailDuckingSeconds);
      soundUpdates.tailDuckingSeconds = Number.isFinite(s)
        ? Math.max(1.0, Math.min(15.0, Number(s.toFixed(2))))
        : 6;
    }
    if ('segmentDuckingRules' in updates) {
      soundUpdates.segmentDuckingRules = sanitizeSegmentDuckingRules(updates.segmentDuckingRules);
    }

    if (Object.keys(soundUpdates).length > 0) {
      const mergedSoundConfig = resolveAudioSettings({
        ...(targetAccount?.soundConfig || {}),
        ...soundUpdates,
      });
      await accountsColl.updateOne(
        { _id: targetAccountId },
        {
          $set: {
            soundConfig: mergedSoundConfig,
            updatedAt: now,
          },
        }
      );

      // Keep legacy pids_config mirrored for the default account only
      if (targetAccountId === DEFAULT_SOUND_ACCOUNT_ID) {
        Object.assign(globalUpdates, soundUpdates);
      }
    }

    if (Object.keys(globalUpdates).length > 0) {
      globalUpdates.updatedAt = now;
      await settingsColl.updateOne(
        { _id: 'pids_config' },
        { $set: globalUpdates },
        { upsert: true }
      );
    }

    const [updatedSettings, updatedAccount] = await Promise.all([
      settingsColl.findOne({ _id: 'pids_config' }),
      accountsColl.findOne({ _id: targetAccountId }),
    ]);

    const baseRest = updatedSettings ? (({ _id, ...rest }) => rest)(updatedSettings) : {};
    const resolvedBgm = resolveGlobalBgmSettings(baseRest);
    const hydratedBgmTracks = resolvedBgm.bgmTracks.map((t) => ({
      ...t,
      streamUrl: buildAudioStreamUrl(t.audioKey, t.updatedAt),
    }));

    res.json({
      ...baseRest,
      ...resolvedBgm,
      bgmTracks: hydratedBgmTracks,
      ...resolveAudioSettings(updatedAccount?.soundConfig || baseRest),
      soundAccountId: targetAccountId,
      soundAccountName: String(updatedAccount?.name || 'Akun Utama (Default)'),
      soundAccountHardware: String(updatedAccount?.hardwareLabel || ''),
      updatedAt: now,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update settings: ' + err.message });
  }
});

// SAVE audio (Single document up to 16MB in MongoDB Atlas!)
app.post('/api/audio', requireAdminAuth, async (req, res) => {
  try {
    const { key, scheduleId, slot, lang, fileName, dataUrl, aliasFor, durationSec } = req.body;
    if (!key) {
      return res.status(400).json({ error: 'Audio key is required' });
    }
    if (!aliasFor && (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:'))) {
      return res.status(400).json({ error: 'Valid audio data URL is required' });
    }
    if (!aliasFor && typeof dataUrl === 'string' && dataUrl.length > 15 * 1024 * 1024) {
      return res.status(413).json({
        error: 'Ukuran file audio terlalu besar (maksimal ~11 MB per file MP3 untuk penyimpanan database).',
      });
    }

    const database = await getDb();
    const audioColl = database.collection('audio_files');

    const now = new Date().toISOString();
    const finalDataUrl = aliasFor ? '' : dataUrl;
    const parsedDur = Number(durationSec);

    const record: Record<string, any> = {
      _id: key,
      key,
      scheduleId: scheduleId || '',
      slot: slot || '',
      lang: lang || 'id',
      fileName: fileName || '',
      dataUrl: finalDataUrl,
      aliasFor: aliasFor || null,
      normalizedVersion: null,
      normalizedAt: null,
      updatedAt: now,
    };
    if (Number.isFinite(parsedDur) && parsedDur > 0) {
      record.durationSec = Number(parsedDur.toFixed(1));
    }

    await audioColl.updateOne({ _id: key }, { $set: record }, { upsert: true });
    await evictServerAudioCache(key);
    if (aliasFor) await evictServerAudioCache(aliasFor);
    invalidateSchedulesResponseCache();

    // If this is a BGM track, atomically register it in pids_config.bgmTracks so polling never wipes it
    if (!aliasFor && (slot === 'bgm' || String(key).startsWith('bgm_'))) {
      const settingsColl = database.collection('settings');
      const existingSettings = await settingsColl.findOne({ _id: 'pids_config' });
      const existingTracks = sanitizeBgmTracks(existingSettings?.bgmTracks);
      if (!existingTracks.some((t) => t.audioKey === key)) {
        const nextTracks = [
          ...existingTracks,
          {
            id: key,
            audioKey: key,
            fileName: String(fileName || `${key}.mp3`).slice(0, 180),
            ...(Number.isFinite(parsedDur) && parsedDur > 0
              ? { durationSec: Number(parsedDur.toFixed(1)) }
              : {}),
            order: existingTracks.length,
            enabled: true,
            updatedAt: now,
          },
        ];
        await settingsColl.updateOne(
          { _id: 'pids_config' },
          { $set: { bgmTracks: nextTracks, updatedAt: now } },
          { upsert: true }
        );
      }
    }

    if (!aliasFor && finalDataUrl) {
      const decoded = parseAudioDataUrlBuffer(finalDataUrl);
      if (decoded) {
        const entry: CachedAudioBuffer = {
          buffer: decoded.buffer,
          mimeType: decoded.mimeType,
          fileName: String(fileName || `${key}.mp3`).replace(/["\r\n]/g, ''),
          updatedAt: now,
          resolvedKey: key,
        };
        putServerAudioCache(key, entry);
        await writeAudioDiskCache(key, entry);
      }
    }

    res.json({
      success: true,
      key,
      fileName,
      streamUrl: buildAudioStreamUrl(aliasFor || key, now),
      size: finalDataUrl ? finalDataUrl.length : 0,
      normalized: false,
      normalizedVersion: null,
      updatedAt: now,
    });
  } catch (err: any) {
    console.error('Error saving audio to MongoDB:', err);
    res.status(500).json({ error: 'Failed to save audio: ' + err.message });
  }
});

// Idempotent batch audio loudness normalization endpoint for existing files
app.post('/api/audio/normalize-all', requireAdminAuth, async (req, res) => {
  try {
    const database = await getDb();
    const force = Boolean(req.body?.force);
    const stats = await normalizeExistingAudioFiles(database, {
      force,
      evictKey: (k) => {
        void evictServerAudioCache(k);
      },
    });
    await clearServerAudioCache();
    res.json({ success: true, version: AUDIO_NORMALIZATION_VERSION, ...stats });
  } catch (err: any) {
    console.error('Error normalizing audio files:', err);
    res.status(500).json({ error: 'Failed to normalize audio files: ' + err.message });
  }
});

// Bounded server-side RAM LRU + persistent /tmp disk cache so TV/browser playback never waits 20s on Atlas WAN
interface CachedAudioBuffer {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  updatedAt: string;
  resolvedKey: string;
}
const MAX_SERVER_AUDIO_CACHE_BYTES = 180 * 1024 * 1024; // Fits all ~98MB MP3s simultaneously
const MAX_SERVER_AUDIO_CACHE_ITEMS = 128;
const DISK_AUDIO_CACHE_DIR = path.join(os.tmpdir(), 'feeder-audio-cache');
const serverAudioCache = new Map<string, CachedAudioBuffer>();
const serverAudioAliasMap = new Map<string, string>();
const serverAudioInflight = new Map<string, Promise<CachedAudioBuffer | null>>();
let serverAudioCacheBytes = 0;

function isCacheVersionStale(
  cachedUpdatedAt: string | undefined,
  requestedVersion: string | undefined
): boolean {
  if (!requestedVersion || !cachedUpdatedAt) return false;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(requestedVersion)) return false;
  return requestedVersion > cachedUpdatedAt;
}

function diskCachePathsForKey(cacheKey: string): { metaPath: string; binPath: string } {
  const safeHash = crypto.createHash('sha1').update(cacheKey).digest('hex');
  return {
    metaPath: path.join(DISK_AUDIO_CACHE_DIR, `${safeHash}.json`),
    binPath: path.join(DISK_AUDIO_CACHE_DIR, `${safeHash}.bin`),
  };
}

function parseAudioDataUrlBuffer(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  let mimeType = 'audio/mpeg';
  let base64Payload = dataUrl;
  if (dataUrl.startsWith('data:')) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const header = dataUrl.slice(5, commaIdx);
    const semiIdx = header.indexOf(';');
    const parsedMime = semiIdx !== -1 ? header.slice(0, semiIdx) : header;
    if (parsedMime) mimeType = parsedMime;
    base64Payload = dataUrl.slice(commaIdx + 1);
  }
  const buffer = Buffer.from(base64Payload, 'base64');
  if (buffer.length === 0) return null;
  return { mimeType, buffer };
}

async function readAudioDiskCache(
  cacheKey: string,
  expectedVersion?: string
): Promise<CachedAudioBuffer | null> {
  try {
    const { metaPath, binPath } = diskCachePathsForKey(cacheKey);
    const metaRaw = await fs.readFile(metaPath, 'utf8');
    const meta = JSON.parse(metaRaw);
    if (isCacheVersionStale(meta.updatedAt, expectedVersion)) {
      return null;
    }
    const buffer = await fs.readFile(binPath);
    if (!buffer || buffer.length === 0) return null;
    return {
      buffer,
      mimeType: meta.mimeType || 'audio/mpeg',
      fileName: meta.fileName || `${cacheKey}.mp3`,
      updatedAt: meta.updatedAt || '',
      resolvedKey: meta.resolvedKey || cacheKey,
    };
  } catch {
    return null;
  }
}

async function writeAudioDiskCache(cacheKey: string, entry: CachedAudioBuffer): Promise<void> {
  try {
    await fs.mkdir(DISK_AUDIO_CACHE_DIR, { recursive: true });
    const { metaPath, binPath } = diskCachePathsForKey(cacheKey);
    await fs.writeFile(binPath, entry.buffer);
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        resolvedKey: entry.resolvedKey,
        mimeType: entry.mimeType,
        fileName: entry.fileName,
        updatedAt: entry.updatedAt,
      })
    );
  } catch {
    // Non-fatal if disk write fails
  }
}

async function evictServerAudioCache(targetKey: string) {
  const keysToRemove = new Set<string>([targetKey]);
  for (const [k, entry] of serverAudioCache.entries()) {
    if (k === targetKey || entry.resolvedKey === targetKey) {
      serverAudioCacheBytes -= entry.buffer.length;
      serverAudioCache.delete(k);
      keysToRemove.add(k);
    }
  }
  for (const k of keysToRemove) {
    const { metaPath, binPath } = diskCachePathsForKey(k);
    await Promise.all([fs.unlink(metaPath).catch(() => {}), fs.unlink(binPath).catch(() => {})]);
  }
}

async function clearServerAudioCache() {
  serverAudioCache.clear();
  serverAudioCacheBytes = 0;
  await fs.rm(DISK_AUDIO_CACHE_DIR, { recursive: true, force: true }).catch(() => {});
}

function putServerAudioCache(key: string, entry: CachedAudioBuffer) {
  for (const [k, existing] of serverAudioCache.entries()) {
    if (k === key) {
      serverAudioCacheBytes -= existing.buffer.length;
      serverAudioCache.delete(k);
    }
  }
  if (entry.buffer.length > MAX_SERVER_AUDIO_CACHE_BYTES) return;
  while (
    (serverAudioCache.size >= MAX_SERVER_AUDIO_CACHE_ITEMS ||
      serverAudioCacheBytes + entry.buffer.length > MAX_SERVER_AUDIO_CACHE_BYTES) &&
    serverAudioCache.size > 0
  ) {
    const oldestKey = serverAudioCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = serverAudioCache.get(oldestKey);
    if (oldest) serverAudioCacheBytes -= oldest.buffer.length;
    serverAudioCache.delete(oldestKey);
  }
  serverAudioCache.set(key, entry);
  serverAudioCacheBytes += entry.buffer.length;
}

async function loadAudioBufferForKey(
  key: string,
  expectedVersion?: string
): Promise<CachedAudioBuffer | null> {
  const effectiveKey = serverAudioAliasMap.get(key) || key;

  const cached = serverAudioCache.get(effectiveKey) || serverAudioCache.get(key);
  if (cached && !isCacheVersionStale(cached.updatedAt, expectedVersion)) {
    // Refresh LRU order
    serverAudioCache.delete(cached.resolvedKey);
    serverAudioCache.set(cached.resolvedKey, cached);
    return cached;
  }

  // Fast local disk cache lookup (~2ms) before hitting Atlas (~20s)
  const diskEntry =
    (await readAudioDiskCache(effectiveKey, expectedVersion)) ||
    (effectiveKey !== key ? await readAudioDiskCache(key, expectedVersion) : null);
  if (diskEntry) {
    putServerAudioCache(diskEntry.resolvedKey, diskEntry);
    if (effectiveKey !== diskEntry.resolvedKey) {
      putServerAudioCache(effectiveKey, diskEntry);
    }
    return diskEntry;
  }

  const inflight = serverAudioInflight.get(key);
  if (inflight) {
    return inflight;
  }

  const loaderPromise = (async (): Promise<CachedAudioBuffer | null> => {
    try {
      const database = await getDb();
      const audioColl = database.collection('audio_files');

      let record = await audioColl.findOne({ _id: key });
      if (!record) return null;

      if (record.aliasFor && record.aliasFor !== key) {
        const cachedTarget = serverAudioCache.get(record.aliasFor);
        if (cachedTarget) {
          return cachedTarget;
        }
        const diskTarget = await readAudioDiskCache(record.aliasFor, expectedVersion);
        if (diskTarget) {
          putServerAudioCache(key, diskTarget);
          putServerAudioCache(record.aliasFor, diskTarget);
          return diskTarget;
        }
        const target = await audioColl.findOne({ _id: record.aliasFor });
        if (target) {
          record = target;
        }
      }

      const dataUrl: string = record.dataUrl || '';
      const parsed = parseAudioDataUrlBuffer(dataUrl);
      if (!parsed) return null;

      const resolvedKey = record.key || record._id || key;
      const entry: CachedAudioBuffer = {
        buffer: parsed.buffer,
        mimeType: parsed.mimeType,
        fileName: String(record.fileName || `${resolvedKey}.mp3`).replace(/["\r\n]/g, ''),
        updatedAt: record.updatedAt || '',
        resolvedKey,
      };

      putServerAudioCache(key, entry);
      await writeAudioDiskCache(key, entry);
      if (resolvedKey !== key) {
        putServerAudioCache(resolvedKey, entry);
        await writeAudioDiskCache(resolvedKey, entry);
      }
      return entry;
    } finally {
      serverAudioInflight.delete(key);
    }
  })();

  serverAudioInflight.set(key, loaderPromise);
  return loaderPromise;
}

let activeWarmPromise: Promise<void> | null = null;
async function warmServerAudioCache(database: any): Promise<void> {
  if (activeWarmPromise) return activeWarmPromise;
  activeWarmPromise = (async () => {
    try {
      const audioColl = database.collection('audio_files');
      const metas = await audioColl
        .find({}, { projection: { _id: 1, key: 1, slot: 1, aliasFor: 1, updatedAt: 1 } })
        .toArray();

      const primaries: any[] = [];
      for (const m of metas) {
        const k = String(m.key || m._id || '');
        if (m.slot === 'bgm' || k.startsWith('bgm_')) {
          continue;
        }
        if (m.aliasFor) {
          serverAudioAliasMap.set(k, m.aliasFor);
        } else {
          primaries.push(m);
        }
      }

      primaries.sort((a: any, b: any) => {
        const aPri = String(a._id).startsWith('universal_') ? 0 : 1;
        const bPri = String(b._id).startsWith('universal_') ? 0 : 1;
        return aPri - bPri;
      });

      const toWarm: any[] = [];
      for (const m of primaries) {
        const k = m.key || m._id;
        const hit = await readAudioDiskCache(k, m.updatedAt);
        if (hit) {
          putServerAudioCache(k, hit);
        } else {
          toWarm.push({ key: k, updatedAt: m.updatedAt });
        }
      }

      if (toWarm.length === 0) {
        console.log(`[AudioCache] All ${primaries.length} audio files already warm in disk/RAM cache.`);
        return;
      }

      console.log(`[AudioCache] Pre-warming ${toWarm.length}/${primaries.length} audio files in background...`);
      let cursor = 0;
      const worker = async () => {
        while (cursor < toWarm.length) {
          const item = toWarm[cursor++];
          try {
            await loadAudioBufferForKey(item.key, item.updatedAt);
          } catch {
            // ignore individual warm failure
          }
        }
      };
      await Promise.all(Array.from({ length: 3 }, () => worker()));
      console.log(`[AudioCache] Background pre-warm finished (${serverAudioCache.size} cached in RAM).`);
    } finally {
      activeWarmPromise = null;
    }
  })();
  return activeWarmPromise;
}

// STREAM binary audio directly from MongoDB/Cache with HTTP Range support (200 / 206 Partial Content)
app.get('/api/audio/stream/:key', async (req, res) => {
  try {
    const { key } = req.params;
    const requestedVersion = typeof req.query.v === 'string' ? req.query.v : undefined;
    const entry = await loadAudioBufferForKey(key, requestedVersion);
    if (!entry) {
      return res.status(404).json({ error: 'Audio not found' });
    }

    const totalLength = entry.buffer.length;
    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader(
      'Cache-Control',
      requestedVersion ? 'public, max-age=86400, immutable' : 'public, max-age=300'
    );
    res.setHeader('Content-Disposition', `inline; filename="${entry.fileName}"`);
    if (entry.updatedAt) {
      res.setHeader('ETag', `"${entry.updatedAt}"`);
    }

    const rangeHeader = req.headers.range;
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const parts = rangeHeader.replace(/bytes=/, '').split('-');
      const start = parts[0] ? parseInt(parts[0], 10) : 0;
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : totalLength - 1;
      const end = Math.min(requestedEnd, totalLength - 1);

      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalLength || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${totalLength}`);
        return res.end();
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLength}`);
      res.setHeader('Content-Length', String(chunkSize));
      if (req.method === 'HEAD') {
        return res.end();
      }
      return res.end(entry.buffer.subarray(start, end + 1));
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalLength));
    if (req.method === 'HEAD') {
      return res.end();
    }
    return res.end(entry.buffer);
  } catch (err: any) {
    console.error('Error streaming audio from MongoDB:', err);
    res.status(500).json({ error: 'Failed to stream audio: ' + err.message });
  }
});

// ANALYZE audio loudness & true peak dBFS via ffmpeg ebur128
app.get('/api/audio/analyze/:key', requireAdminAuth, async (req, res) => {
  try {
    const { key } = req.params;
    const entry = await loadAudioBufferForKey(key);
    if (!entry) {
      return res.status(404).json({ error: 'Audio not found' });
    }

    const database = await getDb();
    const audioColl = database.collection('audio_files');
    const [analysis, meta] = await Promise.all([
      analyzeAudioBufferLoudness(entry.buffer),
      audioColl.findOne(
        { _id: entry.resolvedKey },
        { projection: { normalizedVersion: 1, normalizedAt: 1, fileName: 1 } }
      ),
    ]);

    res.json({
      key: entry.resolvedKey,
      fileName: meta?.fileName || entry.fileName,
      bytes: entry.buffer.length,
      normalizedVersion: meta?.normalizedVersion || null,
      normalizedAt: meta?.normalizedAt || null,
      targetVersion: AUDIO_NORMALIZATION_VERSION,
      ...analysis,
    });
  } catch (err: any) {
    console.error('Error analyzing audio loudness:', err);
    res.status(500).json({ error: 'Failed to analyze audio: ' + err.message });
  }
});

// GET audio by key (metadata + streamUrl; include ?includeData=1 only if raw dataUrl explicitly requested)
app.get('/api/audio/:key', async (req, res) => {
  try {
    const { key } = req.params;
    const includeData = req.query.includeData === '1';
    const database = await getDb();
    const audioColl = database.collection('audio_files');

    const projection = includeData ? {} : { dataUrl: 0 };
    let record = await audioColl.findOne({ _id: key }, { projection });
    if (!record) {
      return res.status(404).json({ error: 'Audio not found' });
    }

    if (record.aliasFor && record.aliasFor !== key) {
      const target = await audioColl.findOne({ _id: record.aliasFor }, { projection });
      if (target) {
        record = target;
      }
    }

    res.json({
      key: record.key,
      fileName: record.fileName,
      streamUrl: buildAudioStreamUrl(record.key, record.updatedAt),
      ...(includeData ? { dataUrl: record.dataUrl } : {}),
      updatedAt: record.updatedAt,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch audio: ' + err.message });
  }
});

// GET all audio metadata (without bulky dataUrl)
app.get('/api/audio', async (req, res) => {
  try {
    const database = await getDb();
    const audioColl = database.collection('audio_files');
    const records = await audioColl
      .find({}, { projection: { dataUrl: 0 } })
      .toArray();

    res.json(records);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch audio list: ' + err.message });
  }
});

// DELETE audio by key (also deletes any aliases pointing to this key)
app.delete('/api/audio/:key', requireAdminAuth, async (req, res) => {
  try {
    const { key } = req.params;
    const database = await getDb();
    const audioColl = database.collection('audio_files');

    await audioColl.deleteMany({ $or: [{ _id: key }, { aliasFor: key }] });
    if (String(key).startsWith('bgm_')) {
      const settingsColl = database.collection('settings');
      const existingSettings = await settingsColl.findOne({ _id: 'pids_config' });
      if (Array.isArray(existingSettings?.bgmTracks)) {
        const filtered = sanitizeBgmTracks(existingSettings.bgmTracks).filter(
          (t) => t.audioKey !== key && t.id !== key
        );
        await settingsColl.updateOne(
          { _id: 'pids_config' },
          { $set: { bgmTracks: filtered, updatedAt: new Date().toISOString() } }
        );
      }
    }
    await evictServerAudioCache(key);
    invalidateSchedulesResponseCache();
    res.json({ success: true, deletedKey: key });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete audio: ' + err.message });
  }
});

// ======================== FRONTEND INTEGRATION ========================

const isProduction = process.env.NODE_ENV === 'production';

async function startServer() {
  if (!isProduction) {
    // Development mode with Vite middleware
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.use(vite.middlewares);
  } else {
    // Production static serving
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.use((req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  // Listen immediately on PORT so Cloud Run startup probe succeeds without waiting on DB network
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Full-stack KA Feeder listening on http://0.0.0.0:${PORT}`);
  });

  // Connect to MongoDB asynchronously after port is open
  getDb().catch((connErr: any) => {
    console.error('[MongoDB] Initial connection warning:', connErr.message);
  });
}

startServer().catch((err) => {
  console.error('[Server] Fatal startup error:', err);
});
