/**
 * Audio Alert Utility using Web Audio API for station chime
 * and Web Speech API for train departure boarding calls in Bahasa Indonesia.
 * Designed for full cross-browser compatibility (Chrome, Safari, Firefox, Edge, Opera, iOS/Android).
 */
import { FeederSchedule } from '../data/scheduleData';
import { pauseBgmForAnnouncement, releaseBgmFromAnnouncement } from './bgmPlayer';

let audioCtx: AudioContext | null = null;
let masterSafetyNode: DynamicsCompressorNode | null = null;
let meterAnalyserNode: AnalyserNode | null = null;
let meterTimeDomainBuf: Float32Array<ArrayBuffer> | null = null;
let activeAudioElement: HTMLAudioElement | null = null;
let activeAudioMeterCleanup: (() => void) | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
let activePlayAbortCallback: (() => void) | null = null;
let activePlayingBlobUrl: string | null = null;
let activeSpeechTimer: ReturnType<typeof setTimeout> | null = null;
let activePlayToken = 0;
let activeChimeCleanups = new Set<() => void>();
let isAudioUnlocked = false;

export interface TailDuckingConfig {
  enabled: boolean;
  tailPercent: number; // 5 - 100 (% dari volume normal saat frasa penutup diputar, 10% = -20 dB)
  tailSeconds: number; // 1.0 - 15.0 (detik sebelum akhir audio)
}

let tailDuckingConfig: TailDuckingConfig = {
  enabled: true,
  tailPercent: 10,
  tailSeconds: 6,
};

export function setTailDuckingConfig(partial: Partial<TailDuckingConfig>): TailDuckingConfig {
  const nextPercent =
    typeof partial.tailPercent === 'number' && Number.isFinite(partial.tailPercent)
      ? Math.max(5, Math.min(100, Math.round(partial.tailPercent)))
      : tailDuckingConfig.tailPercent;
  const nextSeconds =
    typeof partial.tailSeconds === 'number' && Number.isFinite(partial.tailSeconds)
      ? Math.max(1.0, Math.min(15.0, Number(partial.tailSeconds.toFixed(2))))
      : tailDuckingConfig.tailSeconds;
  tailDuckingConfig = {
    enabled: typeof partial.enabled === 'boolean' ? partial.enabled : tailDuckingConfig.enabled,
    tailPercent: nextPercent,
    tailSeconds: nextSeconds,
  };
  return { ...tailDuckingConfig };
}

export function getTailDuckingConfig(): TailDuckingConfig {
  return { ...tailDuckingConfig };
}

let chimeVolumePercent = 20; // Default 20% dari level awal (dikecilkan 80% agar seimbang dgn announce -23 LUFS)

export function setChimeVolumePercent(percent: number): number {
  if (typeof percent === 'number' && Number.isFinite(percent)) {
    chimeVolumePercent = Math.max(5, Math.min(100, Math.round(percent)));
  }
  return chimeVolumePercent;
}

export function getChimeVolumePercent(): number {
  return chimeVolumePercent;
}

export type AudioDuckingCategory = 'pre_open' | 'gate_open' | 'closing';

export interface AudioSegmentDuckingRule {
  id: string;
  category: AudioDuckingCategory;
  audioKey?: string;    // optional: targets 1 specific file
  audioKeys?: string[]; // optional: targets multiple selected files
  fileName?: string;
  label?: string;
  startSec: number;      // detik mulai redaman (>= 0)
  endSec: number;        // detik selesai redaman (> startSec)
  volumePercent: number; // 5 - 100 (% dari volume normal)
  enabled: boolean;
}

let segmentDuckingRules: AudioSegmentDuckingRule[] = [];

export function setSegmentDuckingRules(rules: AudioSegmentDuckingRule[]): AudioSegmentDuckingRule[] {
  if (!Array.isArray(rules)) {
    segmentDuckingRules = [];
    return [];
  }
  segmentDuckingRules = rules
    .filter(
      (r) =>
        r &&
        (r.category === 'pre_open' || r.category === 'gate_open' || r.category === 'closing') &&
        typeof r.startSec === 'number' &&
        typeof r.endSec === 'number' &&
        Number.isFinite(r.startSec) &&
        Number.isFinite(r.endSec) &&
        r.endSec > r.startSec
    )
    .map((r) => {
      const rawKeys: string[] = Array.isArray(r.audioKeys)
        ? Array.from(
            new Set(
              r.audioKeys
                .filter((k) => typeof k === 'string' && k.trim() !== '')
                .map((k) => k.trim())
            )
          )
        : [];
      const singleKey =
        rawKeys.length === 1
          ? rawKeys[0]
          : rawKeys.length === 0 && typeof r.audioKey === 'string' && r.audioKey.trim()
          ? r.audioKey.trim()
          : undefined;
      const multiKeys = rawKeys.length > 1 ? rawKeys : undefined;

      return {
        id: String(
          r.id ||
            `${r.category}_${singleKey || (multiKeys ? `multi${multiKeys.length}` : 'all')}_${r.startSec}_${r.endSec}`
        ),
        category: r.category,
        ...(singleKey ? { audioKey: singleKey } : {}),
        ...(multiKeys ? { audioKeys: multiKeys } : {}),
        ...(singleKey && typeof r.fileName === 'string' && r.fileName.trim()
          ? { fileName: r.fileName.trim() }
          : {}),
        label: typeof r.label === 'string' ? r.label : undefined,
        startSec: Math.max(0, Number(r.startSec.toFixed(2))),
        endSec: Math.max(0.1, Number(r.endSec.toFixed(2))),
        volumePercent: Math.max(5, Math.min(100, Math.round(Number(r.volumePercent) || 50))),
        enabled: r.enabled !== false,
      };
    });
  return [...segmentDuckingRules];
}

export function getSegmentDuckingRules(): AudioSegmentDuckingRule[] {
  return [...segmentDuckingRules];
}

const blobUrlToAudioKey = new Map<string, string>();

