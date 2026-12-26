import { FeederSchedule, INITIAL_SCHEDULES, addMinutesToTime, calculateDurationMinutes, CustomAudioAlert } from '../data/scheduleData';
import { purgeLegacyIndexedDB } from './audioStorage';
import type { AudioSegmentDuckingRule } from '../utils/audioAlert';

export type AudioSlot = 'pre_open' | 'gate_open' | 'closing' | 'default';
export type AudioLanguage = 'id' | 'en';

export type BgmScheduleMode = 'all_day' | 'time_ranges';

export interface BgmTimeRange {
  id: string;
  startTime: string; // "HH:mm"
  endTime: string;   // "HH:mm"
  label?: string;
  enabled: boolean;
}

export interface BgmTrackItem {
  id: string;
  audioKey: string;
  fileName: string;
  streamUrl?: string;
  durationSec?: number;
  order: number;
  enabled: boolean;
  updatedAt?: string;
}

export interface SoundAccountAudioConfig {
  masterVolume: number;
  bgmVolume?: number;
  chimeVolumePercent: number;
  tailDuckingEnabled: boolean;
  tailDuckingPercent: number;
  tailDuckingSeconds: number;
  segmentDuckingRules: AudioSegmentDuckingRule[];
}

export interface SoundConfigAccount {
  id: string;
  name: string;
  hardwareLabel: string;
  isDefault: boolean;
  pinLength: number;
  soundConfig: SoundAccountAudioConfig;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AppSettings {
  gateAnimationEnabled: boolean;
  masterVolume?: number;
  bgmVolume?: number;
  bgmEnabled?: boolean;
  bgmScheduleMode?: BgmScheduleMode;
  bgmTimeRanges?: BgmTimeRange[];
  bgmTracks?: BgmTrackItem[];
  bgmFadeOutMs?: number;
  bgmFadeInMs?: number;
  bgmResumeDelayMs?: number;
  bgmShuffle?: boolean;
  chimeVolumePercent?: number;
  tailDuckingEnabled?: boolean;
  tailDuckingPercent?: number;
  tailDuckingSeconds?: number;
  segmentDuckingRules?: AudioSegmentDuckingRule[];
  soundAccountId?: string;
  soundAccountName?: string;
  soundAccountHardware?: string;
  universalPreOpenUrl?: string;
  universalPreOpenFileName?: string;
  universalPreOpenEnUrl?: string;
  universalPreOpenEnFileName?: string;
  updatedAt?: string;
  updatedBy?: string;
}

const ACTIVE_SOUND_ACCOUNT_STORAGE_KEY = 'feeder_active_sound_account_id';
const DEFAULT_SOUND_ACCOUNT_ID = 'default';

function readStoredSoundAccountId(): string {
  if (typeof window === 'undefined') return DEFAULT_SOUND_ACCOUNT_ID;
  try {
    const saved = localStorage.getItem(ACTIVE_SOUND_ACCOUNT_STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim();
  } catch {
    // ignore
  }
  return DEFAULT_SOUND_ACCOUNT_ID;
}

let activeSoundAccountId: string = readStoredSoundAccountId();
let settingsAccountGeneration = 0;

export function getActiveSoundAccountId(): string {
  return activeSoundAccountId;
}

// Immediately purge any legacy IndexedDB storage (`feeder_audio_db`) so Smart TVs reclaim RAM/disk
if (typeof window !== 'undefined') {
  void purgeLegacyIndexedDB();
  window.addEventListener('storage', (ev) => {
    if (ev.key === ACTIVE_SOUND_ACCOUNT_STORAGE_KEY) {
      const nextId = (ev.newValue || DEFAULT_SOUND_ACCOUNT_ID).trim() || DEFAULT_SOUND_ACCOUNT_ID;
      if (nextId !== activeSoundAccountId) {
        activeSoundAccountId = nextId;
        settingsAccountGeneration += 1;
        hasFetchedSettingsFromDb = false;
        settingsFetchInFlight = null;
        void fetchAndSyncAppSettings().catch(() => {});
      }
    }
  });
}

// In-memory schedules cache (lightweight metadata + HTTP stream URLs only, zero base64 blobs)
let inMemorySchedules: FeederSchedule[] = INITIAL_SCHEDULES.map((s) => ({ ...s }));
const subscribers = new Set<(schedules: FeederSchedule[]) => void>();

// In-memory app settings cache (conservative 0.35 fallback until MongoDB pids_config responds)
let inMemorySettings: AppSettings = {
  gateAnimationEnabled: false,
  masterVolume: 0.35,
  bgmVolume: 0.25,
  bgmEnabled: false,
  bgmScheduleMode: 'all_day',
  bgmTimeRanges: [],
  bgmTracks: [],
  bgmFadeOutMs: 1200,
  bgmFadeInMs: 1500,
  bgmResumeDelayMs: 500,
  bgmShuffle: false,
  chimeVolumePercent: 20,
  tailDuckingEnabled: true,
  tailDuckingPercent: 10,
  tailDuckingSeconds: 6,
  segmentDuckingRules: [],
  soundAccountId: activeSoundAccountId,
  soundAccountName: 'Akun Utama (Default)',
  soundAccountHardware: '',
  universalPreOpenUrl: '',
  universalPreOpenFileName: undefined,
  universalPreOpenEnUrl: '',
  universalPreOpenEnFileName: undefined,
};
let hasFetchedSettingsFromDb = false;
let settingsFetchInFlight: Promise<AppSettings> | null = null;
let settingsMutationGeneration = 0;
let settingsMutationsInFlight = 0;
let settingsPollTimer: ReturnType<typeof setInterval> | null = null;
const settingsSubscribers = new Set<(settings: AppSettings) => void>();

export function hasLoadedAppSettingsFromDb(): boolean {
  return hasFetchedSettingsFromDb;
}

// Short-lived lightweight metadata cache for audio keys in MongoDB
interface AudioMetaEntry {
  key: string;
  fileName?: string;
  aliasFor?: string | null;
  updatedAt?: string;
}
let audioMetaCache: Map<string, AudioMetaEntry> = new Map();
let audioMetaFetchedAt = 0;
let hasFetchedSchedulesFromDb = false;

export function buildAudioStreamUrl(key: string, updatedAt?: string): string {
  const version = updatedAt ? `?v=${encodeURIComponent(updatedAt)}` : '';
  return `/api/audio/stream/${encodeURIComponent(key)}${version}`;
}

function isDataUrl(val?: string | null): boolean {
  return typeof val === 'string' && val.startsWith('data:');
}

export function notifySubscribers() {
  const snapshot = inMemorySchedules.map((s) => ({ ...s }));
  subscribers.forEach((fn) => {
    try {
      fn(snapshot);
    } catch (err) {
      console.warn('Listener error:', err);
    }
  });
}

function notifySettingsSubscribers() {
  const snapshot: AppSettings = { ...inMemorySettings };
  settingsSubscribers.forEach((fn) => {
    try {
      fn(snapshot);
    } catch (err) {
      console.warn('Settings listener error:', err);
    }
  });
}

/**
 * Fetches lightweight audio metadata from MongoDB (/api/audio) without downloading binary/base64 payloads.
 */
async function refreshAudioMetaCache(force = false): Promise<Map<string, AudioMetaEntry>> {
  const now = Date.now();
  if (!force && audioMetaCache.size > 0 && now - audioMetaFetchedAt < 4000) {
    return audioMetaCache;
  }
  try {
    const res = await fetch('/api/audio');
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        const nextMap = new Map<string, AudioMetaEntry>();
        for (const item of list) {
          const k = item?.key || item?._id;
          if (k) {
            nextMap.set(k, {
              key: k,
              fileName: item.fileName,
              aliasFor: item.aliasFor || null,
              updatedAt: item.updatedAt,
            });
          }
        }
        audioMetaCache = nextMap;
        audioMetaFetchedAt = now;
      }
    }
  } catch (err) {
    console.warn('Could not fetch audio metadata from MongoDB:', err);
  }
  return audioMetaCache;
}

/**
 * Uploads audio to MongoDB Atlas via /api/audio with real byte-level progress reporting.
 */
