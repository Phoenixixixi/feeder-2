import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const execFileAsync = promisify(execFile);

export const AUDIO_NORMALIZATION_VERSION = 'v1_lufs16_tp2';

// Speech-broadcast dynamics & loudness leveling chain for TV -> Audio Mixer -> PA output:
// 1. highpass=f=80: removes sub-bass rumble/pops that overload mixer sub/master headroom
// 2. acompressor: smooths within-track volume jumps (e.g. quiet body vs loud closing phrases)
// 3. loudnorm=I=-16:TP=-2.0:LRA=3: targets uniform -16 LUFS integrated loudness & <= -2.0 dBTP peak
// 4. alimiter=limit=0.794: safety brickwall limiter at -2.0 dBFS to guarantee zero clipping
const AUDIO_FILTER_CHAIN =
  'highpass=f=80,acompressor=threshold=-22dB:ratio=4:attack=8:release=180:knee=6:makeup=4dB,loudnorm=I=-16:TP=-2.0:LRA=3,alimiter=limit=0.794:level=disabled:attack=5:release=50';

export function parseAudioDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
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

export async function normalizeAudioBufferToMp3(
  inputBuffer: Buffer
): Promise<{ buffer: Buffer; mimeType: string; normalized: boolean }> {
  const jobId = crypto.randomUUID();
  const inPath = path.join(os.tmpdir(), `feeder-in-${jobId}.audio`);
  const outPath = path.join(os.tmpdir(), `feeder-out-${jobId}.mp3`);

  try {
    await fs.writeFile(inPath, inputBuffer);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-vn',
        '-af',
        AUDIO_FILTER_CHAIN,
        '-ac',
        '2',
        '-ar',
        '44100',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        outPath,
      ],
      { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }
    );

    const outBuffer = await fs.readFile(outPath);
    if (outBuffer.length === 0) {
      return { buffer: inputBuffer, mimeType: 'audio/mpeg', normalized: false };
    }

    return {
      buffer: outBuffer,
      mimeType: 'audio/mpeg',
      normalized: true,
    };
  } catch (err: any) {
    console.warn('[AudioNormalizer] ffmpeg normalization failed, keeping original buffer:', err?.message || err);
    return { buffer: inputBuffer, mimeType: 'audio/mpeg', normalized: false };
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }
}

export async function normalizeAudioDataUrl(
  dataUrl: string
): Promise<{ dataUrl: string; normalized: boolean }> {
  const parsed = parseAudioDataUrl(dataUrl);
  if (!parsed) {
    return { dataUrl, normalized: false };
  }

  const res = await normalizeAudioBufferToMp3(parsed.buffer);
  if (!res.normalized) {
    return { dataUrl, normalized: false };
  }

  return {
    dataUrl: `data:${res.mimeType};base64,${res.buffer.toString('base64')}`,
    normalized: true,
  };
}

export interface AudioLoudnessAnalysis {
  durationSec: number | null;
  integratedLufs: number | null;
  lraLu: number | null;
  truePeakDbfs: number | null;
  momentaryMaxLufs: number | null;
}

export async function analyzeAudioBufferLoudness(buffer: Buffer): Promise<AudioLoudnessAnalysis> {
  const jobId = crypto.randomUUID();
  const inPath = path.join(os.tmpdir(), `feeder-probe-${jobId}.audio`);

  try {
    await fs.writeFile(inPath, buffer);
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-i', inPath, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
      { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }
    );

    let durationSec: number | null = null;
    const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
      durationSec =
        Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + parseFloat(durMatch[3]);
    }

    let momentaryMaxLufs: number | null = null;
    const mMatches = stderr.matchAll(/M:\s*([-\d.]+)/g);
    for (const m of mMatches) {
      const val = parseFloat(m[1]);
      if (!Number.isNaN(val) && val > -120) {
        if (momentaryMaxLufs === null || val > momentaryMaxLufs) {
          momentaryMaxLufs = val;
        }
      }
    }

    const iMatch = stderr.match(/Integrated loudness:[\s\S]*?I:\s*([-\d.]+)\s+LUFS/);
    const lraMatch = stderr.match(/Loudness range:[\s\S]*?LRA:\s*([-\d.]+)\s+LU/);
    const peakMatch = stderr.match(/True peak:[\s\S]*?Peak:\s*([-\d.]+)\s+dBFS/);

    return {
      durationSec: durationSec !== null ? Number(durationSec.toFixed(1)) : null,
      integratedLufs: iMatch ? parseFloat(iMatch[1]) : null,
      lraLu: lraMatch ? parseFloat(lraMatch[1]) : null,
      truePeakDbfs: peakMatch ? parseFloat(peakMatch[1]) : null,
      momentaryMaxLufs: momentaryMaxLufs !== null ? Number(momentaryMaxLufs.toFixed(1)) : null,
    };
  } finally {
    await fs.unlink(inPath).catch(() => {});
  }
}

