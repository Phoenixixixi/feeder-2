/**
 * Legacy IndexedDB Cleanup Utility.
 * Audio files are no longer stored in IndexedDB so Smart TVs and low-memory browsers
 * never overflow memory or storage quotas. Instead, all MP3 audio streams directly
 * from MongoDB via `/api/audio/stream/:key`.
 */

const LEGACY_DB_NAME = 'feeder_audio_db';

export interface AudioRecord {
  key: string;
  scheduleId: string;
  slot: string;
  dataUrl: string;
  updatedAt: string;
}

let purgePromise: Promise<void> | null = null;

/**
 * Deletes any leftover `feeder_audio_db` IndexedDB database from older versions
 * so Smart TV browsers immediately reclaim storage/memory.
 */
export function purgeLegacyIndexedDB(): Promise<void> {
  if (purgePromise) return purgePromise;
  purgePromise = new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      resolve();
      return;
    }
    try {
      const req = window.indexedDB.deleteDatabase(LEGACY_DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
  return purgePromise;
}

export async function ensurePersistentAudioStorage(): Promise<boolean> {
  return false;
}

export async function saveAudioToIndexedDB(
  _scheduleId: string,
  _slot: string,
  _dataUrl: string,
  _updatedAt?: string
): Promise<void> {
  // No-op: Audio is streamed directly from MongoDB.
}

export async function getAudioRecordFromIndexedDB(
  _scheduleId: string,
  _slot: string
): Promise<AudioRecord | null> {
  return null;
}

export async function getAudioFromIndexedDB(
  _scheduleId: string,
  _slot: string
): Promise<string | null> {
  return null;
}

export async function deleteAudioFromIndexedDB(
  _scheduleIdOrTrainNo: string,
  _slot: string
): Promise<void> {
  // No-op: Audio is streamed directly from MongoDB.
}

export async function getAllLocalAudioRecords(): Promise<Record<string, Record<string, string>>> {
  return {};
}

export async function clearAllAudioFromIndexedDB(): Promise<void> {
  purgePromise = null;
  await purgeLegacyIndexedDB();
}