async function uploadAudioToMongo(
  body: {
    key: string;
    scheduleId?: string;
    slot?: string;
    lang?: string;
    fileName?: string;
    dataUrl: string;
    aliasFor?: string | null;
    durationSec?: number;
  },
  onProgress?: (percent: number, stepText: string) => void
): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/audio');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/json');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        const uploadPercent = Math.min(85, Math.round(30 + (event.loaded / event.total) * 55));
        onProgress(uploadPercent, `Mengunggah ke MongoDB Atlas Cloud (${Math.round((event.loaded / event.total) * 100)}%)...`);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        audioMetaFetchedAt = 0;
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          resolve({ success: true });
        }
      } else {
        reject(new Error(`Upload failed with status ${xhr.status}: ${xhr.responseText}`));
      }
    };

    xhr.onerror = () => reject(new Error('Koneksi jaringan terputus saat mengunggah ke MongoDB'));
    xhr.send(JSON.stringify(body));
  });
}

/**
 * Saves audio to cloud database (MongoDB Atlas).
 */
export async function saveAudioToFirestoreChunks(
  audioKey: string,
  dataUrl: string,
  meta: {
    scheduleId: string;
    whooshTrainNo: string;
    slot: string;
    lang: AudioLanguage;
    fileName?: string;
  },
  onProgress?: (percent: number, stepText: string) => void
): Promise<void> {
  onProgress?.(30, 'Mengunggah audio ke MongoDB Atlas...');
  await uploadAudioToMongo(
    {
      key: audioKey,
      scheduleId: meta.scheduleId,
      slot: meta.slot,
      lang: meta.lang,
      fileName: meta.fileName || '',
      dataUrl,
    },
    onProgress
  );
  onProgress?.(90, 'Audio tersimpan di MongoDB Atlas Cloud.');
}

/**
 * Resolves lightweight stream info for an audio key from MongoDB (zero bulk downloads).
 */
export async function fetchAudioFromFirestoreChunks(
  audioKey: string
): Promise<{ dataUrl: string; updatedAt: string } | null> {
  try {
    const res = await fetch(`/api/audio/${encodeURIComponent(audioKey)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const updatedAt = data.updatedAt || new Date().toISOString();
    const streamUrl = data.streamUrl || buildAudioStreamUrl(data.key || audioKey, updatedAt);
    return { dataUrl: streamUrl, updatedAt };
  } catch (err) {
    console.warn(`Could not fetch audio metadata ${audioKey} from MongoDB:`, err);
    return null;
  }
}

/**
 * Deletes audio from MongoDB Atlas cloud.
 */
export async function deleteAudioFromFirestoreChunks(audioKey: string): Promise<void> {
  try {
    audioMetaFetchedAt = 0;
    await fetch(`/api/audio/${encodeURIComponent(audioKey)}`, {
      method: 'DELETE',
    });
  } catch (err) {
    console.warn(`Could not delete audio ${audioKey} from MongoDB:`, err);
  }
}

/**
 * Applies resolved lightweight stream URL into in-memory schedule.
 */
function applyAudioUrlToSchedule(
  schedule: FeederSchedule,
  slot: string,
  url: string,
  lang: AudioLanguage = 'id'
) {
  const normSlot = slot.replace(/^slot_/, '');
  if (lang === 'en') {
    if (normSlot === 'pre_open') schedule.audioPreOpenEnUrl = url;
    else if (normSlot === 'gate_open') schedule.audioGateOpenEnUrl = url;
    else if (normSlot === 'closing') {
      schedule.audioClosingEnUrl = url;
      schedule.audioEnUrl = url;
    } else {
      schedule.audioEnUrl = url;
    }
  } else {
    if (normSlot === 'pre_open') schedule.audioPreOpenUrl = url;
    else if (normSlot === 'gate_open') schedule.audioGateOpenUrl = url;
    else if (normSlot === 'closing') {
      schedule.audioClosingUrl = url;
      schedule.audioUrl = url;
    } else {
      schedule.audioUrl = url;
    }
  }

  if (normSlot.startsWith('custom_') || schedule.customAudioAlerts) {
    const alertId = normSlot.replace(/^custom_/, '');
    const found = (schedule.customAudioAlerts || []).find((a) => a.id === alertId || `custom_${a.id}` === normSlot);
    if (found) {
      if (lang === 'en') found.audioEnUrl = url;
      else found.audioUrl = url;
    }
  }

  const idx = inMemorySchedules.findIndex((s) => s.id === schedule.id);
  if (idx !== -1) {
    inMemorySchedules[idx] = { ...schedule };
  }
}

/**
 * Retained for API compatibility: no longer pre-downloads binaries into browser RAM or IndexedDB.
 * Audio now streams directly from MongoDB on demand via /api/audio/stream/:key.
 */
export async function syncMissingAudiosFromFirestore(_schedules: FeederSchedule[]): Promise<boolean> {
  return false;
}

/**
 * Strips legacy placeholder mp3 audio attachments.
 */
export function sanitizeScheduleAudio(s: FeederSchedule): FeederSchedule {
  const cleaned: FeederSchedule = { ...s };

  const isLegacyOrAsset = (url?: string, fileName?: string) => {
    return (
      (fileName && (fileName.includes('PRIORITAS') || fileName.includes('FEEDER'))) ||
      (url && (url.includes('PRIORITAS') || url.includes('/assets/aistudio/')))
    );
  };

  if (isLegacyOrAsset(cleaned.audioPreOpenUrl, cleaned.audioPreOpenFileName)) {
    cleaned.audioPreOpenUrl = '';
    cleaned.audioPreOpenFileName = undefined;
  }
  if (isLegacyOrAsset(cleaned.audioGateOpenUrl, cleaned.audioGateOpenFileName)) {
    cleaned.audioGateOpenUrl = '';
    cleaned.audioGateOpenFileName = undefined;
  }
  if (isLegacyOrAsset(cleaned.audioClosingUrl, cleaned.audioClosingFileName)) {
    cleaned.audioClosingUrl = '';
    cleaned.audioClosingFileName = undefined;
  }
  if (isLegacyOrAsset(cleaned.audioUrl, cleaned.audioFileName)) {
    cleaned.audioUrl = '';
    cleaned.audioFileName = undefined;
  }

  if (Array.isArray(cleaned.customAudioAlerts)) {
    cleaned.customAudioAlerts = cleaned.customAudioAlerts.filter((ca) => {
      if (ca.id === 'custom_gate_open_2m') return false;
      if (isLegacyOrAsset(ca.audioUrl, ca.audioFileName)) return false;
      return true;
    });
  }

  return cleaned;
}

/**
 * Loads schedules from MongoDB Atlas (already includes lightweight /api/audio/stream/... links).
 */
async function fetchSchedulesFromBackend(): Promise<FeederSchedule[]> {
  const res = await fetch('/api/schedules');
  if (!res.ok) {
    throw new Error(`Failed to fetch schedules: ${res.statusText}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data.map(sanitizeScheduleAudio) : [];
}

/**
 * Subscribes to real-time updates of train schedules from MongoDB Atlas with periodic polling.
 */
export function subscribeSchedules(
  onData: (schedules: FeederSchedule[]) => void,
  onError?: (err: Error) => void
): () => void {
  subscribers.add(onData);

  if (hasFetchedSchedulesFromDb) {
    onData(inMemorySchedules.map((s) => ({ ...s })));
  }

  let isMounted = true;

  const pullSchedules = async () => {
    try {
      const raw = await fetchSchedulesFromBackend();
      if (!isMounted) return;

      if (raw.length === 0) {
        await seedDefaultSchedules();
        return;
      }

      // Sort by departureTime ascending
      raw.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));

      hasFetchedSchedulesFromDb = true;
      inMemorySchedules = raw;
      notifySubscribers();
    } catch (err: any) {
      if (!isMounted) return;
      console.warn('MongoDB schedules fetch note:', err.message);
      if (onError) onError(err);
    }
  };

  // Initial pull
  pullSchedules();

  // Poll every 5 seconds for cross-device synchronization (payload is ~20KB with zero base64)
  const interval = setInterval(pullSchedules, 5000);

  return () => {
    isMounted = false;
    clearInterval(interval);
    subscribers.delete(onData);
  };
}

/**
 * Seeds all 31 official schedules into MongoDB Atlas.
 */