let activeNormalizationSweep: Promise<{
  totalPrimaries: number;
  processed: number;
  skipped: number;
  failed: number;
}> | null = null;

export async function normalizeExistingAudioFiles(
  database: any,
  options?: { force?: boolean; concurrency?: number; evictKey?: (key: string) => void }
): Promise<{
  totalPrimaries: number;
  processed: number;
  skipped: number;
  failed: number;
}> {
  if (activeNormalizationSweep) {
    return activeNormalizationSweep;
  }

  activeNormalizationSweep = (async () => {
    const force = Boolean(options?.force);
    const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? 2));
    const audioColl = database.collection('audio_files');

    const allMeta = await audioColl
      .find({}, { projection: { _id: 1, key: 1, slot: 1, fileName: 1, aliasFor: 1, normalizedVersion: 1 } })
      .toArray();

    const aliasParentIds = new Set<string>();
    const primaries: any[] = [];
    for (const doc of allMeta) {
      if (doc.slot === 'bgm' || String(doc._id || doc.key || '').startsWith('bgm_')) {
        continue;
      }
      if (doc.aliasFor) {
        aliasParentIds.add(String(doc.aliasFor));
      } else {
        primaries.push(doc);
      }
    }

    // Prioritize universal_pre_open first
    primaries.sort((a, b) => {
      const aPri = String(a._id).startsWith('universal_') ? 0 : 1;
      const bPri = String(b._id).startsWith('universal_') ? 0 : 1;
      return aPri - bPri;
    });

    const todo: any[] = [];
    let processed = 0;
    let skipped = 0;
    let failed = 0;

    for (const meta of primaries) {
      if (!force && meta.normalizedVersion === AUDIO_NORMALIZATION_VERSION) {
        skipped++;
      } else {
        todo.push(meta);
      }
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < todo.length) {
        const idx = cursor++;
        const meta = todo[idx];
        try {
          const doc = await audioColl.findOne({ _id: meta._id });
          if (!doc || !doc.dataUrl || typeof doc.dataUrl !== 'string') {
            skipped++;
            continue;
          }
          if (!force && doc.normalizedVersion === AUDIO_NORMALIZATION_VERSION) {
            skipped++;
            continue;
          }

          const result = await normalizeAudioDataUrl(doc.dataUrl);
          if (!result.normalized) {
            failed++;
            continue;
          }

          const now = new Date().toISOString();
          await audioColl.updateOne(
            { _id: meta._id },
            {
              $set: {
                dataUrl: result.dataUrl,
                updatedAt: now,
                normalizedVersion: AUDIO_NORMALIZATION_VERSION,
                normalizedAt: now,
              },
            }
          );

          if (aliasParentIds.has(String(meta._id))) {
            await audioColl.updateMany(
              { aliasFor: meta._id },
              {
                $set: {
                  updatedAt: now,
                  normalizedVersion: AUDIO_NORMALIZATION_VERSION,
                  normalizedAt: now,
                },
              }
            );
          }

          const keyStr = doc.key || meta._id;
          options?.evictKey?.(keyStr);
          processed++;
          console.log(
            `[AudioNormalizer] (${processed}/${todo.length}) Normalized ${keyStr} -> ${AUDIO_NORMALIZATION_VERSION}`
          );
        } catch (err: any) {
          failed++;
          console.warn(`[AudioNormalizer] Error normalizing ${meta._id}:`, err?.message || err);
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, todo.length || 1) }, () => worker());
    await Promise.all(workers);

    return {
      totalPrimaries: primaries.length,
      processed,
      skipped,
      failed,
    };
  })().finally(() => {
    activeNormalizationSweep = null;
  });

  return activeNormalizationSweep;
}
