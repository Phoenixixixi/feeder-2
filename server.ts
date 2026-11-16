import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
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

const app = express();

// High limits for handling base64 MP3 audio uploads reliably
app.use(cors());
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ limit: '60mb', extended: true }));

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
    const settingsDoc = await settingsColl.findOne({ _id: 'pids_config' });
    if (!settingsDoc) {
      await settingsColl.insertOne({
        _id: 'pids_config',
        gateAnimationEnabled: false,
        masterVolume: 0.8,
        tailDuckingEnabled: true,
        tailDuckingPercent: 10,
        tailDuckingSeconds: 6,
        universalPreOpenUrl: '',
        universalPreOpenFileName: null,
        universalPreOpenEnUrl: '',
        universalPreOpenEnFileName: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      console.log('[MongoDB] Default settings initialized.');
    }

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
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: err.message });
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

// GET all schedules (lightweight metadata + /api/audio/stream/... links, zero base64 payload)
app.get('/api/schedules', async (req, res) => {
  try {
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

    res.json(sanitized);
  } catch (err: any) {
    console.error('Error fetching schedules:', err);
    res.status(500).json({ error: 'Failed to fetch schedules: ' + err.message });
  }
});

// UPDATE single schedule
app.put('/api/schedules/:id', async (req, res) => {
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
app.delete('/api/schedules/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const database = await getDb();
    const schedulesColl = database.collection('schedules');
    const audioColl = database.collection('audio_files');

    await schedulesColl.deleteOne({ _id: id });
    await audioColl.deleteMany({ scheduleId: id });

    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete schedule: ' + err.message });
  }
});

// CLEAR ALL AUDIOS from all schedules
app.post('/api/schedules/clear-audios', async (req, res) => {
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

    await audioColl.deleteMany({});
    await clearServerAudioCache();
    res.json({ success: true, message: 'All schedule audios cleared' });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to clear audios: ' + err.message });
  }
});

// RESET schedules to default
app.post('/api/schedules/reset', async (req, res) => {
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

    res.json({ message: 'Schedules reset to defaults', count: docs.length });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to reset schedules: ' + err.message });
  }
});

// GET settings (lightweight, strips legacy base64 and resolves universal audio stream URLs)
app.get('/api/settings', async (req, res) => {
  try {
    const database = await getDb();
    const settingsColl = database.collection('settings');
    const audioColl = database.collection('audio_files');

    const [settings, universalDocs] = await Promise.all([
      settingsColl.findOne({ _id: 'pids_config' }),
      audioColl
        .find(
          { _id: { $in: ['universal_pre_open', 'universal_pre_open_en'] } },
          { projection: { _id: 1, key: 1, fileName: 1, updatedAt: 1 } }
        )
        .toArray(),
    ]);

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

    const resolveAudioSettings = (src: any) => ({
      masterVolume:
        typeof src?.masterVolume === 'number' && Number.isFinite(src.masterVolume)
          ? Math.max(0.1, Math.min(1, Number(src.masterVolume.toFixed(2))))
          : 0.8,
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
    });

    if (settings) {
      const { _id, ...rest } = settings;
      res.json({
        ...rest,
        ...resolveAudioSettings(rest),
        universalPreOpenUrl: universalIdDoc
          ? buildAudioStreamUrl('universal_pre_open', universalIdDoc.updatedAt)
          : '',
        universalPreOpenFileName: rest.universalPreOpenFileName || universalIdDoc?.fileName || null,
        universalPreOpenEnUrl: universalEnDoc
          ? buildAudioStreamUrl('universal_pre_open_en', universalEnDoc.updatedAt)
          : '',
        universalPreOpenEnFileName: rest.universalPreOpenEnFileName || universalEnDoc?.fileName || null,
      });
    } else {
      res.json({
        gateAnimationEnabled: false,
        ...resolveAudioSettings(null),
        universalPreOpenUrl: universalIdDoc
          ? buildAudioStreamUrl('universal_pre_open', universalIdDoc.updatedAt)
          : '',
        universalPreOpenFileName: universalIdDoc?.fileName || null,
        universalPreOpenEnUrl: universalEnDoc
          ? buildAudioStreamUrl('universal_pre_open_en', universalEnDoc.updatedAt)
          : '',
        universalPreOpenEnFileName: universalEnDoc?.fileName || null,
      });
    }
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch settings: ' + err.message });
  }
});

// UPDATE settings
app.put('/api/settings', async (req, res) => {
  try {
    const updates = req.body || {};
    const database = await getDb();
    const settingsColl = database.collection('settings');

    const clean: any = { ...updates };
    delete clean._id;
    if ('universalPreOpenUrl' in clean) {
      clean.universalPreOpenUrl = sanitizeAudioField(clean.universalPreOpenUrl);
    }
    if ('universalPreOpenEnUrl' in clean) {
      clean.universalPreOpenEnUrl = sanitizeAudioField(clean.universalPreOpenEnUrl);
    }
    if ('masterVolume' in clean) {
      const v = Number(clean.masterVolume);
      clean.masterVolume = Number.isFinite(v) ? Math.max(0.1, Math.min(1, Number(v.toFixed(2)))) : 0.8;
    }
    if ('tailDuckingEnabled' in clean) {
      clean.tailDuckingEnabled = Boolean(clean.tailDuckingEnabled);
    }
    if ('tailDuckingPercent' in clean) {
      const p = Number(clean.tailDuckingPercent);
      clean.tailDuckingPercent = Number.isFinite(p) ? Math.max(5, Math.min(100, Math.round(p))) : 10;
    }
    if ('tailDuckingSeconds' in clean) {
      const s = Number(clean.tailDuckingSeconds);
      clean.tailDuckingSeconds = Number.isFinite(s) ? Math.max(1.0, Math.min(15.0, Number(s.toFixed(2)))) : 6;
    }
    clean.updatedAt = new Date().toISOString();

    await settingsColl.updateOne(
      { _id: 'pids_config' },
      { $set: clean },
      { upsert: true }
    );

    const updated = await settingsColl.findOne({ _id: 'pids_config' });
    const { _id, ...rest } = updated || {};
    res.json(rest || clean);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update settings: ' + err.message });
  }
});

// SAVE audio (Single document up to 16MB in MongoDB Atlas!)
app.post('/api/audio', async (req, res) => {
  try {
    const { key, scheduleId, slot, lang, fileName, dataUrl, aliasFor } = req.body;
    if (!key) {
      return res.status(400).json({ error: 'Audio key is required' });
    }
    if (!aliasFor && (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:'))) {
      return res.status(400).json({ error: 'Valid audio data URL is required' });
    }

    const database = await getDb();
    const audioColl = database.collection('audio_files');

    const now = new Date().toISOString();
    const finalDataUrl = aliasFor ? '' : dataUrl;

    const record = {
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

    await audioColl.updateOne({ _id: key }, { $set: record }, { upsert: true });
    await evictServerAudioCache(key);
    if (aliasFor) await evictServerAudioCache(aliasFor);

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
app.post('/api/audio/normalize-all', async (req, res) => {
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
        .find({}, { projection: { _id: 1, key: 1, aliasFor: 1, updatedAt: 1 } })
        .toArray();

      const primaries: any[] = [];
      for (const m of metas) {
        const k = m.key || m._id;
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
app.get('/api/audio/analyze/:key', async (req, res) => {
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
app.delete('/api/audio/:key', async (req, res) => {
  try {
    const { key } = req.params;
    const database = await getDb();
    const audioColl = database.collection('audio_files');

    await audioColl.deleteMany({ $or: [{ _id: key }, { aliasFor: key }] });
    await evictServerAudioCache(key);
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