export async function seedDefaultSchedules(): Promise<void> {
  await purgeLegacyIndexedDB();

  const res = await fetch('/api/schedules/reset', {
    method: 'POST',
  });
  if (!res.ok) {
    throw new Error('Failed to reset schedules on MongoDB');
  }

  const raw = await fetchSchedulesFromBackend();
  raw.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));
  inMemorySchedules = raw;
  notifySubscribers();
}

/**
 * Completely clears all uploaded/attached audio files from all schedules & DB.
 */
export async function clearAllAudiosFromAllSchedules(): Promise<void> {
  await purgeLegacyIndexedDB();
  audioMetaCache.clear();
  audioMetaFetchedAt = 0;

  inMemorySchedules = inMemorySchedules.map((s) => ({
    ...s,
    audioUrl: '',
    audioFileName: undefined,
    audioPreOpenUrl: '',
    audioPreOpenFileName: undefined,
    audioGateOpenUrl: '',
    audioGateOpenFileName: undefined,
    audioClosingUrl: '',
    audioClosingFileName: undefined,
    audioEnUrl: '',
    audioEnFileName: undefined,
    audioPreOpenEnUrl: '',
    audioPreOpenEnFileName: undefined,
    audioGateOpenEnUrl: '',
    audioGateOpenEnFileName: undefined,
    audioClosingEnUrl: '',
    audioClosingEnFileName: undefined,
    customAudioAlerts: [],
  }));
  notifySubscribers();

  inMemorySettings = {
    ...inMemorySettings,
    universalPreOpenUrl: '',
    universalPreOpenFileName: undefined,
    universalPreOpenEnUrl: '',
    universalPreOpenEnFileName: undefined,
  };
  notifySettingsSubscribers();

  try {
    await fetch('/api/schedules/clear-audios', { method: 'POST' });
  } catch (err) {
    console.warn('Could not call /api/schedules/clear-audios:', err);
  }
}

/**
 * Adds a new schedule.
 */