export function extractAudioKeyFromUrl(url?: string | null): string | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  const mapped = blobUrlToAudioKey.get(trimmed);
  if (mapped) return mapped;
  const match = trimmed.match(/\/api\/audio\/stream\/([^/?#]+)/);
  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return null;
}

export function inferAudioCategoryFromKey(audioKey?: string | null): AudioDuckingCategory | null {
  if (!audioKey || typeof audioKey !== 'string') return null;
  const k = audioKey.trim().toLowerCase();
  if (!k) return null;
  if (k.includes('pre_open')) return 'pre_open';
  if (k.includes('gate_open')) return 'gate_open';
  if (k.includes('closing') || k.includes('_custom_') || k.includes('close_gate')) return 'closing';
  if (k.startsWith('feeder-')) return 'closing';
  return null;
}

function doesSegmentRuleMatchAudio(
  rule: AudioSegmentDuckingRule,
  audioKey: string | null,
  audioCategory: AudioDuckingCategory | null
): boolean {
  if (!rule.enabled || rule.volumePercent >= 100) return false;
  if (Array.isArray(rule.audioKeys) && rule.audioKeys.length > 0) {
    return Boolean(audioKey && rule.audioKeys.includes(audioKey.trim()));
  }
  if (rule.audioKey && rule.audioKey.trim() !== '') {
    return Boolean(audioKey && rule.audioKey.trim() === audioKey.trim());
  }
  return Boolean(audioCategory && rule.category === audioCategory);
}

/**
 * Computes effective volume percent (5..100) at a given timestamp `t` (seconds) for an audio file,
 * combining universal tail ducking (last N seconds) with any enabled category-wide or file-specific segment ducking rules.
 * When multiple rules overlap, the strongest attenuation (lowest percent) safely wins.
 */
function computeEffectiveDuckPercentAt(
  currentTimeSec: number,
  durationSec: number,
  audioKey: string | null
): number {
  let effectivePercent = 100;

  // 1. Universal tail ducking (misal 7 detik terakhir, berlaku untuk semua kategori)
  const cfg = tailDuckingConfig;
  if (
    cfg.enabled &&
    cfg.tailPercent < 100 &&
    Number.isFinite(durationSec) &&
    durationSec >= Math.max(8, cfg.tailSeconds + 3) &&
    currentTimeSec >= durationSec - cfg.tailSeconds
  ) {
    effectivePercent = Math.min(effectivePercent, cfg.tailPercent);
  }

  // 2. Category-wide & optional per-file multi-segment ducking rules (with 60ms entry lookahead)
  const audioCategory = inferAudioCategoryFromKey(audioKey);
  if ((audioCategory || audioKey) && segmentDuckingRules.length > 0) {
    for (let i = 0; i < segmentDuckingRules.length; i++) {
      const rule = segmentDuckingRules[i];
      if (!doesSegmentRuleMatchAudio(rule, audioKey, audioCategory)) continue;
      if (currentTimeSec >= rule.startSec - 0.06 && currentTimeSec <= rule.endSec) {
        effectivePercent = Math.min(effectivePercent, rule.volumePercent);
      }
    }
  }

  return effectivePercent;
}

export interface AudioMeterReading {
  isActive: boolean;
  rmsDbfs: number;
  peakDbfs: number;
  maxPeakHoldDbfs: number;
  label: string;
  sourceType: 'none' | 'chime' | 'mp3' | 'mp3_webaudio';
}

const meterSubscribers = new Set<(reading: AudioMeterReading) => void>();
let meterActiveCount = 0;
let meterCurrentLabel = '';
let meterSourceType: AudioMeterReading['sourceType'] = 'none';
let meterMaxPeakHold = -60;
let meterRafId: number | null = null;
let meterLastEmitAt = 0;
let meterLastActiveAt = 0;

function emitMeterReading(reading: AudioMeterReading) {
  meterSubscribers.forEach((cb) => {
    try {
      cb(reading);
    } catch {
      // ignore subscriber errors
    }
  });
}

function getMeterAnalyserNode(ctx: AudioContext): AnalyserNode {
  if (!meterAnalyserNode || meterAnalyserNode.context !== ctx) {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.25;
    meterAnalyserNode = analyser;
    meterTimeDomainBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
  }
  return meterAnalyserNode;
}

function startMeterLoop() {
  if (typeof window === 'undefined' || meterRafId !== null || meterSubscribers.size === 0) {
    return;
  }

  const tick = () => {
    meterRafId = null;
    if (meterSubscribers.size === 0) return;

    const now = performance.now();
    const recentlyActive = meterActiveCount > 0 || now - meterLastActiveAt < 350;

    if (!recentlyActive) {
      emitMeterReading({
        isActive: false,
        rmsDbfs: -60,
        peakDbfs: -60,
        maxPeakHoldDbfs: meterMaxPeakHold,
        label: '',
        sourceType: 'none',
      });
      return;
    }

    if (now - meterLastEmitAt >= 35 && audioCtx && meterAnalyserNode && meterTimeDomainBuf) {
      meterLastEmitAt = now;
      meterAnalyserNode.getFloatTimeDomainData(meterTimeDomainBuf);

      let sumSq = 0;
      let peak = 0;
      for (let i = 0; i < meterTimeDomainBuf.length; i++) {
        const s = meterTimeDomainBuf[i];
        sumSq += s * s;
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
      }

      const rms = Math.sqrt(sumSq / meterTimeDomainBuf.length);
      const rmsDbfs = rms > 1e-4 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
      const peakDbfs = peak > 1e-4 ? Math.max(-60, Math.min(6, 20 * Math.log10(peak))) : -60;

      if (peakDbfs > meterMaxPeakHold && meterActiveCount > 0) {
        meterMaxPeakHold = peakDbfs;
      }

      emitMeterReading({
        isActive: meterActiveCount > 0,
        rmsDbfs: Number(rmsDbfs.toFixed(1)),
        peakDbfs: Number(peakDbfs.toFixed(1)),
        maxPeakHoldDbfs: Number(meterMaxPeakHold.toFixed(1)),
        label: meterCurrentLabel,
        sourceType: meterActiveCount > 0 ? meterSourceType : 'none',
      });
    }

    meterRafId = window.requestAnimationFrame(tick);
  };

  meterRafId = window.requestAnimationFrame(tick);
}

function beginMeterSession(sourceType: AudioMeterReading['sourceType'], label: string): () => void {
  meterActiveCount++;
  meterSourceType = sourceType;
  meterCurrentLabel = label;
  meterLastActiveAt = performance.now();
  startMeterLoop();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    meterActiveCount = Math.max(0, meterActiveCount - 1);
    meterLastActiveAt = performance.now();
    if (meterActiveCount === 0) {
      meterSourceType = 'none';
      meterCurrentLabel = '';
    }
    startMeterLoop();
  };
}

export function subscribeAudioMeter(callback: (reading: AudioMeterReading) => void): () => void {
  meterSubscribers.add(callback);
  callback({
    isActive: meterActiveCount > 0,
    rmsDbfs: -60,
    peakDbfs: -60,
    maxPeakHoldDbfs: meterMaxPeakHold,
    label: meterCurrentLabel,
    sourceType: meterActiveCount > 0 ? meterSourceType : 'none',
  });
  if (meterActiveCount > 0) {
    startMeterLoop();
  }
  return () => {
    meterSubscribers.delete(callback);
    if (meterSubscribers.size === 0 && meterRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(meterRafId);
      meterRafId = null;
    }
  };
}

export function resetAudioMeterPeakHold(): void {
  meterMaxPeakHold = -60;
  emitMeterReading({
    isActive: meterActiveCount > 0,
    rmsDbfs: -60,
    peakDbfs: -60,
    maxPeakHoldDbfs: -60,
    label: meterCurrentLabel,
    sourceType: meterActiveCount > 0 ? meterSourceType : 'none',
  });
}

function resetStaleAudioContext() {
  if (audioCtx) {
    try {
      if (audioCtx.state !== 'closed') {
        void audioCtx.close().catch(() => {});
      }
    } catch {
      // ignore
    }
  }
  audioCtx = null;
  masterSafetyNode = null;
  meterAnalyserNode = null;
}

function getAudioContext(): AudioContext {
  if (audioCtx && audioCtx.state === 'closed') {
    resetStaleAudioContext();
  }
  if (!audioCtx) {
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioContextClass();
    masterSafetyNode = null;
    meterAnalyserNode = null;
  }
  // Safari / WebKit / idle Linux tabs can enter 'suspended' or 'interrupted' state
  if (audioCtx.state === 'suspended' || (audioCtx.state as string) === 'interrupted') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

// Keep AudioContext awake during long idle gaps between train schedules (24/7 PIDS)
if (typeof window !== 'undefined') {
  setInterval(() => {
    if (!audioCtx) return;
    if (audioCtx.state === 'closed') {
      resetStaleAudioContext();
      return;
    }
    if (audioCtx.state === 'suspended' || (audioCtx.state as string) === 'interrupted') {
      audioCtx.resume().catch(() => {});
    }
  }, 60000);
}

/**
 * Master DynamicsCompressorNode acting as a transparent peak safety limiter
 * so overlapping Web Audio chime harmonics or fallback buffers cannot clip into a TV/mixer.
 */
function getMasterSafetyNode(ctx: AudioContext): AudioNode {
  if (!masterSafetyNode || masterSafetyNode.context !== ctx) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.setValueAtTime(-6, ctx.currentTime);
    comp.knee.setValueAtTime(6, ctx.currentTime);
    comp.ratio.setValueAtTime(12, ctx.currentTime);
    comp.attack.setValueAtTime(0.002, ctx.currentTime);
    comp.release.setValueAtTime(0.15, ctx.currentTime);
    comp.connect(ctx.destination);
    comp.connect(getMeterAnalyserNode(ctx));
    masterSafetyNode = comp;
  }
  return masterSafetyNode;
}

export async function ensureAudioContextReady(): Promise<AudioContext | null> {
  if (typeof window === 'undefined') return null;
  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      await ctx.resume().catch(() => {});
    }
    return ctx;
  } catch {
    return null;
  }
}

/**
 * Locks an HTMLAudioElement strictly to 1.0x native playback speed and pitch preservation
 * so browser/extension rate shifts or stream glitches cannot speed up speech.
 */
export function enforceExactPlaybackSpeed(audio: HTMLAudioElement): () => void {
  const lockRate = () => {
    try {
      if (audio.defaultPlaybackRate !== 1) {
        audio.defaultPlaybackRate = 1;
      }
      if (audio.playbackRate !== 1) {
        audio.playbackRate = 1;
      }
      const anyAudio = audio as unknown as {
        preservesPitch?: boolean;
        mozPreservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      if (anyAudio.preservesPitch !== undefined) anyAudio.preservesPitch = true;
      if (anyAudio.mozPreservesPitch !== undefined) anyAudio.mozPreservesPitch = true;
      if (anyAudio.webkitPreservesPitch !== undefined) anyAudio.webkitPreservesPitch = true;
    } catch {
      // ignore
    }
  };

  lockRate();
  audio.addEventListener('loadedmetadata', lockRate);
  audio.addEventListener('play', lockRate);
  audio.addEventListener('playing', lockRate);
  audio.addEventListener('ratechange', lockRate);

  return () => {
    audio.removeEventListener('loadedmetadata', lockRate);
    audio.removeEventListener('play', lockRate);
    audio.removeEventListener('playing', lockRate);
    audio.removeEventListener('ratechange', lockRate);
  };
}

function shouldUseAnonymousCors(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('/')) {
    return false;
  }
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.origin !== window.location.origin;
  } catch {
    return false;
  }
}

/**
 * Smoothly attenuates audio according to:
 * 1. Universal tail ducking (last `tailSeconds`, e.g. 7s closing phrase)
 * 2. Per-file multi-segment ducking rules (`segmentDuckingRules` matched by `audioKey`)
 */