export async function createSchedule(
  data: Omit<FeederSchedule, 'id' | 'tripIndex' | 'feederArrivalTime' | 'feederDurationMin'>
): Promise<string> {
  const newId = `schedule_${Date.now()}`;
  const feederArrivalTime = addMinutesToTime(data.departureTime, 18);
  const feederDurationMin = 18;
  const transitDurationMin = calculateDurationMinutes(feederArrivalTime, data.whooshDepartureTime);

  const payload: FeederSchedule = {
    id: newId,
    tripIndex: 999,
    departureTime: data.departureTime,
    feederTrainNo: data.feederTrainNo,
    whooshTrainNo: data.whooshTrainNo,
    origin: data.origin || 'Bandung',
    destination: data.destination || 'Padalarang',
    whooshDestination: data.whooshDestination || 'Halim (Jakarta)',
    feederDurationMin,
    feederArrivalTime,
    whooshDepartureTime: data.whooshDepartureTime,
    transitDurationMin: Math.max(0, transitDurationMin),
    platform: data.platform || 'Jalur 5',
    isActive: data.isActive !== false,
    updatedAt: new Date().toISOString(),
  };

  inMemorySchedules.push(payload);
  notifySubscribers();

  await fetch(`/api/schedules/${newId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  return newId;
}

/**
 * Updates an existing schedule in MongoDB Atlas.
 */
export async function updateSchedule(
  id: string,
  updates: Partial<FeederSchedule>
): Promise<void> {
  const computedUpdates: Partial<FeederSchedule> = {
    ...updates,
    updatedAt: new Date().toISOString(),
  };

  if (updates.departureTime) {
    computedUpdates.feederArrivalTime = addMinutesToTime(updates.departureTime, 18);
    if (updates.whooshDepartureTime) {
      computedUpdates.transitDurationMin = calculateDurationMinutes(
        computedUpdates.feederArrivalTime,
        updates.whooshDepartureTime
      );
    }
  }

  const idx = inMemorySchedules.findIndex((s) => s.id === id);
  if (idx !== -1) {
    inMemorySchedules[idx] = {
      ...inMemorySchedules[idx],
      ...computedUpdates,
    };
    notifySubscribers();
  }

  await fetch(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(computedUpdates),
  });
}

/**
 * Deletes a schedule.
 */
export async function deleteSchedule(id: string): Promise<void> {
  inMemorySchedules = inMemorySchedules.filter((s) => s.id !== id);
  notifySubscribers();

  await fetch(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/**
 * Attaches a custom MP3 audio announcement to a schedule for a specific event slot and language (ID/EN).
 * Stores binary/dataUrl ONLY in MongoDB `audio_files` and keeps lightweight stream URLs in memory.
 */
export async function saveScheduleAudio(
  id: string,
  whooshTrainNo: string,
  audioBase64OrStreamUrl: string,
  slot: AudioSlot = 'closing',
  _durationSec?: number,
  lang: AudioLanguage = 'id',
  onProgress?: (percent: number, stepText: string) => void
): Promise<FeederSchedule | null> {
  const cleanNo = whooshTrainNo.replace(/[^a-zA-Z0-9]/g, '_');
  const now = new Date().toISOString();
  const effectiveSlotKey = lang === 'en' ? `${slot}_en` : slot;
  const primaryKey = `${id}_${effectiveSlotKey}`;
  const fileName =
    lang === 'en'
      ? (slot === 'pre_open' ? `${cleanNo}_2min_sebelum_buka_en.mp3` : slot === 'gate_open' ? `${cleanNo}_gate_in_dibuka_en.mp3` : `${cleanNo}_panggilan_terakhir_en.mp3`)
      : (slot === 'pre_open' ? `${cleanNo}_2min_sebelum_buka.mp3` : slot === 'gate_open' ? `${cleanNo}_gate_in_dibuka.mp3` : `${cleanNo}_panggilan_terakhir.mp3`);

  let resolvedStreamUrl = audioBase64OrStreamUrl;

  if (isDataUrl(audioBase64OrStreamUrl)) {
    onProgress?.(25, 'Mengunggah audio ke MongoDB Atlas Cloud...');
    const uploadRes = await uploadAudioToMongo(
      {
        key: primaryKey,
        scheduleId: id,
        slot: effectiveSlotKey,
        lang,
        fileName,
        dataUrl: audioBase64OrStreamUrl,
      },
      onProgress
    );

    const versionTs = uploadRes?.updatedAt || now;
    resolvedStreamUrl = uploadRes?.streamUrl || buildAudioStreamUrl(primaryKey, versionTs);

    if (cleanNo && cleanNo !== id) {
      await uploadAudioToMongo({
        key: `${cleanNo}_${effectiveSlotKey}`,
        scheduleId: id,
        slot: effectiveSlotKey,
        lang,
        fileName,
        dataUrl: '',
        aliasFor: primaryKey,
      }).catch(() => {});
    }
  } else {
    onProgress?.(60, 'Memperbarui metadata audio...');
  }

  const updates: Partial<FeederSchedule> = {
    updatedAt: now,
  };

  if (lang === 'en') {
    if (slot === 'pre_open') {
      updates.audioPreOpenEnUrl = resolvedStreamUrl;
      updates.audioPreOpenEnFileName = fileName;
    } else if (slot === 'gate_open') {
      updates.audioGateOpenEnUrl = resolvedStreamUrl;
      updates.audioGateOpenEnFileName = fileName;
    } else if (slot === 'closing') {
      updates.audioClosingEnUrl = resolvedStreamUrl;
      updates.audioClosingEnFileName = fileName;
    } else {
      updates.audioEnUrl = resolvedStreamUrl;
      updates.audioEnFileName = fileName;
    }
  } else {
    if (slot === 'pre_open') {
      updates.audioPreOpenUrl = resolvedStreamUrl;
      updates.audioPreOpenFileName = fileName;
    } else if (slot === 'gate_open') {
      updates.audioGateOpenUrl = resolvedStreamUrl;
      updates.audioGateOpenFileName = fileName;
    } else if (slot === 'closing') {
      updates.audioClosingUrl = resolvedStreamUrl;
      updates.audioClosingFileName = fileName;
    } else {
      updates.audioUrl = resolvedStreamUrl;
      updates.audioFileName = fileName;
    }
  }

  let updatedSchedule: FeederSchedule | null = null;
  const idx = inMemorySchedules.findIndex((s) => s.id === id || s.whooshTrainNo === whooshTrainNo);
  if (idx !== -1) {
    inMemorySchedules[idx] = {
      ...inMemorySchedules[idx],
      ...updates,
    };
    updatedSchedule = inMemorySchedules[idx];
  }
  notifySubscribers();

  onProgress?.(92, 'Memperbarui dokumen jadwal di MongoDB Atlas...');

  // Save only lightweight metadata to schedule document
  try {
    const mongoScheduleUpdates: any = {
      updatedAt: now,
    };

    if (lang === 'en') {
      if (slot === 'pre_open') {
        mongoScheduleUpdates.audioPreOpenEnFileName = fileName;
        mongoScheduleUpdates.audioPreOpenEnUrl = '';
      } else if (slot === 'gate_open') {
        mongoScheduleUpdates.audioGateOpenEnFileName = fileName;
        mongoScheduleUpdates.audioGateOpenEnUrl = '';
      } else if (slot === 'closing') {
        mongoScheduleUpdates.audioClosingEnFileName = fileName;
        mongoScheduleUpdates.audioClosingEnUrl = '';
      } else {
        mongoScheduleUpdates.audioEnFileName = fileName;
        mongoScheduleUpdates.audioEnUrl = '';
      }
    } else {
      if (slot === 'pre_open') {
        mongoScheduleUpdates.audioPreOpenFileName = fileName;
        mongoScheduleUpdates.audioPreOpenUrl = '';
      } else if (slot === 'gate_open') {
        mongoScheduleUpdates.audioGateOpenFileName = fileName;
        mongoScheduleUpdates.audioGateOpenUrl = '';
      } else if (slot === 'closing') {
        mongoScheduleUpdates.audioClosingFileName = fileName;
        mongoScheduleUpdates.audioClosingUrl = '';
      } else {
        mongoScheduleUpdates.audioFileName = fileName;
        mongoScheduleUpdates.audioUrl = '';
      }
    }

    await fetch(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mongoScheduleUpdates),
    });
  } catch (err) {
    console.warn('Could not update schedule in MongoDB:', err);
  }

  onProgress?.(100, 'Audio berhasil disimpan ke MongoDB Atlas!');
  return updatedSchedule;
}

/**
 * Removes custom audio announcement from a schedule for a specific event slot and language.
 */
export async function deleteScheduleAudio(
  id: string,
  slot: AudioSlot = 'closing',
  whooshTrainNo?: string,
  lang: AudioLanguage = 'id'
): Promise<FeederSchedule | null> {
  const targetSchedule = inMemorySchedules.find((s) => s.id === id);
  const trainNo = whooshTrainNo || targetSchedule?.whooshTrainNo || '';
  const cleanNo = trainNo.replace(/[^a-zA-Z0-9]/g, '_');
  const effectiveSlotKey = lang === 'en' ? `${slot}_en` : slot;

  const updates: Partial<FeederSchedule> = {
    updatedAt: new Date().toISOString(),
  };

  if (lang === 'en') {
    if (slot === 'pre_open') {
      updates.audioPreOpenEnUrl = '';
      updates.audioPreOpenEnFileName = undefined;
    } else if (slot === 'gate_open') {
      updates.audioGateOpenEnUrl = '';
      updates.audioGateOpenEnFileName = undefined;
    } else if (slot === 'closing') {
      updates.audioClosingEnUrl = '';
      updates.audioClosingEnFileName = undefined;
      updates.audioEnUrl = '';
      updates.audioEnFileName = undefined;
    } else {
      updates.audioEnUrl = '';
      updates.audioEnFileName = undefined;
    }
  } else {
    if (slot === 'pre_open') {
      updates.audioPreOpenUrl = '';
      updates.audioPreOpenFileName = undefined;
    } else if (slot === 'gate_open') {
      updates.audioGateOpenUrl = '';
      updates.audioGateOpenFileName = undefined;
    } else if (slot === 'closing') {
      updates.audioClosingUrl = '';
      updates.audioClosingFileName = undefined;
      updates.audioUrl = '';
      updates.audioFileName = undefined;
    } else {
      updates.audioUrl = '';
      updates.audioFileName = undefined;
    }
  }

  let updatedSchedule: FeederSchedule | null = null;
  const idx = inMemorySchedules.findIndex((s) => s.id === id || (cleanNo && s.whooshTrainNo === trainNo));
  if (idx !== -1) {
    inMemorySchedules[idx] = {
      ...inMemorySchedules[idx],
      ...updates,
    };
    updatedSchedule = inMemorySchedules[idx];
  }
  notifySubscribers();

  try {
    await deleteAudioFromFirestoreChunks(`${id}_${effectiveSlotKey}`);
    if (cleanNo) {
      await deleteAudioFromFirestoreChunks(`${cleanNo}_${effectiveSlotKey}`);
    }
  } catch (audioErr) {
    console.warn('Error deleting from MongoDB:', audioErr);
  }

  try {
    const mongoUpdates: any = {
      updatedAt: new Date().toISOString(),
    };
    if (lang === 'en') {
      if (slot === 'pre_open') {
        mongoUpdates.audioPreOpenEnUrl = '';
        mongoUpdates.audioPreOpenEnFileName = '';
      } else if (slot === 'gate_open') {
        mongoUpdates.audioGateOpenEnUrl = '';
        mongoUpdates.audioGateOpenEnFileName = '';
      } else if (slot === 'closing') {
        mongoUpdates.audioClosingEnUrl = '';
        mongoUpdates.audioClosingEnFileName = '';
        mongoUpdates.audioEnUrl = '';
        mongoUpdates.audioEnFileName = '';
      } else {
        mongoUpdates.audioEnUrl = '';
        mongoUpdates.audioEnFileName = '';
      }
    } else {
      if (slot === 'pre_open') {
        mongoUpdates.audioPreOpenUrl = '';
        mongoUpdates.audioPreOpenFileName = '';
      } else if (slot === 'gate_open') {
        mongoUpdates.audioGateOpenUrl = '';
        mongoUpdates.audioGateOpenFileName = '';
      } else if (slot === 'closing') {
        mongoUpdates.audioClosingUrl = '';
        mongoUpdates.audioClosingFileName = '';
        mongoUpdates.audioUrl = '';
        mongoUpdates.audioFileName = '';
      } else {
        mongoUpdates.audioUrl = '';
        mongoUpdates.audioFileName = '';
      }
    }
    await fetch(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mongoUpdates),
    });
  } catch (err) {
    console.warn('MongoDB deleteScheduleAudio warning:', err);
  }

  return updatedSchedule;
}

/**
 * Resolves lightweight HTTP stream URL for audio directly from DB metadata (no base64 download into RAM).
 */
export async function getOrFetchAudioUrl(
  schedule: FeederSchedule,
  slot: AudioSlot | string,
  lang: AudioLanguage = 'id'
): Promise<string | null> {
  const normSlot = slot.replace(/^slot_/, '');
  const effectiveSlotKey = lang === 'en' ? `${normSlot}_en` : normSlot;

  // 1. Check in-memory schedule stream URL first (already populated by GET /api/schedules)
  if (lang === 'en') {
    if (normSlot === 'pre_open' && schedule.audioPreOpenEnUrl) return schedule.audioPreOpenEnUrl;
    if (normSlot === 'gate_open' && schedule.audioGateOpenEnUrl) return schedule.audioGateOpenEnUrl;
    if (normSlot === 'closing' && (schedule.audioClosingEnUrl || schedule.audioEnUrl)) {
      return schedule.audioClosingEnUrl || schedule.audioEnUrl || null;
    }
    if (normSlot === 'default' && schedule.audioEnUrl) return schedule.audioEnUrl;
  } else {
    if (normSlot === 'pre_open' && schedule.audioPreOpenUrl) return schedule.audioPreOpenUrl;
    if (normSlot === 'gate_open' && schedule.audioGateOpenUrl) return schedule.audioGateOpenUrl;
    if (normSlot === 'closing' && (schedule.audioClosingUrl || schedule.audioUrl)) {
      return schedule.audioClosingUrl || schedule.audioUrl || null;
    }
    if (normSlot === 'default' && schedule.audioUrl) return schedule.audioUrl;
  }

  // Check custom alerts on schedule
  if (normSlot.startsWith('custom_') || schedule.customAudioAlerts) {
    const alertId = normSlot.replace(/^custom_/, '');
    const found = (schedule.customAudioAlerts || []).find((a) => a.id === alertId || `custom_${a.id}` === normSlot);
    if (found) {
      const customUrl = lang === 'en' ? found.audioEnUrl : found.audioUrl;
      if (customUrl) return customUrl;
    }
  }

  // 2. Check lightweight audio metadata from MongoDB (/api/audio)
  const cleanNo = schedule.whooshTrainNo.replace(/[^a-zA-Z0-9]/g, '_');
  const candidateKeys = [
    `${schedule.id}_${effectiveSlotKey}`,
    `${cleanNo}_${effectiveSlotKey}`,
    `global_${effectiveSlotKey}`,
  ];
  if (normSlot === 'pre_open') {
    candidateKeys.push(lang === 'en' ? 'universal_pre_open_en' : 'universal_pre_open');
  }

  const metaMap = await refreshAudioMetaCache();
  for (const candidateKey of candidateKeys) {
    const entry = metaMap.get(candidateKey);
    if (entry) {
      const targetKey = entry.aliasFor && metaMap.has(entry.aliasFor) ? entry.aliasFor : entry.key;
      const targetMeta = metaMap.get(targetKey) || entry;
      const streamUrl = buildAudioStreamUrl(targetKey, targetMeta.updatedAt);
      applyAudioUrlToSchedule(schedule, normSlot, streamUrl, lang);
      return streamUrl;
    }
  }

  return null;
}

/**
 * Saves or updates a custom MP3 audio alert configuration for a specific schedule.
 */
export async function saveScheduleCustomAudioAlert(
  scheduleId: string,
  alert: CustomAudioAlert,
  whooshTrainNo?: string,
  _lang: AudioLanguage = 'id',
  onProgress?: (percent: number, stepText: string) => void
): Promise<FeederSchedule | null> {
  const targetSchedule = inMemorySchedules.find((s) => s.id === scheduleId);
  const now = new Date().toISOString();

  onProgress?.(20, 'Mengunggah audio kustom ke MongoDB Atlas...');

  let resolvedAudioUrl = alert.audioUrl;
  let resolvedAudioEnUrl = alert.audioEnUrl;

  if (alert.audioUrl && isDataUrl(alert.audioUrl)) {
    const key = `${scheduleId}_custom_${alert.id}`;
    const res = await uploadAudioToMongo(
      {
        key,
        scheduleId,
        slot: `custom_${alert.id}`,
        lang: 'id',
        fileName: alert.audioFileName,
        dataUrl: alert.audioUrl,
      },
      onProgress
    );
    resolvedAudioUrl = res?.streamUrl || buildAudioStreamUrl(key, res?.updatedAt || now);
  } else if (alert.audioUrl === undefined && !alert.audioFileName) {
    // Delete ID audio if explicitly cleared
    await deleteAudioFromFirestoreChunks(`${scheduleId}_custom_${alert.id}`).catch(() => {});
  }

  if (alert.audioEnUrl && isDataUrl(alert.audioEnUrl)) {
    const key = `${scheduleId}_custom_${alert.id}_en`;
    const res = await uploadAudioToMongo(
      {
        key,
        scheduleId,
        slot: `custom_${alert.id}_en`,
        lang: 'en',
        fileName: alert.audioEnFileName,
        dataUrl: alert.audioEnUrl,
      },
      onProgress
    );
    resolvedAudioEnUrl = res?.streamUrl || buildAudioStreamUrl(key, res?.updatedAt || now);
  } else if (alert.audioEnUrl === undefined && !alert.audioEnFileName) {
    // Delete EN audio if explicitly cleared
    await deleteAudioFromFirestoreChunks(`${scheduleId}_custom_${alert.id}_en`).catch(() => {});
  }

  onProgress?.(92, 'Memperbarui pemicu audio jadwal kereta...');

  const currentAlerts = targetSchedule?.customAudioAlerts ? [...targetSchedule.customAudioAlerts] : [];
  const existingIdx = currentAlerts.findIndex((a) => a.id === alert.id);

  const newAlertRecord: CustomAudioAlert = {
    ...alert,
    audioUrl: resolvedAudioUrl,
    audioEnUrl: resolvedAudioEnUrl,
    enabled: alert.enabled !== false,
    createdAt: alert.createdAt || now,
  };

  if (existingIdx >= 0) {
    currentAlerts[existingIdx] = newAlertRecord;
  } else {
    currentAlerts.push(newAlertRecord);
  }

  let updatedSchedule: FeederSchedule | null = null;
  const idx = inMemorySchedules.findIndex((s) => s.id === scheduleId || (whooshTrainNo && s.whooshTrainNo === whooshTrainNo));
  if (idx !== -1) {
    inMemorySchedules[idx] = {
      ...inMemorySchedules[idx],
      customAudioAlerts: currentAlerts,
      updatedAt: now,
    };
    updatedSchedule = inMemorySchedules[idx];
  }
  notifySubscribers();

  try {
    const lightweightAlerts = currentAlerts.map(({ audioUrl: _a, audioEnUrl: _b, ...rest }) => ({
      ...rest,
      audioUrl: '',
      audioEnUrl: '',
    }));
    await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAudioAlerts: lightweightAlerts,
        updatedAt: now,
      }),
    });
  } catch (err) {
    console.warn('MongoDB saveScheduleCustomAudioAlert warning:', err);
  }

  onProgress?.(100, 'Audio kustom berhasil disimpan!');
  return updatedSchedule;
}

/**
 * Deletes a custom audio alert from a schedule.
 */
export async function deleteScheduleCustomAudioAlert(
  scheduleId: string,
  alertId: string,
  _whooshTrainNo?: string
): Promise<FeederSchedule | null> {
  const targetSchedule = inMemorySchedules.find((s) => s.id === scheduleId);
  const now = new Date().toISOString();

  const currentAlerts = (targetSchedule?.customAudioAlerts || []).filter((a) => a.id !== alertId);

  let updatedSchedule: FeederSchedule | null = null;
  const idx = inMemorySchedules.findIndex((s) => s.id === scheduleId);
  if (idx !== -1) {
    inMemorySchedules[idx] = {
      ...inMemorySchedules[idx],
      customAudioAlerts: currentAlerts,
      updatedAt: now,
    };
    updatedSchedule = inMemorySchedules[idx];
  }
  notifySubscribers();

  try {
    await deleteAudioFromFirestoreChunks(`${scheduleId}_custom_${alertId}`);
    await deleteAudioFromFirestoreChunks(`${scheduleId}_custom_${alertId}_en`);
  } catch (e) {
    console.warn('MongoDB delete audio error:', e);
  }

  try {
    const lightweightAlerts = currentAlerts.map(({ audioUrl: _a, audioEnUrl: _b, ...rest }) => ({
      ...rest,
      audioUrl: '',
      audioEnUrl: '',
    }));
    await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAudioAlerts: lightweightAlerts,
        updatedAt: now,
      }),
    });
  } catch (err) {
    console.warn('MongoDB deleteScheduleCustomAudioAlert error:', err);
  }

  return updatedSchedule;
}

/**
 * Applies a custom MP3 audio alert template to ALL schedules.
 */
export async function applyCustomAlertToAllSchedules(
  alertTemplate: Omit<CustomAudioAlert, 'id'>,
  audioDataUrlOrStreamUrl: string,
  lang: AudioLanguage = 'id',
  onProgress?: (percent: number, stepText: string) => void
): Promise<void> {
  const now = new Date().toISOString();
  const alertId = `custom_${alertTemplate.relativeTo}_${alertTemplate.offsetMinutes}m`;
  const slotKey = lang === 'en' ? `custom_${alertId}_en` : `custom_${alertId}`;
  const globalAudioKey = `global_${slotKey}`;

  let resolvedStreamUrl = audioDataUrlOrStreamUrl;
  if (isDataUrl(audioDataUrlOrStreamUrl)) {
    const uploadRes = await uploadAudioToMongo(
      {
        key: globalAudioKey,
        scheduleId: 'global',
        slot: slotKey,
        lang,
        fileName: `${alertTemplate.offsetMinutes}m_sebelum_${alertTemplate.relativeTo}.mp3`,
        dataUrl: audioDataUrlOrStreamUrl,
      },
      onProgress
    );
    resolvedStreamUrl = uploadRes?.streamUrl || buildAudioStreamUrl(globalAudioKey, uploadRes?.updatedAt || now);
  }

  onProgress?.(90, 'Menyinkronkan ke 31 jadwal KA Feeder di MongoDB Atlas...');

  for (const s of inMemorySchedules) {
    const alerts = s.customAudioAlerts ? [...s.customAudioAlerts] : [];
    const cleanNo = s.whooshTrainNo.replace(/[^a-zA-Z0-9]/g, '_');
    const existingIdx = alerts.findIndex((a) => a.id === alertId);

    const prevAlert = existingIdx >= 0 ? alerts[existingIdx] : null;
    const alertItem: CustomAudioAlert = {
      ...alertTemplate,
      id: alertId,
      audioUrl: lang === 'en' ? (prevAlert?.audioUrl || undefined) : resolvedStreamUrl,
      audioFileName: lang === 'en' ? prevAlert?.audioFileName : `${cleanNo}_${alertTemplate.offsetMinutes}m_sebelum_${alertTemplate.relativeTo}.mp3`,
      audioEnUrl: lang === 'en' ? resolvedStreamUrl : prevAlert?.audioEnUrl,
      audioEnFileName: lang === 'en' ? `${cleanNo}_${alertTemplate.offsetMinutes}m_sebelum_${alertTemplate.relativeTo}_en.mp3` : prevAlert?.audioEnFileName,
      enabled: true,
      createdAt: prevAlert?.createdAt || now,
    };

    if (existingIdx >= 0) {
      alerts[existingIdx] = alertItem;
    } else {
      alerts.push(alertItem);
    }

    s.customAudioAlerts = alerts;
    s.updatedAt = now;

    uploadAudioToMongo({
      key: `${s.id}_${slotKey}`,
      scheduleId: s.id,
      slot: slotKey,
      lang,
      fileName: lang === 'en' ? alertItem.audioEnFileName : alertItem.audioFileName,
      dataUrl: '',
      aliasFor: globalAudioKey,
    }).catch(() => {});

    const lightweightAlerts = alerts.map(({ audioUrl: _a, audioEnUrl: _b, ...rest }) => ({
      ...rest,
      audioUrl: '',
      audioEnUrl: '',
    }));

    fetch(`/api/schedules/${encodeURIComponent(s.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAudioAlerts: lightweightAlerts,
        updatedAt: now,
      }),
    }).catch(() => {});
  }

  notifySubscribers();
  onProgress?.(100, 'Selesai! Audio kustom diterapkan ke 31 jadwal di MongoDB Atlas.');
}

async function fetchAndSyncAppSettings(): Promise<AppSettings> {
  if (settingsMutationsInFlight > 0) {
    return { ...inMemorySettings };
  }
  if (settingsFetchInFlight) {
    return settingsFetchInFlight;
  }

  const requestAccountId = activeSoundAccountId || DEFAULT_SOUND_ACCOUNT_ID;
  const requestGen = settingsAccountGeneration;
  const requestMutationGen = settingsMutationGeneration;

  settingsFetchInFlight = (async () => {
    const res = await fetch(
      `/api/settings?accountId=${encodeURIComponent(requestAccountId)}`,
      { cache: 'no-store', credentials: 'include' }
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();

    // Ignore stale response if active sound account switched OR a write/upload occurred mid-request
    if (
      requestGen !== settingsAccountGeneration ||
      requestMutationGen !== settingsMutationGeneration ||
      settingsMutationsInFlight > 0
    ) {
      return { ...inMemorySettings };
    }

    const resolvedAccountId =
      typeof data.soundAccountId === 'string' && data.soundAccountId.trim()
        ? data.soundAccountId.trim()
        : DEFAULT_SOUND_ACCOUNT_ID;

    if (resolvedAccountId !== activeSoundAccountId) {
      activeSoundAccountId = resolvedAccountId;
      try {
        localStorage.setItem(ACTIVE_SOUND_ACCOUNT_STORAGE_KEY, resolvedAccountId);
      } catch {
        // ignore
      }
    }

    const serverSupportsBgm = 'bgmTracks' in data && Array.isArray(data.bgmTracks);
    let resolvedBgmTracks: BgmTrackItem[] = [];

    if (serverSupportsBgm) {
      resolvedBgmTracks = data.bgmTracks
        .filter((t: any) => t && typeof t.audioKey === 'string' && t.audioKey.trim())
        .map((t: any, idx: number) => ({
          id: String(t.id || t.audioKey),
          audioKey: String(t.audioKey).trim(),
          fileName: String(t.fileName || `${t.audioKey}.mp3`),
          streamUrl:
            typeof t.streamUrl === 'string' && t.streamUrl.trim()
              ? t.streamUrl.trim()
              : buildAudioStreamUrl(String(t.audioKey).trim(), t.updatedAt),
          durationSec:
            typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) && t.durationSec > 0
              ? t.durationSec
              : undefined,
          order: typeof t.order === 'number' ? t.order : idx,
          enabled: t.enabled !== false,
          updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : undefined,
        }));
    } else {
      // Fallback if backend hasn't been restarted with new /api/settings BGM fields yet:
      // never wipe locally known tracks, and also recover any uploaded bgm_* files from /api/audio
      const localTracks = Array.isArray(inMemorySettings.bgmTracks) ? inMemorySettings.bgmTracks : [];
      const localByKey = new Map<string, BgmTrackItem>();
      for (const t of localTracks) {
        if (t?.audioKey) localByKey.set(t.audioKey, t);
      }
      const metaMap = await refreshAudioMetaCache(false);
      // Re-check mutation generation after async audio meta fetch
      if (
        requestGen !== settingsAccountGeneration ||
        requestMutationGen !== settingsMutationGeneration ||
        settingsMutationsInFlight > 0
      ) {
        return { ...inMemorySettings };
      }
      const seenKeys = new Set<string>();
      for (const t of localTracks) {
        if (!t?.audioKey || seenKeys.has(t.audioKey)) continue;
        seenKeys.add(t.audioKey);
        resolvedBgmTracks.push({ ...t, order: resolvedBgmTracks.length });
      }
      for (const entry of metaMap.values()) {
        if (!entry.key || !entry.key.startsWith('bgm_') || seenKeys.has(entry.key)) continue;
        seenKeys.add(entry.key);
        const prev = localByKey.get(entry.key);
        resolvedBgmTracks.push({
          id: prev?.id || entry.key,
          audioKey: entry.key,
          fileName: prev?.fileName || entry.fileName || `${entry.key}.mp3`,
          streamUrl: buildAudioStreamUrl(entry.key, entry.updatedAt),
          ...(prev?.durationSec ? { durationSec: prev.durationSec } : {}),
          order: resolvedBgmTracks.length,
          enabled: prev ? prev.enabled !== false : true,
          updatedAt: entry.updatedAt || prev?.updatedAt,
        });
      }
    }

    inMemorySettings = {
      gateAnimationEnabled: data.gateAnimationEnabled === true,
      masterVolume:
        typeof data.masterVolume === 'number' && Number.isFinite(data.masterVolume)
          ? Math.max(0.1, Math.min(1, data.masterVolume))
          : 0.35,
      bgmVolume:
        typeof data.bgmVolume === 'number' && Number.isFinite(data.bgmVolume)
          ? Math.max(0.05, Math.min(1, data.bgmVolume))
          : inMemorySettings.bgmVolume ?? 0.25,
      bgmEnabled:
        typeof data.bgmEnabled === 'boolean'
          ? data.bgmEnabled
          : inMemorySettings.bgmEnabled === true,
      bgmScheduleMode:
        data.bgmScheduleMode === 'time_ranges' || data.bgmScheduleMode === 'all_day'
          ? data.bgmScheduleMode
          : inMemorySettings.bgmScheduleMode || 'all_day',
      bgmTimeRanges: Array.isArray(data.bgmTimeRanges)
        ? data.bgmTimeRanges
        : inMemorySettings.bgmTimeRanges || [],
      bgmTracks: resolvedBgmTracks,
      bgmFadeOutMs:
        typeof data.bgmFadeOutMs === 'number' && Number.isFinite(data.bgmFadeOutMs)
          ? Math.max(200, Math.min(5000, Math.round(data.bgmFadeOutMs)))
          : inMemorySettings.bgmFadeOutMs ?? 1200,
      bgmFadeInMs:
        typeof data.bgmFadeInMs === 'number' && Number.isFinite(data.bgmFadeInMs)
          ? Math.max(200, Math.min(6000, Math.round(data.bgmFadeInMs)))
          : inMemorySettings.bgmFadeInMs ?? 1500,
      bgmResumeDelayMs:
        typeof data.bgmResumeDelayMs === 'number' && Number.isFinite(data.bgmResumeDelayMs)
          ? Math.max(0, Math.min(5000, Math.round(data.bgmResumeDelayMs)))
          : inMemorySettings.bgmResumeDelayMs ?? 500,
      bgmShuffle:
        typeof data.bgmShuffle === 'boolean'
          ? data.bgmShuffle
          : inMemorySettings.bgmShuffle === true,
      chimeVolumePercent:
        typeof data.chimeVolumePercent === 'number' && Number.isFinite(data.chimeVolumePercent)
          ? Math.max(5, Math.min(100, Math.round(data.chimeVolumePercent)))
          : 20,
      tailDuckingEnabled:
        typeof data.tailDuckingEnabled === 'boolean' ? data.tailDuckingEnabled : true,
      tailDuckingPercent:
        typeof data.tailDuckingPercent === 'number' && Number.isFinite(data.tailDuckingPercent)
          ? Math.max(5, Math.min(100, Math.round(data.tailDuckingPercent)))
          : 10,
      tailDuckingSeconds:
        typeof data.tailDuckingSeconds === 'number' && Number.isFinite(data.tailDuckingSeconds)
          ? Math.max(1.0, Math.min(15.0, data.tailDuckingSeconds))
          : 6,
      segmentDuckingRules: Array.isArray(data.segmentDuckingRules) ? data.segmentDuckingRules : [],
      soundAccountId: resolvedAccountId,
      soundAccountName:
        typeof data.soundAccountName === 'string' && data.soundAccountName.trim()
          ? data.soundAccountName.trim()
          : 'Akun Utama (Default)',
      soundAccountHardware:
        typeof data.soundAccountHardware === 'string' ? data.soundAccountHardware.trim() : '',
      universalPreOpenUrl: data.universalPreOpenUrl || '',
      universalPreOpenFileName: data.universalPreOpenFileName || undefined,
      universalPreOpenEnUrl: data.universalPreOpenEnUrl || '',
      universalPreOpenEnFileName: data.universalPreOpenEnFileName || undefined,
      updatedAt: data.updatedAt,
      updatedBy: data.updatedBy,
    };
    hasFetchedSettingsFromDb = true;
    notifySettingsSubscribers();
    return { ...inMemorySettings };
  })();

  try {
    return await settingsFetchInFlight;
  } finally {
    settingsFetchInFlight = null;
  }
}