export function attachTailVolumeDucking(
  audio: HTMLAudioElement,
  baseVolume: number,
  gainNode?: GainNode,
  ctx?: AudioContext,
  explicitAudioKey?: string | null
): () => void {
  const safeBase = Math.max(0, Math.min(1, baseVolume));
  let lastAppliedPercent = 100;
  let rampTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stopRamp = () => {
    if (rampTimer !== null) {
      clearInterval(rampTimer);
      rampTimer = null;
    }
  };

  const applyVolumeSmooth = (targetVol: number, immediate = false) => {
    if (disposed) return;
    const clampedTarget = Math.max(0, Math.min(1, targetVol));
    if (gainNode && ctx) {
      try {
        if (immediate) {
          gainNode.gain.setValueAtTime(clampedTarget, ctx.currentTime);
        } else {
          gainNode.gain.setTargetAtTime(clampedTarget, ctx.currentTime, 0.022);
        }
        return;
      } catch {
        // fallback to audio.volume
      }
    }

    stopRamp();
    if (immediate) {
      audio.volume = clampedTarget;
      return;
    }

    const startVol = audio.volume;
    const steps = 4;
    let step = 0;
    rampTimer = setInterval(() => {
      if (disposed) {
        stopRamp();
        return;
      }
      step++;
      const progress = Math.min(1, step / steps);
      audio.volume = Math.max(0, Math.min(1, startVol + (clampedTarget - startVol) * progress));
      if (step >= steps) {
        stopRamp();
      }
    }, 15);
  };

  const evaluatePosition = (immediate = false) => {
    if (disposed) return;
    const resolvedKey = explicitAudioKey || extractAudioKeyFromUrl(audio.src);
    const targetPercent = computeEffectiveDuckPercentAt(audio.currentTime, audio.duration, resolvedKey);

    if (targetPercent !== lastAppliedPercent || immediate) {
      lastAppliedPercent = targetPercent;
      applyVolumeSmooth(safeBase * (targetPercent / 100), immediate);
    }
  };

  const onPositionEvent = () => evaluatePosition(false);
  const onSeeked = () => evaluatePosition(true);

  const onPlay = () => {
    evaluatePosition(true);
    if (pollTimer === null) {
      pollTimer = setInterval(() => evaluatePosition(false), 45);
    }
  };

  const onPauseOrEnded = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (audio.ended || audio.currentTime === 0) {
      lastAppliedPercent = 100;
      applyVolumeSmooth(safeBase, true);
    }
  };

  audio.addEventListener('timeupdate', onPositionEvent);
  audio.addEventListener('seeked', onSeeked);
  audio.addEventListener('play', onPlay);
  audio.addEventListener('playing', onPlay);
  audio.addEventListener('pause', onPauseOrEnded);
  audio.addEventListener('ended', onPauseOrEnded);

  if (!audio.paused) {
    onPlay();
  }

  return () => {
    disposed = true;
    stopRamp();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    audio.removeEventListener('timeupdate', onPositionEvent);
    audio.removeEventListener('seeked', onSeeked);
    audio.removeEventListener('play', onPlay);
    audio.removeEventListener('playing', onPlay);
    audio.removeEventListener('pause', onPauseOrEnded);
    audio.removeEventListener('ended', onPauseOrEnded);
  };
}

/**
 * Connects an HTMLAudioElement to the Admin Decibel Meter ONLY when a meter UI is actively subscribed.
 * Leaves Smart TV PIDS displays untouched with zero-overhead native <audio> playback.
 * Passes MP3 directly to ctx.destination (bypassing DynamicsCompressorNode) to keep timing/dynamics 100% original.
 */
export function connectAudioElementToMeter(
  audio: HTMLAudioElement,
  volume = 0.85,
  label = 'Audio MP3',
  targetUrl?: string,
  explicitAudioKey?: string | null
): () => void {
  const cleanupRateLock = enforceExactPlaybackSpeed(audio);
  const safeVol = Math.max(0, Math.min(1, volume));
  const resolvedKey =
    explicitAudioKey || extractAudioKeyFromUrl(targetUrl) || extractAudioKeyFromUrl(audio.src);

  if (meterSubscribers.size === 0) {
    audio.volume = safeVol;
    const cleanupDucking = attachTailVolumeDucking(audio, safeVol, undefined, undefined, resolvedKey);
    let cleanedNative = false;
    const cleanupNative = () => {
      if (cleanedNative) return;
      cleanedNative = true;
      cleanupRateLock();
      cleanupDucking();
    };
    audio.addEventListener('ended', cleanupNative, { once: true });
    audio.addEventListener('error', cleanupNative, { once: true });
    return cleanupNative;
  }

  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    if (shouldUseAnonymousCors(targetUrl || audio.src)) {
      audio.crossOrigin = 'anonymous';
    } else {
      audio.removeAttribute('crossorigin');
    }
    audio.volume = 1;

    const mediaSource = ctx.createMediaElementSource(audio);
    const gainNode = ctx.createGain();
    gainNode.gain.setValueAtTime(safeVol, ctx.currentTime);

    const analyser = getMeterAnalyserNode(ctx);

    mediaSource.connect(gainNode);
    gainNode.connect(analyser);
    gainNode.connect(ctx.destination);

    const cleanupDucking = attachTailVolumeDucking(audio, safeVol, gainNode, ctx, resolvedKey);
    const endSession = beginMeterSession('mp3', label);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      cleanupRateLock();
      cleanupDucking();
      endSession();
      try {
        mediaSource.disconnect();
        gainNode.disconnect();
      } catch {
        // ignore
      }
    };

    audio.addEventListener('ended', cleanup, { once: true });
    audio.addEventListener('error', cleanup, { once: true });
    return cleanup;
  } catch {
    audio.volume = safeVol;
    const cleanupDucking = attachTailVolumeDucking(audio, safeVol, undefined, undefined, resolvedKey);
    return () => {
      cleanupRateLock();
      cleanupDucking();
    };
  }
}

/**
 * Cross-browser decodeAudioData supporting Promise and Callback forms (Safari WebKit)
 */
function decodeAudioDataCrossBrowser(ctx: AudioContext, arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let handled = false;
    const onSuccess = (buffer: AudioBuffer) => {
      if (!handled) {
        handled = true;
        resolve(buffer);
      }
    };
    const onError = (err: unknown) => {
      if (!handled) {
        handled = true;
        reject(err);
      }
    };

    try {
      const res = ctx.decodeAudioData(arrayBuffer, onSuccess, onError);
      if (res && typeof (res as unknown as Promise<AudioBuffer>).then === 'function') {
        (res as unknown as Promise<AudioBuffer>).then(onSuccess).catch(onError);
      }
    } catch (e) {
      onError(e);
    }
  });
}

/**
 * Speech synthesis voice cache & loader for Chrome, Safari, Edge, Firefox
 */
let cachedVoices: SpeechSynthesisVoice[] = [];
function updateVoicesList() {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      cachedVoices = window.speechSynthesis.getVoices() || [];
    } catch {
      cachedVoices = [];
    }
  }
}

if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
  updateVoicesList();
  if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
    window.speechSynthesis.onvoiceschanged = updateVoicesList;
  }
}

function findBestIndonesianVoice(): SpeechSynthesisVoice | undefined {
  if (cachedVoices.length === 0) {
    updateVoicesList();
  }
  const list = cachedVoices.length > 0 ? cachedVoices : (window.speechSynthesis ? window.speechSynthesis.getVoices() : []);
  if (!list || list.length === 0) return undefined;

  return (
    list.find((v) => v.lang === 'id-ID' || v.lang === 'id_ID') ||
    list.find((v) => v.lang.toLowerCase().startsWith('id')) ||
    list.find((v) => v.name.toLowerCase().includes('indonesia')) ||
    list.find((v) => v.lang.startsWith('ms')) // Melayu / Malay fallback if Indonesian not installed
  );
}

/**
 * Unlocks browser audio autoplay restrictions on user gesture.
 */
export function unlockAudio(): void {
  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      ctx.resume().catch(() => {});
    }
    // Also warm up HTML5 Audio element
    const dummyAudio = new Audio();
    dummyAudio.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
    dummyAudio.play().catch(() => {});
    isAudioUnlocked = true;
  } catch (err) {
    console.warn('Could not unlock audio context:', err);
  }
}

// Auto-register user interaction listener for audio unlock across all platforms
if (typeof window !== 'undefined') {
  const onUserInteract = () => {
    unlockAudio();
    window.removeEventListener('click', onUserInteract);
    window.removeEventListener('touchstart', onUserInteract);
    window.removeEventListener('keydown', onUserInteract);
  };
  window.addEventListener('click', onUserInteract, { passive: true });
  window.addEventListener('touchstart', onUserInteract, { passive: true });
  window.addEventListener('keydown', onUserInteract, { passive: true });
}