/**
 * Switches the active hardware/sound configuration account for this browser/device
 * and immediately synchronizes all sound settings from MongoDB.
 */
export async function setActiveSoundAccountId(accountId: string): Promise<AppSettings> {
  const cleanId = (accountId || DEFAULT_SOUND_ACCOUNT_ID).trim() || DEFAULT_SOUND_ACCOUNT_ID;
  activeSoundAccountId = cleanId;
  settingsAccountGeneration += 1;
  hasFetchedSettingsFromDb = false;
  settingsFetchInFlight = null;
  try {
    localStorage.setItem(ACTIVE_SOUND_ACCOUNT_STORAGE_KEY, cleanId);
  } catch {
    // ignore
  }
  return fetchAndSyncAppSettings();
}

export async function fetchSoundAccounts(): Promise<SoundConfigAccount[]> {
  const res = await fetch('/api/sound-accounts', { cache: 'no-store' });
  const data = await res.json().catch(() => []);
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal memuat daftar akun konfigurasi sound.');
  }
  return Array.isArray(data) ? data : [];
}

export async function fetchAuthSession(): Promise<{
  authenticated: boolean;
  account: SoundConfigAccount | null;
}> {
  const res = await fetch('/api/auth/session', {
    cache: 'no-store',
    credentials: 'include',
  });
  if (!res.ok) {
    return { authenticated: false, account: null };
  }
  const data = await res.json().catch(() => ({}));
  return {
    authenticated: Boolean(data?.authenticated && data?.account),
    account: data?.account || null,
  };
}

export async function logoutAuthSession(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
  }).catch(() => {});
}

export async function loginSoundAccount(
  pin: string,
  accountId?: string
): Promise<SoundConfigAccount> {
  const payload = JSON.stringify({
    pin,
    ...(accountId ? { accountId } : {}),
  });

  const postLogin = async (url: string) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: payload,
    });
    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await res.json().catch(() => ({})) : null;
    return { res, isJson, data };
  };

  let attempt = await postLogin('/api/auth/login');
  // Fallback if backend hasn't been restarted with /api/auth/login yet
  if (!attempt.isJson) {
    attempt = await postLogin('/api/sound-accounts/login');
  }

  if (!attempt.isJson) {
    throw new Error('Server backend belum di-update/restart (endpoint login mengembalikan non-JSON).');
  }

  if (!attempt.res.ok || !attempt.data?.account) {
    throw new Error(attempt.data?.error || 'PIN tidak valid.');
  }
  return attempt.data.account as SoundConfigAccount;
}

export async function createSoundAccount(payload: {
  name: string;
  hardwareLabel?: string;
  pin: string;
  copyFromAccountId?: string;
}): Promise<SoundConfigAccount> {
  const res = await fetch('/api/sound-accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal membuat akun konfigurasi sound.');
  }
  return data as SoundConfigAccount;
}

export async function updateSoundAccount(
  id: string,
  payload: {
    name?: string;
    hardwareLabel?: string;
    pin?: string;
  }
): Promise<SoundConfigAccount> {
  const res = await fetch(`/api/sound-accounts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal memperbarui akun konfigurasi sound.');
  }
  if (id === activeSoundAccountId) {
    void fetchAndSyncAppSettings().catch(() => {});
  }
  return data as SoundConfigAccount;
}

export async function deleteSoundAccount(id: string): Promise<void> {
  const res = await fetch(`/api/sound-accounts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal menghapus akun konfigurasi sound.');
  }
  if (id === activeSoundAccountId) {
    await setActiveSoundAccountId(DEFAULT_SOUND_ACCOUNT_ID);
  }
}

/**
 * Ensures MongoDB pids_config & active sound account settings (masterVolume, chimeVolumePercent, tailDucking*)
 * have been loaded at least once before any audio plays on a newly opened device/laptop.
 */
export async function ensureAppSettingsLoaded(timeoutMs = 5000): Promise<AppSettings> {
  if (hasFetchedSettingsFromDb) {
    return { ...inMemorySettings };
  }
  try {
    return await Promise.race([
      fetchAndSyncAppSettings(),
      new Promise<AppSettings>((resolve) =>
        setTimeout(() => resolve({ ...inMemorySettings }), timeoutMs)
      ),
    ]);
  } catch {
    return { ...inMemorySettings };
  }
}

/**
 * Subscribes to real-time global + active sound account settings from MongoDB Atlas.
 * Only emits once actual database settings have been synced so cold boots never flash default 80% volume.
 */
export function subscribeAppSettings(
  onData: (settings: AppSettings) => void,
  onError?: (err: Error) => void
): () => void {
  settingsSubscribers.add(onData);
  if (hasFetchedSettingsFromDb) {
    onData({ ...inMemorySettings });
  }

  let isMounted = true;

  const pullSettings = async () => {
    try {
      await fetchAndSyncAppSettings();
    } catch (err: any) {
      if (onError && isMounted) onError(err);
    }
  };

  if (!hasFetchedSettingsFromDb) {
    void pullSettings();
  }
  if (settingsPollTimer === null) {
    settingsPollTimer = setInterval(() => {
      void fetchAndSyncAppSettings().catch(() => {});
    }, 6000);
  }

  return () => {
    isMounted = false;
    settingsSubscribers.delete(onData);
    if (settingsSubscribers.size === 0 && settingsPollTimer !== null) {
      clearInterval(settingsPollTimer);
      settingsPollTimer = null;
    }
  };
}