function releaseAudioElement(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  try {
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {
    // ignore
  }
}

/**
 * Stops low-level active audio primitives (element, buffer source, chimes, speech, timers)
 * without invalidating outer announcement sessions (used internally by playCustomAudio).
 */
function stopActiveAudioPrimitives(): void {
  activePlayToken++;
  if (activeSpeechTimer !== null) {
    clearTimeout(activeSpeechTimer);
    activeSpeechTimer = null;
  }
  if (activePlayAbortCallback) {
    const abort = activePlayAbortCallback;
    activePlayAbortCallback = null;
    try {
      abort();
    } catch {
      // ignore
    }
  }
  if (activeChimeCleanups.size > 0) {
    const cleanups = Array.from(activeChimeCleanups);
    activeChimeCleanups.clear();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }
  if (activeAudioMeterCleanup) {
    activeAudioMeterCleanup();
    activeAudioMeterCleanup = null;
  }
  if (activeAudioElement) {
    releaseAudioElement(activeAudioElement);
    activeAudioElement = null;
  }
  activePlayingBlobUrl = null;
  if (activeBufferSource) {
    try {
      activeBufferSource.onended = null;
      activeBufferSource.stop();
      activeBufferSource.disconnect();
      activeBufferSource.buffer = null;
    } catch {
      // ignore
    }
    activeBufferSource = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
}

/**
 * Stops any currently active announcement audio, speech synthesis, AND cancels
 * all in-flight auto/manual announcement sequences so nothing resumes or repeats.
 */
export function stopCurrentAlertAudio(): void {
  globalAlertSession++;
  currentManualCancelToken++;
  stopActiveAudioPrimitives();
}

interface ChimeNote {
  freq: number;
  delay: number;
  dur: number;
}

async function playSynthesizedStationChime(
  notes: ChimeNote[],
  totalDurationMs: number,
  volume = 0.8,
  meterLabel = 'Bell Stasiun'
): Promise<void> {
  if (typeof window === 'undefined') return;

  const safeVol = Math.max(0, Math.min(1, volume));
  if (safeVol <= 0) return;

  let finished = false;
  let cancelled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let endMeter: (() => void) | null = null;
  const createdNodes: AudioNode[] = [];
  const activeOscs: OscillatorNode[] = [];

  return new Promise<void>((resolve) => {
    const finish = (wasCancelled = false) => {
      if (finished) return;
      finished = true;
      if (wasCancelled) cancelled = true;
      activeChimeCleanups.delete(cleanupChime);

      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      for (const osc of activeOscs) {
        try {
          osc.stop();
          osc.disconnect();
        } catch {
          // ignore
        }
      }
      activeOscs.length = 0;
      for (const node of createdNodes) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
      createdNodes.length = 0;
      if (endMeter) {
        try {
          endMeter();
        } catch {
          // ignore
        }
        endMeter = null;
      }
      resolve();
    };

    const cleanupChime = () => finish(true);
    activeChimeCleanups.add(cleanupChime);

    void (async () => {
      try {
        let ctx = getAudioContext();
        if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
          await Promise.race([
            ctx.resume().catch(() => {}),
            new Promise<void>((r) => setTimeout(r, 1000)),
          ]);
        }

        if (ctx.state !== 'running') {
          resetStaleAudioContext();
          ctx = getAudioContext();
          await Promise.race([
            ctx.resume().catch(() => {}),
            new Promise<void>((r) => setTimeout(r, 800)),
          ]);
        }

        if (cancelled || finished || ctx.state !== 'running') {
          finish(false);
          return;
        }

        const now = ctx.currentTime + 0.02;
        const safetyDest = getMasterSafetyNode(ctx);

        const chimeScale = Math.max(0.05, Math.min(1, chimeVolumePercent / 100));
        const masterGain = ctx.createGain();
        masterGain.gain.setValueAtTime(safeVol * 0.62 * chimeScale, now);
        masterGain.connect(safetyDest);
        createdNodes.push(masterGain);

        endMeter = beginMeterSession('chime', meterLabel);

        for (const n of notes) {
          const startAt = now + n.delay;
          const endAt = startAt + n.dur;

          // Fundamental pure bell tone
          const osc1 = ctx.createOscillator();
          osc1.type = 'sine';
          osc1.frequency.setValueAtTime(n.freq, startAt);

          const g1 = ctx.createGain();
          g1.gain.setValueAtTime(0.0001, startAt);
          g1.gain.linearRampToValueAtTime(0.42, startAt + 0.02);
          g1.gain.exponentialRampToValueAtTime(0.0001, endAt);

          osc1.connect(g1);
          g1.connect(masterGain);
          osc1.start(startAt);
          osc1.stop(endAt + 0.04);
          activeOscs.push(osc1);
          createdNodes.push(g1);

          // Soft octave shimmer
          const osc2 = ctx.createOscillator();
          osc2.type = 'sine';
          osc2.frequency.setValueAtTime(n.freq * 2, startAt);

          const g2 = ctx.createGain();
          g2.gain.setValueAtTime(0.0001, startAt);
          g2.gain.linearRampToValueAtTime(0.11, startAt + 0.015);
          g2.gain.exponentialRampToValueAtTime(0.0001, startAt + n.dur * 0.55);

          osc2.connect(g2);
          g2.connect(masterGain);
          osc2.start(startAt);
          osc2.stop(startAt + n.dur * 0.6 + 0.04);
          activeOscs.push(osc2);
          createdNodes.push(g2);
        }

        timerId = setTimeout(() => finish(false), totalDurationMs);
      } catch (err) {
        console.warn('Station chime synthesis error:', err);
        finish(false);
      }
    })();
  });
}

/**
 * Plays the original ascending 4-note station opening bell chime (E5 -> G#5 -> B5 -> E6).
 */
export function playStationChime(volume = 0.8): Promise<void> {
  return playSynthesizedStationChime(
    [
      { freq: 659.25, delay: 0.0, dur: 0.85 },  // E5
      { freq: 830.61, delay: 0.28, dur: 0.85 }, // G#5
      { freq: 987.77, delay: 0.56, dur: 0.85 }, // B5
      { freq: 1318.51, delay: 0.84, dur: 1.3 }, // E6
    ],
    2100,
    volume,
    'Bell Stasiun Pembuka'
  );
}

/**
 * Plays the original descending 4-note station closing bell chime (E6 -> B5 -> G#5 -> E5).
 */
export function playStationClosingChime(volume = 0.8): Promise<void> {
  return playSynthesizedStationChime(
    [
      { freq: 1318.51, delay: 0.0, dur: 0.85 }, // E6
      { freq: 987.77, delay: 0.28, dur: 0.85 }, // B5
      { freq: 830.61, delay: 0.56, dur: 0.85 }, // G#5
      { freq: 659.25, delay: 0.84, dur: 1.3 },  // E5
    ],
    2100,
    volume,
    'Bell Stasiun Penutup'
  );
}

/**
 * Speaks an announcement in Bahasa Indonesia when Gate In is opening in 2 minutes.
 */
export function speakGateOpeningSoonAnnouncement(
  trainNo: string,
  checkingTime: string,
  departureTime: string
): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }

    try {
      const speakToken = activePlayToken;
      window.speechSynthesis.cancel();

      const text = `Perhatian. Informasi bagi para penumpang Kereta Feeder ${trainNo} tujuan Padalarang keberangkatan pukul ${departureTime.replace(':', ' lewat ')}. Pemeriksaan tiket dan boarding gate in akan dibuka dalam 2 menit, pada pukul ${checkingTime.replace(':', ' lewat ')} WIB. Mohon persiapkan tiket fisik atau e-ticket Anda.`;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'id-ID';
      utterance.rate = 0.95;
      utterance.pitch = 1.05;

      const idVoice = findBestIndonesianVoice();
      if (idVoice) {
        utterance.voice = idVoice;
      }

      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };

      utterance.onend = done;
      utterance.onerror = done;

      // Watchdog timeout in case browser speech engine pauses or stalls
      setTimeout(done, 14000);

      if (activeSpeechTimer !== null) {
        clearTimeout(activeSpeechTimer);
      }
      activeSpeechTimer = setTimeout(() => {
        activeSpeechTimer = null;
        if (speakToken !== activePlayToken) {
          done();
          return;
        }
        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          done();
        }
      }, 250);
    } catch (e) {
      console.warn('Speech synthesis error:', e);
      resolve();
    }
  });
}

/**
 * Speaks an announcement in Bahasa Indonesia when Gate In is officially opened.
 */
export function speakGateOpenedAnnouncement(
  trainNo: string,
  departureTime: string
): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }

    try {
      const speakToken = activePlayToken;
      window.speechSynthesis.cancel();

      const text = `Perhatian. Pemeriksaan tiket dan boarding gate in untuk Kereta Feeder ${trainNo} tujuan Padalarang keberangkatan pukul ${departureTime.replace(':', ' lewat ')} kini telah dibuka. Para penumpang dipersilakan masuk melalui pintu gate dan menuju peron keberangkatan.`;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'id-ID';
      utterance.rate = 0.95;
      utterance.pitch = 1.05;

      const idVoice = findBestIndonesianVoice();
      if (idVoice) {
        utterance.voice = idVoice;
      }

      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };

      utterance.onend = done;
      utterance.onerror = done;

      setTimeout(done, 14000);

      if (activeSpeechTimer !== null) {
        clearTimeout(activeSpeechTimer);
      }
      activeSpeechTimer = setTimeout(() => {
        activeSpeechTimer = null;
        if (speakToken !== activePlayToken) {
          done();
          return;
        }
        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          done();
        }
      }, 250);
    } catch (e) {
      console.warn('Speech synthesis error:', e);
      resolve();
    }
  });
}

/**
 * Speaks an official station announcement in Bahasa Indonesia (Last Call / Approaching Deadline).
 */
export function speakStationAnnouncement(
  trainNo: string,
  departureTime: string,
  gateMinutesLeft: number
): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }

    try {
      const speakToken = activePlayToken;
      window.speechSynthesis.cancel(); // cancel any ongoing speech

      const text = `Perhatian. Panggilan terakhir untuk para penumpang Kereta Feeder ${trainNo} tujuan Padalarang keberangkatan pukul ${departureTime.replace(':', ' lewat ')}. Gate keberangkatan akan ditutup dalam ${Math.max(1, gateMinutesLeft)} menit. Silakan segera menuju gate keberangkatan.`;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'id-ID';
      utterance.rate = 0.95;
      utterance.pitch = 1.05;

      const idVoice = findBestIndonesianVoice();
      if (idVoice) {
        utterance.voice = idVoice;
      }

      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };

      utterance.onend = done;
      utterance.onerror = done;

      setTimeout(done, 14000);

      // Give small gap after chime
      if (activeSpeechTimer !== null) {
        clearTimeout(activeSpeechTimer);
      }
      activeSpeechTimer = setTimeout(() => {
        activeSpeechTimer = null;
        if (speakToken !== activePlayToken) {
          done();
          return;
        }
        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          done();
        }
      }, 250);
    } catch (e) {
      console.warn('Speech synthesis error:', e);
      resolve();
    }
  });
}

const MAX_PREFETCHED_BLOBS = 24;
const pinnedBlobCache = new Map<string, string>();
const prefetchedBlobCache = new Map<string, string>();
const prefetchedBlobInflight = new Map<string, Promise<string | null>>();

function isPinnedAudioUrl(url: string): boolean {
  return url.includes('universal_pre_open');
}

export function isAudioUrlWarmed(audioUrl?: string | null): boolean {
  if (!audioUrl || typeof audioUrl !== 'string') return false;
  const trimmed = audioUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return true;
  return pinnedBlobCache.has(trimmed) || prefetchedBlobCache.has(trimmed);
}