/**
 * Updates settings in MongoDB Atlas (sound settings are scoped to activeSoundAccountId).
 */
export async function updateAppSetting(updates: Partial<AppSettings>): Promise<void> {
  const now = new Date().toISOString();
  const targetAccountId = activeSoundAccountId || DEFAULT_SOUND_ACCOUNT_ID;
  settingsMutationGeneration += 1;
  settingsMutationsInFlight += 1;
  inMemorySettings = {
    ...inMemorySettings,
    ...updates,
    soundAccountId: targetAccountId,
    updatedAt: now,
  };
  notifySettingsSubscribers();

  try {
    const res = await fetch(`/api/settings?accountId=${encodeURIComponent(targetAccountId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        ...updates,
        accountId: targetAccountId,
        updatedAt: now,
      }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.error || `Failed to update settings: ${res.statusText}`);
    }
  } catch (err) {
    console.error('Failed to update MongoDB app settings:', err);
    throw err;
  } finally {
    settingsMutationsInFlight = Math.max(0, settingsMutationsInFlight - 1);
  }
}

/**
 * Saves universal audio for "2 Menit Sebelum Gate In Dibuka" (Prioritas Boarding) to MongoDB Atlas.
 */
export async function saveUniversalPreOpenAudio(
  audioBase64OrStreamUrl: string,
  fileName: string,
  lang: AudioLanguage = 'id',
  onProgress?: (percent: number, stepText: string) => void
): Promise<void> {
  const now = new Date().toISOString();
  const isEn = lang === 'en';
  const effectiveKey = isEn ? 'universal_pre_open_en' : 'universal_pre_open';

  let resolvedStreamUrl = audioBase64OrStreamUrl;

  if (isDataUrl(audioBase64OrStreamUrl)) {
    onProgress?.(25, 'Mengunggah audio universal ke MongoDB Atlas Cloud...');
    const uploadRes = await uploadAudioToMongo(
      {
        key: effectiveKey,
        scheduleId: 'universal',
        slot: effectiveKey,
        lang,
        fileName,
        dataUrl: audioBase64OrStreamUrl,
      },
      onProgress
    );
    resolvedStreamUrl = uploadRes?.streamUrl || buildAudioStreamUrl(effectiveKey, uploadRes?.updatedAt || now);
  }

  if (isEn) {
    inMemorySettings.universalPreOpenEnUrl = resolvedStreamUrl;
    inMemorySettings.universalPreOpenEnFileName = fileName;
  } else {
    inMemorySettings.universalPreOpenUrl = resolvedStreamUrl;
    inMemorySettings.universalPreOpenFileName = fileName;
  }
  inMemorySettings.updatedAt = now;
  notifySettingsSubscribers();

  onProgress?.(90, 'Memperbarui konfigurasi universal stasiun di MongoDB...');

  try {
    await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(isEn
          ? {
              universalPreOpenEnFileName: fileName,
              universalPreOpenEnUrl: '',
            }
          : {
              universalPreOpenFileName: fileName,
              universalPreOpenUrl: '',
            }),
        updatedAt: now,
      }),
    });
  } catch (err) {
    console.warn('Could not update MongoDB settings for universal audio:', err);
  }

  onProgress?.(100, 'Selesai! Audio universal berhasil disimpan ke MongoDB Atlas.');
}

/**
 * Removes the universal audio for "2 Menit Sebelum Gate In Dibuka".
 */
export async function deleteUniversalPreOpenAudio(lang: AudioLanguage = 'id'): Promise<void> {
  const now = new Date().toISOString();
  const isEn = lang === 'en';
  const effectiveKey = isEn ? 'universal_pre_open_en' : 'universal_pre_open';

  if (isEn) {
    inMemorySettings.universalPreOpenEnUrl = '';
    inMemorySettings.universalPreOpenEnFileName = undefined;
  } else {
    inMemorySettings.universalPreOpenUrl = '';
    inMemorySettings.universalPreOpenFileName = undefined;
  }
  inMemorySettings.updatedAt = now;
  notifySettingsSubscribers();

  try {
    audioMetaFetchedAt = 0;
    await fetch(`/api/audio/${encodeURIComponent(effectiveKey)}`, {
      method: 'DELETE',
    });
  } catch (err) {
    console.warn('Could not delete universal audio from MongoDB:', err);
  }

  try {
    await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(isEn
          ? { universalPreOpenEnFileName: null, universalPreOpenEnUrl: '' }
          : { universalPreOpenFileName: null, universalPreOpenUrl: '' }),
        updatedAt: now,
      }),
    });
  } catch (err) {
    console.warn('Could not update settings on delete:', err);
  }
}

/**
 * Uploads an MP3 file to MongoDB `audio_files` as a Background Music (BGM) track
 * and appends it to the global `bgmTracks` playlist.
 */
export async function uploadBgmTrack(
  dataUrl: string,
  fileName: string,
  durationSec?: number,
  onProgress?: (percent: number, stepText: string) => void
): Promise<BgmTrackItem> {
  const now = new Date().toISOString();
  const rand = Math.random().toString(36).slice(2, 7);
  const audioKey = `bgm_${Date.now()}_${rand}`;
  const cleanFileName = (fileName || `${audioKey}.mp3`).trim();

  settingsMutationGeneration += 1;
  settingsMutationsInFlight += 1;
  try {
    onProgress?.(15, `Mengunggah ${cleanFileName} ke MongoDB Atlas...`);
    const uploadRes = await uploadAudioToMongo(
      {
        key: audioKey,
        scheduleId: 'bgm',
        slot: 'bgm',
        lang: 'id',
        fileName: cleanFileName,
        dataUrl,
        ...(typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
          ? { durationSec: Number(durationSec.toFixed(1)) }
          : {}),
      },
      onProgress
    );

    const versionTs = uploadRes?.updatedAt || now;
    const streamUrl = uploadRes?.streamUrl || buildAudioStreamUrl(audioKey, versionTs);

    const currentTracks = Array.isArray(inMemorySettings.bgmTracks) ? [...inMemorySettings.bgmTracks] : [];
    const newTrack: BgmTrackItem = {
      id: audioKey,
      audioKey,
      fileName: cleanFileName,
      streamUrl,
      ...(typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
        ? { durationSec: Number(durationSec.toFixed(1)) }
        : {}),
      order: currentTracks.length,
      enabled: true,
      updatedAt: versionTs,
    };

    const nextTracks = [...currentTracks.filter((t) => t.audioKey !== audioKey), newTrack].map(
      (t, idx) => ({ ...t, order: idx })
    );
    onProgress?.(92, 'Menyimpan daftar playlist musik latar...');
    await updateAppSetting({ bgmTracks: nextTracks });
    onProgress?.(100, `${cleanFileName} berhasil ditambahkan!`);
    return newTrack;
  } finally {
    settingsMutationsInFlight = Math.max(0, settingsMutationsInFlight - 1);
  }
}

/**
 * Deletes a Background Music (BGM) track from the global playlist and removes its binary from MongoDB.
 */
export async function deleteBgmTrack(trackId: string, audioKey?: string): Promise<void> {
  const currentTracks = Array.isArray(inMemorySettings.bgmTracks) ? [...inMemorySettings.bgmTracks] : [];
  const target = currentTracks.find((t) => t.id === trackId || (audioKey && t.audioKey === audioKey));
  const keyToDelete = audioKey || target?.audioKey;

  const nextTracks = currentTracks
    .filter((t) => t.id !== trackId && (!keyToDelete || t.audioKey !== keyToDelete))
    .map((t, idx) => ({ ...t, order: idx }));

  settingsMutationGeneration += 1;
  settingsMutationsInFlight += 1;
  try {
    // Delete binary from audio_files first so GET /api/settings reconciliation never resurrects it
    if (keyToDelete) {
      try {
        audioMetaFetchedAt = 0;
        await fetch(`/api/audio/${encodeURIComponent(keyToDelete)}`, {
          method: 'DELETE',
          credentials: 'include',
        });
      } catch (err) {
        console.warn(`Could not delete BGM audio ${keyToDelete} from MongoDB:`, err);
      }
    }

    await updateAppSetting({ bgmTracks: nextTracks });
  } finally {
    settingsMutationsInFlight = Math.max(0, settingsMutationsInFlight - 1);
  }
}