/**
 * Pre-fetches a stream audio URL into browser memory (Blob URL) in the background
 * so playback starts instantaneously with zero network or Range-request delay.
 */
export function warmAudioUrl(audioUrl?: string | null): Promise<string | null> {
  if (typeof window === 'undefined' || !audioUrl || typeof audioUrl !== 'string') {
    return Promise.resolve(null);
  }
  const trimmed = audioUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return Promise.resolve(trimmed || null);
  }

  const pinned = pinnedBlobCache.get(trimmed);
  if (pinned) {
    return Promise.resolve(pinned);
  }

  const existing = prefetchedBlobCache.get(trimmed);
  if (existing) {
    // Refresh LRU order
    prefetchedBlobCache.delete(trimmed);
    prefetchedBlobCache.set(trimmed, existing);
    return Promise.resolve(existing);
  }

  const inflight = prefetchedBlobInflight.get(trimmed);
  if (inflight) {
    return inflight;
  }

  const promise = (async () => {
    try {
      const res = await fetch(trimmed, { cache: 'force-cache' });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const blobUrl = URL.createObjectURL(blob);

      const streamKey = extractAudioKeyFromUrl(trimmed);
      if (streamKey) {
        blobUrlToAudioKey.set(blobUrl, streamKey);
      }

      if (isPinnedAudioUrl(trimmed)) {
        // Keep universal boarding audio permanently in RAM so it is never evicted
        const prevPinned = pinnedBlobCache.get(trimmed);
        if (prevPinned && prevPinned !== blobUrl && prevPinned !== activePlayingBlobUrl) {
          blobUrlToAudioKey.delete(prevPinned);
          try {
            URL.revokeObjectURL(prevPinned);
          } catch {
            // ignore
          }
        }
        pinnedBlobCache.set(trimmed, blobUrl);
        return blobUrl;
      }

      while (prefetchedBlobCache.size >= MAX_PREFETCHED_BLOBS) {
        let evictedKey: string | null = null;
        for (const [k, v] of prefetchedBlobCache.entries()) {
          if (v !== activePlayingBlobUrl) {
            evictedKey = k;
            break;
          }
        }
        if (!evictedKey) break;
        const oldestUrl = prefetchedBlobCache.get(evictedKey);
        prefetchedBlobCache.delete(evictedKey);
        if (oldestUrl) {
          blobUrlToAudioKey.delete(oldestUrl);
          try {
            URL.revokeObjectURL(oldestUrl);
          } catch {
            // ignore
          }
        }
      }
      prefetchedBlobCache.set(trimmed, blobUrl);
      return blobUrl;
    } catch {
      return null;
    } finally {
      prefetchedBlobInflight.delete(trimmed);
    }
  })();

  prefetchedBlobInflight.set(trimmed, promise);
  return promise;
}

export async function resolvePlayableAudioSrc(audioUrl: string): Promise<string> {
  const trimmed = (audioUrl || '').trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }

  const pinned = pinnedBlobCache.get(trimmed);
  if (pinned) return pinned;

  const cached = prefetchedBlobCache.get(trimmed);
  if (cached) {
    prefetchedBlobCache.delete(trimmed);
    prefetchedBlobCache.set(trimmed, cached);
    return cached;
  }

  // Wait briefly for full RAM Blob preload; fall back to direct HTTP streaming after 2.2s so slow Wi-Fi never stalls 8s
  const loader = prefetchedBlobInflight.get(trimmed) || warmAudioUrl(trimmed);
  const resolved = await Promise.race<string | null>([
    loader,
    new Promise<null>((r) => setTimeout(() => r(null), 2200)),
  ]);
  if (resolved) return resolved;

  return trimmed;
}

/**
 * Plays a custom recorded or uploaded audio track (MP3/data URL).
 * Returns true if successfully played, false if playback failed before starting.
 */
export async function playCustomAudio(audioUrl: string, volume = 0.8): Promise<boolean> {
  if (!audioUrl || typeof audioUrl !== 'string' || !audioUrl.trim()) {
    return false;
  }

  stopActiveAudioPrimitives();
  const myPlayToken = ++activePlayToken;
  unlockAudio();

  const bgmLockId = await pauseBgmForAnnouncement('custom_audio');
  try {
    if (myPlayToken !== activePlayToken) {
      return false;
    }

    const trimmedUrl = audioUrl.trim();
    const audioKey = extractAudioKeyFromUrl(trimmedUrl);
    const playableSrc = await resolvePlayableAudioSrc(trimmedUrl);
    if (myPlayToken !== activePlayToken) {
      return false;
    }

    if (meterSubscribers.size > 0) {
      await ensureAudioContextReady();
      if (myPlayToken !== activePlayToken) {
        return false;
      }
    }

    // Try HTMLAudioElement first
    const result = await new Promise<boolean>((resolve) => {
    let fallbackStarted = false;
    let settled = false;
    let hasAudioProgressed = false;
    let lastWatchdogCheckTime = 0;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let currentAudio: HTMLAudioElement | null = null;
    let currentDetachMeter: (() => void) | null = null;

    const clearWatchdog = () => {
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const cleanupLocalAudioListeners = () => {
      if (currentAudio) {
        currentAudio.removeEventListener('timeupdate', onTimeUpdate);
        currentAudio.removeEventListener('loadedmetadata', onLoadedMetadata);
      }
    };

    const finish = (success: boolean) => {
      clearWatchdog();
      cleanupLocalAudioListeners();
      if (activePlayAbortCallback === abortActivePlay) {
        activePlayAbortCallback = null;
      }
      if (activePlayingBlobUrl === playableSrc) {
        activePlayingBlobUrl = null;
      }
      if (!settled) {
        settled = true;
        resolve(success);
      }
    };

    const abortActivePlay = () => {
      finish(false);
    };

    activePlayAbortCallback = abortActivePlay;
    if (playableSrc.startsWith('blob:')) {
      activePlayingBlobUrl = playableSrc;
    }

    const onTimeUpdate = () => {
      if (!currentAudio) return;
      if (currentAudio.currentTime >= 1.5) {
        hasAudioProgressed = true;
      }
    };

    const onLoadedMetadata = () => {
      if (!currentAudio || settled || myPlayToken !== activePlayToken) return;
      if (Number.isFinite(currentAudio.duration) && currentAudio.duration > 0) {
        const dynamicTimeoutMs = Math.max(90000, Math.ceil(currentAudio.duration * 1000) + 30000);
        armWatchdog(dynamicTimeoutMs);
      }
    };

    const armWatchdog = (ms: number) => {
      clearWatchdog();
      watchdogTimer = setTimeout(() => {
        if (settled || myPlayToken !== activePlayToken) {
          finish(false);
          return;
        }
        // If audio is still actively progressing (e.g. long announcement MP3), extend watchdog instead of cutting & restarting!
        if (
          currentAudio &&
          !currentAudio.paused &&
          !currentAudio.ended &&
          currentAudio.currentTime > lastWatchdogCheckTime + 0.5
        ) {
          lastWatchdogCheckTime = currentAudio.currentTime;
          armWatchdog(30000);
          return;
        }

        const alreadyPlayingMidway =
          hasAudioProgressed || (currentAudio !== null && currentAudio.currentTime >= 1.5);

        if (activeAudioElement === currentAudio) {
          releaseAudioElement(activeAudioElement);
          activeAudioElement = null;
        }
        if (currentDetachMeter) {
          currentDetachMeter();
          if (activeAudioMeterCleanup === currentDetachMeter) activeAudioMeterCleanup = null;
          currentDetachMeter = null;
        }

        // Never restart from 0:00 via Web Audio or TTS fallback if the announcement already played past the start
        if (alreadyPlayingMidway) {
          console.warn('Audio playback stalled mid-announcement; stopping cleanly without restarting from 0:00');
          finish(true);
          return;
        }

        console.warn('Audio playback failed to start in time, trying Web Audio fallback');
        if (!fallbackStarted) {
          void runWebAudioFallback();
        } else {
          finish(false);
        }
      }, ms);
    };

    const runWebAudioFallback = async () => {
      if (fallbackStarted || settled || myPlayToken !== activePlayToken) {
        finish(false);
        return;
      }
      fallbackStarted = true;
      clearWatchdog();
      cleanupLocalAudioListeners();
      const fallbackSrc = playableSrc.startsWith('blob:') ? trimmedUrl : playableSrc;
      const webAudioSuccess = await playCustomAudioViaWebAudio(fallbackSrc, volume, myPlayToken, audioKey);
      finish(webAudioSuccess);
    };

    armWatchdog(90000);

    try {
      const audio = new Audio();
      audio.preload = 'auto';
      currentAudio = audio;
      const displayLabel = audioUrl.startsWith('data:')
        ? 'Audio MP3 Terunggah'
        : decodeURIComponent(audioUrl.split('/').pop()?.split('?')[0] || 'Audio MP3');
      const detachMeter = connectAudioElementToMeter(audio, volume, displayLabel, playableSrc, audioKey);
      currentDetachMeter = detachMeter;
      activeAudioMeterCleanup = detachMeter;
      activeAudioElement = audio;

      audio.addEventListener('timeupdate', onTimeUpdate);
      audio.addEventListener('loadedmetadata', onLoadedMetadata);

      audio.onended = () => {
        if (activeAudioElement === audio) {
          activeAudioElement = null;
        }
        detachMeter();
        if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
        currentDetachMeter = null;
        releaseAudioElement(audio);
        finish(true);
      };

      audio.onerror = (e) => {
        if (fallbackStarted || settled || myPlayToken !== activePlayToken) {
          finish(false);
          return;
        }
        const alreadyPlayingMidway = hasAudioProgressed || audio.currentTime >= 1.5;
        if (activeAudioElement === audio) {
          activeAudioElement = null;
        }
        detachMeter();
        if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
        currentDetachMeter = null;
        releaseAudioElement(audio);

        if (alreadyPlayingMidway) {
          console.warn('Audio element error mid-announcement; stopping cleanly without restarting from 0:00:', e);
          finish(true);
          return;
        }

        console.warn('Audio element error before start, trying Web Audio API decoding fallback:', e);
        void runWebAudioFallback();
      };

      audio.src = playableSrc;
      audio.playbackRate = 1;
      audio.defaultPlaybackRate = 1;

      const playPromise = audio.play();
      if (playPromise !== undefined) {
        playPromise.catch((err) => {
          if (fallbackStarted || settled || myPlayToken !== activePlayToken) {
            finish(false);
            return;
          }
          const alreadyPlayingMidway = hasAudioProgressed || audio.currentTime >= 1.5;
          if (activeAudioElement === audio) {
            activeAudioElement = null;
          }
          detachMeter();
          if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
          currentDetachMeter = null;
          releaseAudioElement(audio);

          if (alreadyPlayingMidway) {
            finish(true);
            return;
          }

          console.warn('Audio play() rejected, trying Web Audio fallback:', err);
          void runWebAudioFallback();
        });
      }
    } catch (err) {
      console.warn('Exception creating Audio element, trying Web Audio:', err);
      void runWebAudioFallback();
    }
  });

    return result;
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

/**
 * Decodes and plays audio via AudioContext buffer source.
 */
async function playCustomAudioViaWebAudio(
  audioUrl: string,
  volume = 0.8,
  expectedToken?: number,
  explicitAudioKey?: string | null
): Promise<boolean> {
  try {
    if (expectedToken !== undefined && expectedToken !== activePlayToken) {
      return false;
    }

    const ctx = getAudioContext();
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      await ctx.resume();
    }
    if (expectedToken !== undefined && expectedToken !== activePlayToken) {
      return false;
    }

    const response = await fetch(audioUrl);
    const arrayBuffer = await response.arrayBuffer();
    if (expectedToken !== undefined && expectedToken !== activePlayToken) {
      return false;
    }

    const audioBuffer = await decodeAudioDataCrossBrowser(ctx, arrayBuffer);
    if (expectedToken !== undefined && expectedToken !== activePlayToken) {
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let endMeter: (() => void) | null = null;
      const finishBuffer = (success: boolean) => {
        if (endMeter) {
          const fn = endMeter;
          endMeter = null;
          try {
            fn();
          } catch {
            // ignore
          }
        }
        if (activePlayAbortCallback === abortBuffer) {
          activePlayAbortCallback = null;
        }
        if (!settled) {
          settled = true;
          resolve(success);
        }
      };
      const abortBuffer = () => {
        finishBuffer(false);
      };

      try {
        if (activeBufferSource) {
          try {
            activeBufferSource.onended = null;
            activeBufferSource.stop();
            activeBufferSource.disconnect();
            activeBufferSource.buffer = null;
          } catch {
            // ignore
          }
          activeBufferSource = null;
        }

        const source = ctx.createBufferSource();
        const gainNode = ctx.createGain();
        const safeVol = Math.max(0, Math.min(1, volume));
        const dur = audioBuffer.duration;
        const resolvedKey = explicitAudioKey || extractAudioKeyFromUrl(audioUrl);
        const startCtxTime = ctx.currentTime;

        // Build exact piecewise gain envelope combining universal tail ducking + per-file segment rules
        const breakpoints = new Set<number>([0]);
        if (Number.isFinite(dur) && dur > 0) {
          const duckCfg = tailDuckingConfig;
          if (duckCfg.enabled && duckCfg.tailPercent < 100 && dur >= Math.max(8, duckCfg.tailSeconds + 3)) {
            breakpoints.add(Math.max(0, dur - duckCfg.tailSeconds));
          }
          const audioCategory = inferAudioCategoryFromKey(resolvedKey);
          if ((audioCategory || resolvedKey) && segmentDuckingRules.length > 0) {
            for (const rule of segmentDuckingRules) {
              if (!doesSegmentRuleMatchAudio(rule, resolvedKey, audioCategory)) continue;
              if (rule.startSec < dur) {
                breakpoints.add(Math.max(0, rule.startSec));
                breakpoints.add(Math.min(dur, rule.endSec));
              }
            }
          }
        }

        const sortedPoints = Array.from(breakpoints).sort((a, b) => a - b);
        const initialPct = computeEffectiveDuckPercentAt(0, dur, resolvedKey);
        let prevGain = Math.max(0, Math.min(1, safeVol * (initialPct / 100)));
        gainNode.gain.setValueAtTime(prevGain, startCtxTime);

        for (let i = 1; i < sortedPoints.length; i++) {
          const pt = sortedPoints[i];
          const nextPct = computeEffectiveDuckPercentAt(pt + 0.005, dur, resolvedKey);
          const nextGain = Math.max(0, Math.min(1, safeVol * (nextPct / 100)));
          if (Math.abs(nextGain - prevGain) > 0.001) {
            const rampStart = Math.max(startCtxTime, startCtxTime + pt - 0.03);
            const rampEnd = Math.max(rampStart + 0.04, startCtxTime + pt + 0.03);
            gainNode.gain.setValueAtTime(prevGain, rampStart);
            gainNode.gain.linearRampToValueAtTime(nextGain, rampEnd);
            prevGain = nextGain;
          }
        }

        source.buffer = audioBuffer;
        source.playbackRate.setValueAtTime(1, ctx.currentTime);
        source.connect(gainNode);
        gainNode.connect(ctx.destination);
        gainNode.connect(getMeterAnalyserNode(ctx));

        activeBufferSource = source;
        activePlayAbortCallback = abortBuffer;
        endMeter = beginMeterSession(
          'mp3_webaudio',
          decodeURIComponent(audioUrl.split('/').pop()?.split('?')[0] || 'Audio MP3')
        );

        const maxMs =
          Number.isFinite(dur) && dur > 0 ? Math.max(15000, Math.ceil(dur * 1000) + 15000) : 90000;
        const bufferWatchdog = setTimeout(() => {
          if (activeBufferSource === source) {
            try {
              source.onended = null;
              source.stop();
              source.disconnect();
            } catch {
              // ignore
            }
            activeBufferSource = null;
          }
          finishBuffer(true);
        }, maxMs);

        const origFinish = finishBuffer;
        const finishWithTimerClear = (ok: boolean) => {
          clearTimeout(bufferWatchdog);
          origFinish(ok);
        };
        activePlayAbortCallback = () => finishWithTimerClear(false);

        source.onended = () => {
          if (activeBufferSource === source) {
            activeBufferSource = null;
          }
          const stillActive = expectedToken === undefined || expectedToken === activePlayToken;
          finishWithTimerClear(stillActive);
        };

        source.start(0);
      } catch (err) {
        console.warn('Web Audio buffer playback error:', err);
        finishBuffer(false);
      }
    });
  } catch (err) {
    console.warn('Web Audio decode failed:', err);
    return false;
  }
}

let globalAlertSession = 0;

/**
 * Alert 1: Saat 2 menit sebelum gate in dibuka.
 */
export async function triggerGateOpeningSoonAlert(
  trainNo: string,
  checkingStartTime: string,
  departureTime: string,
  volume = 0.8,
  customAudioUrl?: string,
  customAudioEnUrl?: string
): Promise<void> {
  stopCurrentAlertAudio();
  const sessionId = globalAlertSession;

  // Preload MP3 in parallel while BGM fades out and opening chime plays
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

  const bgmLockId = await pauseBgmForAnnouncement('pre_open');
  try {
    if (sessionId !== globalAlertSession) return;

    await playStationChime(volume);
    if (sessionId !== globalAlertSession) return;

    const hasCustomAudio = !!(customAudioUrl && typeof customAudioUrl === 'string' && customAudioUrl.trim() !== '');
    const hasCustomAudioEn = !!(customAudioEnUrl && typeof customAudioEnUrl === 'string' && customAudioEnUrl.trim() !== '');

    if (hasCustomAudio) {
      const played = await playCustomAudio(customAudioUrl, volume);
      if (sessionId !== globalAlertSession) return;
      if (!played) {
        console.warn('Custom audio failed to play, falling back to voice announcement');
        await speakGateOpeningSoonAnnouncement(trainNo, checkingStartTime, departureTime);
      }
    } else {
      await speakGateOpeningSoonAnnouncement(trainNo, checkingStartTime, departureTime);
    }
    if (sessionId !== globalAlertSession) return;

    // If English MP3 is available, play it after a 1.5 second pause (Indonesian first -> 1.5s -> English)
    if (hasCustomAudioEn) {
      await new Promise((r) => setTimeout(r, 1500));
      if (sessionId !== globalAlertSession) return;
      await playCustomAudio(customAudioEnUrl, volume);
    }
    if (sessionId !== globalAlertSession) return;

    // Bell chime penutup di akhir suara
    await new Promise((r) => setTimeout(r, 400));
    if (sessionId !== globalAlertSession) return;
    await playStationClosingChime(volume);
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

/**
 * Alert 2: Saat gate in resmi dibuka.
 */
export async function triggerGateOpenedAlert(
  trainNo: string,
  departureTime: string,
  volume = 0.8,
  customAudioUrl?: string,
  customAudioEnUrl?: string
): Promise<void> {
  stopCurrentAlertAudio();
  const sessionId = globalAlertSession;

  // Preload MP3 in parallel while BGM fades out and opening chime plays
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

  const bgmLockId = await pauseBgmForAnnouncement('gate_opened');
  try {
    if (sessionId !== globalAlertSession) return;

    await playStationChime(volume);
    if (sessionId !== globalAlertSession) return;

    const hasCustomAudio = !!(customAudioUrl && typeof customAudioUrl === 'string' && customAudioUrl.trim() !== '');
    const hasCustomAudioEn = !!(customAudioEnUrl && typeof customAudioEnUrl === 'string' && customAudioEnUrl.trim() !== '');

    if (hasCustomAudio) {
      const played = await playCustomAudio(customAudioUrl, volume);
      if (sessionId !== globalAlertSession) return;
      if (!played) {
        console.warn('Custom audio failed to play, falling back to voice announcement');
        await speakGateOpenedAnnouncement(trainNo, departureTime);
      }
    } else {
      await speakGateOpenedAnnouncement(trainNo, departureTime);
    }
    if (sessionId !== globalAlertSession) return;

    // If English MP3 is available, play it after a 1.5 second pause (Indonesian first -> 1.5s -> English)
    if (hasCustomAudioEn) {
      await new Promise((r) => setTimeout(r, 1500));
      if (sessionId !== globalAlertSession) return;
      await playCustomAudio(customAudioEnUrl, volume);
    }
    if (sessionId !== globalAlertSession) return;

    // Bell chime penutup di akhir suara
    await new Promise((r) => setTimeout(r, 400));
    if (sessionId !== globalAlertSession) return;
    await playStationClosingChime(volume);
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

/**
 * Alert 3: Full warning alert saat mendekati batas akhir tutup gate (panggilan terakhir).
 */
export async function triggerApproachingDeadlineAlert(
  trainNo: string,
  departureTime: string,
  minutesLeft: number,
  volume = 0.8,
  customAudioUrl?: string,
  customAudioEnUrl?: string
): Promise<void> {
  stopCurrentAlertAudio();
  const sessionId = globalAlertSession;

  // Preload MP3 in parallel while BGM fades out and opening chime plays
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

  const bgmLockId = await pauseBgmForAnnouncement('closing_soon');
  try {
    if (sessionId !== globalAlertSession) return;

    await playStationChime(volume);
    if (sessionId !== globalAlertSession) return;

    const hasCustomAudio = !!(customAudioUrl && typeof customAudioUrl === 'string' && customAudioUrl.trim() !== '');
    const hasCustomAudioEn = !!(customAudioEnUrl && typeof customAudioEnUrl === 'string' && customAudioEnUrl.trim() !== '');

    if (hasCustomAudio) {
      const played = await playCustomAudio(customAudioUrl, volume);
      if (sessionId !== globalAlertSession) return;
      if (!played) {
        console.warn('Custom audio failed to play, falling back to voice announcement');
        await speakStationAnnouncement(trainNo, departureTime, minutesLeft);
      }
    } else {
      await speakStationAnnouncement(trainNo, departureTime, minutesLeft);
    }
    if (sessionId !== globalAlertSession) return;

    // If English MP3 is available, play it after a 1.5 second pause (Indonesian first -> 1.5s -> English)
    if (hasCustomAudioEn) {
      await new Promise((r) => setTimeout(r, 1500));
      if (sessionId !== globalAlertSession) return;
      await playCustomAudio(customAudioEnUrl, volume);
    }
    if (sessionId !== globalAlertSession) return;

    // Bell chime penutup di akhir suara
    await new Promise((r) => setTimeout(r, 400));
    if (sessionId !== globalAlertSession) return;
    await playStationClosingChime(volume);
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

/**
 * Alert Pemicu Waktu MP3 Kustom (misal: 5 menit sebelum keberangkatan).
 * Memutar file MP3 asli yang diunggah oleh petugas (Bahasa Indonesia dan/atau Bahasa Inggris).
 */
export async function triggerCustomMp3Alert(
  customAudioUrl: string,
  volume = 0.8,
  customAudioEnUrl?: string
): Promise<boolean> {
  const hasId = !!(customAudioUrl && typeof customAudioUrl === 'string' && customAudioUrl.trim() !== '');
  const hasEn = !!(customAudioEnUrl && typeof customAudioEnUrl === 'string' && customAudioEnUrl.trim() !== '');

  if (!hasId && !hasEn) {
    return false;
  }

  stopCurrentAlertAudio();
  const sessionId = globalAlertSession;

  // Preload MP3 in parallel while BGM fades out and opening chime plays
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

  const bgmLockId = await pauseBgmForAnnouncement('custom_mp3');
  try {
    if (sessionId !== globalAlertSession) return false;

    await playStationChime(volume);
    if (sessionId !== globalAlertSession) return false;

    let played = false;

    if (hasId) {
      played = await playCustomAudio(customAudioUrl, volume);
      if (sessionId !== globalAlertSession) return false;
    }

    if (hasEn) {
      if (hasId) {
        // Jeda 1.5 detik setelah audio Indonesia selesai sebelum audio Inggris diputar
        await new Promise((r) => setTimeout(r, 1500));
        if (sessionId !== globalAlertSession) return false;
      }
      const playedEn = await playCustomAudio(customAudioEnUrl, volume);
      if (sessionId !== globalAlertSession) return false;
      played = played || playedEn;
    }

    await new Promise((r) => setTimeout(r, 400));
    if (sessionId !== globalAlertSession) return false;
    await playStationClosingChime(volume);
    return played;
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

export type ManualAnnouncementType =
  | 'auto'           // Cek MP3 dulu jika ada, atau suara boarding resmi
  | 'boarding'       // Panggilan Keberangkatan / Boarding
  | 'gate_soon'      // Gate In Dibuka 2 Menit Lagi
  | 'gate_opened'    // Gate In Resmi Dibuka
  | 'last_call'      // Panggilan Terakhir (Gate Segera Ditutup)
  | 'custom_mp3'     // File rekaman MP3 terunggah
  | 'slot_pre_open'  // Slot 2 Menit Sebelum Buka
  | 'slot_gate_open' // Slot Saat Gate Dibuka
  | 'slot_closing'   // Slot Batas Akhir / Panggilan Terakhir
  | (string & {});   // Custom alert ID (misal custom_xxx) atau identifier lainnya

export type ManualAudioPhase = 'idle' | 'chime_start' | 'announcing' | 'chime_end';

let currentManualCancelToken = 0;

/**
 * Membatalkan / menghentikan pemutaran audio manual (dan otomatis) yang sedang berlangsung.
 */
export function cancelManualAnnouncement(): void {
  stopCurrentAlertAudio();
}

/**
 * Menghasilkan teks pengumuman suara resmi stasiun dalam Bahasa Indonesia.
 */
export function generateStationAnnouncementText(
  schedule: FeederSchedule,
  announcementType: ManualAnnouncementType = 'boarding'
): string {
  const depTime =
    schedule.isDelayed && schedule.delayedDepartureTime
      ? `${schedule.delayedDepartureTime} (keterlambatan ${schedule.delayMinutes || 0} menit)`
      : schedule.departureTime;
  const depSpoken = depTime.replace(':', ' lewat ');
  const trainNo = schedule.feederTrainNo || `Feeder ${schedule.whooshTrainNo}`;
  const whooshNo = schedule.whooshTrainNo;
  const platform = schedule.platform ? `di ${schedule.platform}` : 'di peron keberangkatan';

  if (announcementType === 'gate_soon' || announcementType === 'slot_pre_open') {
    return `Perhatian. Informasi bagi para penumpang Kereta Api Feeder ${trainNo} tujuan Cimahi dan Padalarang, keberangkatan pukul ${depSpoken} WIB yang terkoneksi dengan Kereta Cepat Whoosh nomor ${whooshNo}. Pemeriksaan tiket dan boarding gate in akan segera dibuka dalam 2 menit. Mohon persiapkan tiket fisik atau e-ticket Anda. Terima kasih.`;
  }

  if (announcementType === 'gate_opened' || announcementType === 'slot_gate_open') {
    return `Perhatian. Pemeriksaan tiket dan boarding gate in untuk Kereta Api Feeder ${trainNo} tujuan Cimahi dan Padalarang, keberangkatan pukul ${depSpoken} WIB yang terkoneksi dengan Kereta Cepat Whoosh nomor ${whooshNo} kini telah dibuka. Para penumpang dipersilakan masuk melalui pintu gate dan menuju ${platform}. Terima kasih.`;
  }

  if (announcementType === 'last_call' || announcementType === 'slot_closing') {
    return `Perhatian. Panggilan terakhir untuk para penumpang Kereta Api Feeder ${trainNo} tujuan Cimahi dan Padalarang, keberangkatan pukul ${depSpoken} WIB yang terkoneksi dengan Kereta Cepat Whoosh nomor ${whooshNo}. Pintu gate keberangkatan akan segera ditutup. Para penumpang yang belum masuk dipersilakan segera menuju pintu boarding gate. Terima kasih.`;
  }

  // Default: Panggilan Boarding / Keberangkatan
  return `Perhatian. Panggilan keberangkatan untuk para penumpang Kereta Api Feeder ${trainNo} keberangkatan Stasiun Bandung pukul ${depSpoken} WIB menuju Stasiun Cimahi dan Stasiun Padalarang, terkoneksi dengan Kereta Cepat Whoosh nomor ${whooshNo}. Pemeriksaan tiket dan boarding telah dibuka ${platform}. Para penumpang dipersilakan mempersiapkan tiket dan menuju peron keberangkatan. Semoga perjalanan Anda menyenangkan. Terima kasih.`;
}

/**
 * Berbicara pengumuman resmi stasiun untuk jadwal kereta via Web Speech API.
 */
export function speakManualScheduleAnnouncement(
  schedule: FeederSchedule,
  announcementType: ManualAnnouncementType = 'boarding'
): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }

    try {
      const speakToken = activePlayToken;
      window.speechSynthesis.cancel();

      const text = generateStationAnnouncementText(schedule, announcementType);
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'id-ID';
      utterance.rate = 0.95;
      utterance.pitch = 1.02;

      const idVoice = findBestIndonesianVoice();
      if (idVoice) {
        utterance.voice = idVoice;
      }

      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };

      utterance.onend = done;
      utterance.onerror = done;

      // Watchdog timeout
      setTimeout(done, 18000);

      if (activeSpeechTimer !== null) {
        clearTimeout(activeSpeechTimer);
      }
      activeSpeechTimer = setTimeout(() => {
        activeSpeechTimer = null;
        if (speakToken !== activePlayToken) {
          done();
          return;
        }
        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          done();
        }
      }, 250);
    } catch (e) {
      console.warn('Speech synthesis error in manual announcement:', e);
      resolve();
    }
  });
}

/**
 * Mencari URL audio MP3 yang paling relevan untuk jadwal kereta ini berdasarkan bahasa.
 */
export function getScheduleAudioUrl(
  schedule: FeederSchedule,
  preferredSlot?: string,
  lang: 'id' | 'en' = 'id'
): string | undefined {
  const normSlot = preferredSlot?.replace(/^slot_/, '');

  if (lang === 'en') {
    if (normSlot === 'pre_open' && schedule.audioPreOpenEnUrl) return schedule.audioPreOpenEnUrl;
    if (normSlot === 'gate_open' && schedule.audioGateOpenEnUrl) return schedule.audioGateOpenEnUrl;
    if (normSlot === 'closing' && (schedule.audioClosingEnUrl || schedule.audioEnUrl)) {
      return schedule.audioClosingEnUrl || schedule.audioEnUrl;
    }
    if (normSlot && schedule.customAudioAlerts) {
      const customId = normSlot.startsWith('custom_') ? normSlot.replace('custom_', '') : normSlot;
      const found = schedule.customAudioAlerts.find((c) => c.id === customId || `custom_${c.id}` === normSlot);
      if (found?.audioEnUrl) return found.audioEnUrl;
    }
    return (
      schedule.audioClosingEnUrl ||
      schedule.audioGateOpenEnUrl ||
      schedule.audioPreOpenEnUrl ||
      schedule.audioEnUrl ||
      (schedule.customAudioAlerts && schedule.customAudioAlerts.find((c) => c.audioEnUrl)?.audioEnUrl)
    );
  }

  if (normSlot === 'pre_open' && schedule.audioPreOpenUrl) return schedule.audioPreOpenUrl;
  if (normSlot === 'gate_open' && schedule.audioGateOpenUrl) return schedule.audioGateOpenUrl;
  if (normSlot === 'closing' && (schedule.audioClosingUrl || schedule.audioUrl)) {
    return schedule.audioClosingUrl || schedule.audioUrl;
  }
  if (normSlot && schedule.customAudioAlerts) {
    const customId = normSlot.startsWith('custom_') ? normSlot.replace('custom_', '') : normSlot;
    const found = schedule.customAudioAlerts.find((c) => c.id === customId || `custom_${c.id}` === normSlot);
    if (found?.audioUrl) return found.audioUrl;
  }

  // Fallback priority:
  return (
    schedule.audioClosingUrl ||
    schedule.audioGateOpenUrl ||
    schedule.audioPreOpenUrl ||
    schedule.audioUrl ||
    (schedule.customAudioAlerts && schedule.customAudioAlerts.find((c) => c.audioUrl)?.audioUrl)
  );
}

export interface ManualScheduleAudioOptions {
  announcementType?: ManualAnnouncementType;
  volume?: number;
  preferUploadedAudio?: boolean;
  specificAudioUrl?: string;
  specificAudioEnUrl?: string;
  includeChime?: boolean;
  onPhaseChange?: (phase: ManualAudioPhase) => void;
}

/**
 * Memutar audio pengumuman manual per jadwal di dashboard:
 * 1. Bell Chime Stasiun Pembuka (E5 -> G#5 -> B5 -> E6)
 * 2. Suara Pengumuman Bahasa Indonesia (MP3 jika diunggah / Suara Stasiun Resmi Bahasa Indonesia)
 * 3. Jeda 1.5 detik jika ada versi Bahasa Inggris
 * 4. Suara Pengumuman Bahasa Inggris (MP3 EN jika diunggah)
 * 5. Bell Chime Stasiun Penutup (E6 -> B5 -> G#5 -> E5)
 */
export async function triggerManualScheduleAnnouncement(
  schedule: FeederSchedule,
  options?: ManualScheduleAudioOptions
): Promise<boolean> {
  const volume = options?.volume ?? 0.85;
  const announcementType = options?.announcementType ?? 'auto';
  const includeChime = options?.includeChime !== false;
  const onPhaseChange = options?.onPhaseChange;

  // Batalkan audio sebelumnya (baik auto maupun manual) lalu tangkap token baru
  stopCurrentAlertAudio();
  const thisToken = currentManualCancelToken;
  unlockAudio();

  const isCancelled = () => thisToken !== currentManualCancelToken;
  let bgmLockId: string | null = null;

  try {
    let slotName: string = announcementType;
    if (announcementType === 'gate_soon' || announcementType === 'slot_pre_open') {
      slotName = 'pre_open';
    } else if (announcementType === 'gate_opened' || announcementType === 'slot_gate_open') {
      slotName = 'gate_open';
    } else if (announcementType === 'last_call' || announcementType === 'slot_closing') {
      slotName = 'closing';
    } else if (announcementType === 'boarding') {
      slotName = 'closing';
    }

    const audioUrlId =
      options?.specificAudioUrl !== undefined
        ? options.specificAudioUrl
        : options?.preferUploadedAudio !== false
        ? getScheduleAudioUrl(schedule, slotName, 'id')
        : undefined;

    const audioUrlEn =
      options?.specificAudioEnUrl !== undefined
        ? options.specificAudioEnUrl
        : options?.preferUploadedAudio !== false
        ? getScheduleAudioUrl(schedule, slotName, 'en')
        : undefined;

    // Preload MP3 in parallel while BGM fades out and opening chime plays
    void warmAudioUrl(audioUrlId);
    void warmAudioUrl(audioUrlEn);

    bgmLockId = await pauseBgmForAnnouncement('manual');
    if (isCancelled()) {
      onPhaseChange?.('idle');
      return false;
    }

    // ----------------------------------------------------
    // TAHAP 1: BELL CHIME STASIUN PEMBUKA
    // ----------------------------------------------------
    if (includeChime) {
      onPhaseChange?.('chime_start');
      await playStationChime(volume);

      if (isCancelled()) {
        onPhaseChange?.('idle');
        return false;
      }

      // Jeda alami setelah bell sebelum suara diumumkan (400ms)
      await new Promise((r) => setTimeout(r, 400));
      if (isCancelled()) {
        onPhaseChange?.('idle');
        return false;
      }
    }

    // ----------------------------------------------------
    // TAHAP 2: PENGUMUMAN BAHASA INDONESIA (MP3 ATAU SUARA STASIUN RESMI)
    // ----------------------------------------------------
    onPhaseChange?.('announcing');

    let playedAudioSuccessfully = false;

    if (audioUrlId) {
      playedAudioSuccessfully = await playCustomAudio(audioUrlId, volume);
    }

    // Jika tidak ada MP3 ID atau MP3 gagal putar (atau mode suara), putar speech synthesis resmi
    if (!playedAudioSuccessfully && announcementType !== 'custom_mp3') {
      if (isCancelled()) {
        onPhaseChange?.('idle');
        return false;
      }
      await speakManualScheduleAnnouncement(schedule, announcementType);
    }

    if (isCancelled()) {
      onPhaseChange?.('idle');
      return false;
    }

    // ----------------------------------------------------
    // TAHAP 3: JEDA 1.5 DETIK LALU AUDIO BAHASA INGGRIS (JIKA ADA)
    // ----------------------------------------------------
    if (audioUrlEn) {
      // Jeda tepat 1.5 detik (1500 ms) setelah audio Indonesia selesai
      await new Promise((r) => setTimeout(r, 1500));
      if (isCancelled()) {
        onPhaseChange?.('idle');
        return false;
      }
      await playCustomAudio(audioUrlEn, volume);
    }

    if (isCancelled()) {
      onPhaseChange?.('idle');
      return false;
    }

    if (includeChime) {
      // Jeda alami setelah suara selesai sebelum bell penutup (400ms)
      await new Promise((r) => setTimeout(r, 400));
      if (isCancelled()) {
        onPhaseChange?.('idle');
        return false;
      }

      // ----------------------------------------------------
      // TAHAP 4: BELL CHIME STASIUN PENUTUP
      // ----------------------------------------------------
      onPhaseChange?.('chime_end');
      await playStationClosingChime(volume);
    }

    onPhaseChange?.('idle');
    return true;
  } catch (err) {
    console.warn('Error in triggerManualScheduleAnnouncement:', err);
    onPhaseChange?.('idle');
    return false;
  } finally {
    releaseBgmFromAnnouncement(bgmLockId);
  }
}

