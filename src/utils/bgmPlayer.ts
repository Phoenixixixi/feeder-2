/**
 * Dedicated Background Music (BGM) Player Engine for PIDS KA Feeder.
 *
 * Features:
 * - Multi-track MP3 looping playlist (sequential or shuffle) using direct HTTP Range streaming (low RAM)
 * - Supports "all_day" (24h loop) or custom time ranges ("HH:mm" - "HH:mm", including overnight ranges)
 * - Independent volume control separate from announcement masterVolume
 * - Smooth wall-clock fade-out & pause whenever an announcement starts, preserving track position
 * - Smooth wall-clock fade-in resume after the announcement finishes + brief natural gap
 * - Self-healing stall/freeze/network-drop watchdog & missed-ended recovery for 24/7 operation without browser refresh
 * - Cross-tab ownership support so having both '/' and '/admin' open never plays duplicate BGM
 */

import type { BgmScheduleMode, BgmTimeRange, BgmTrackItem } from '../services/scheduleService';

export interface BgmPlayerConfig {
  enabled: boolean;
  volume: number; // 0.05 - 1.0
  scheduleMode: BgmScheduleMode;
  timeRanges: BgmTimeRange[];
  tracks: BgmTrackItem[];
  fadeOutMs: number;
  fadeInMs: number;
  resumeDelayMs: number;
  shuffle: boolean;
  canOwnPlayback: boolean; // false when another '/' PIDS tab owns BGM in the same browser
}

export type BgmPlaybackStatus =
  | 'off'
  | 'playing'
  | 'fading_out'
  | 'fading_in'
  | 'paused_for_announcement'
  | 'outside_schedule'
  | 'no_tracks'
  | 'yielded_to_pids'
  | 'autoplay_blocked';

export interface BgmRuntimeState {
  status: BgmPlaybackStatus;
  currentTrackId: string | null;
  currentTrackFileName: string | null;
  currentTrackIndex: number;
  totalEnabledTracks: number;
  volume: number;
  isPlaying: boolean;
}

/**
 * Parses "HH:mm" into minutes since midnight (0..1439), or null if invalid.
 */
export function parseHHMMToMinutes(timeStr?: string | null): number | null {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
}

/**
 * Evaluates whether `now` falls inside the configured BGM playback schedule.
 * Supports:
 * - 'all_day': always active (24 hours)
 * - 'time_ranges': active if within any enabled range (including overnight ranges like 22:00 -> 05:00)
 */
export function isWithinBgmTimeRanges(
  now: Date,
  mode: BgmScheduleMode,
  ranges: BgmTimeRange[]
): boolean {
  if (mode !== 'time_ranges') {
    return true;
  }
  if (!Array.isArray(ranges) || ranges.length === 0) {
    return false;
  }
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  for (const r of ranges) {
    if (!r || r.enabled === false) continue;
    const startMin = parseHHMMToMinutes(r.startTime);
    const endMin = parseHHMMToMinutes(r.endTime);
    if (startMin === null || endMin === null || startMin === endMin) continue;
    if (startMin < endMin) {
      // Standard daytime range, e.g. 05:00 - 22:00
      if (nowMinutes >= startMin && nowMinutes < endMin) {
        return true;
      }
    } else {
      // Overnight range crossing midnight, e.g. 22:00 - 05:00
      if (nowMinutes >= startMin || nowMinutes < endMin) {
        return true;
      }
    }
  }
  return false;
}

function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 0.25;
  return Math.max(0.05, Math.min(1, Number(v.toFixed(3))));
}

function clampMs(ms: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(ms)) return fallback;
  return Math.max(min, Math.min(max, Math.round(ms)));
}

const MAX_ANNOUNCEMENT_LOCK_AGE_MS = 5 * 60 * 1000; // Safety TTL so a leaked lock never silences BGM forever
const STALL_DETECTION_MS = 10000; // Recover if currentTime fails to advance for 10s while unpaused
const STARTUP_TIMEOUT_MS = 15000; // Recover if audio.play() hangs while buffering

let config: BgmPlayerConfig = {
  enabled: false,
  volume: 0.25,
  scheduleMode: 'all_day',
  timeRanges: [],
  tracks: [],
  fadeOutMs: 1200,
  fadeInMs: 1500,
  resumeDelayMs: 500,
  shuffle: false,
  canOwnPlayback: true,
};

let lastEvalDate: Date = new Date();
let bgmAudio: HTMLAudioElement | null = null;
let currentTrackAudioKey: string | null = null;
let currentTrackSrc: string | null = null;
let savedResumeTimeSec = 0;
let consecutiveErrors = 0;
let stallRecoveryAttemptsOnTrack = 0;

let playAttemptId = 0;
let isStartingPlayback = false;
let startupBeganAtMs = 0;
let lastProgressTimeSec = -1;
let lastProgressAtMs = 0;

let fadeTimer: ReturnType<typeof setInterval> | null = null;
let fadeGeneration = 0;
let resumeDelayTimer: ReturnType<typeof setTimeout> | null = null;
let errorSkipTimer: ReturnType<typeof setTimeout> | null = null;
let autoplayUnlockRegistered = false;
let lifecycleListenersRegistered = false;

const activeAnnouncementLocks = new Map<string, number>();
const stateSubscribers = new Set<(state: BgmRuntimeState) => void>();

let runtimeState: BgmRuntimeState = {
  status: 'off',
  currentTrackId: null,
  currentTrackFileName: null,
  currentTrackIndex: -1,
  totalEnabledTracks: 0,
  volume: 0.25,
  isPlaying: false,
};

function getEnabledTracks(): BgmTrackItem[] {
  return [...(config.tracks || [])]
    .filter((t) => t && t.enabled !== false && Boolean(t.audioKey))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function resolveTrackStreamUrl(track: BgmTrackItem): string {
  if (track.streamUrl && track.streamUrl.trim()) {
    return track.streamUrl.trim();
  }
  const version = track.updatedAt ? `?v=${encodeURIComponent(track.updatedAt)}` : '';
  return `/api/audio/stream/${encodeURIComponent(track.audioKey)}${version}`;
}

function pruneExpiredAnnouncementLocks(): void {
  if (activeAnnouncementLocks.size === 0) return;
  const nowMs = Date.now();
  for (const [lockId, acquiredAt] of activeAnnouncementLocks.entries()) {
    if (nowMs - acquiredAt > MAX_ANNOUNCEMENT_LOCK_AGE_MS) {
      activeAnnouncementLocks.delete(lockId);
    }
  }
}

function emitState(partial?: Partial<BgmRuntimeState>) {
  const enabledTracks = getEnabledTracks();
  const currentIdx = currentTrackAudioKey
    ? enabledTracks.findIndex((t) => t.audioKey === currentTrackAudioKey)
    : -1;
  const activeTrack = currentIdx >= 0 ? enabledTracks[currentIdx] : null;

  runtimeState = {
    ...runtimeState,
    ...partial,
    currentTrackId: activeTrack ? activeTrack.id : partial?.currentTrackId ?? null,
    currentTrackFileName: activeTrack ? activeTrack.fileName : partial?.currentTrackFileName ?? null,
    currentTrackIndex: currentIdx,
    totalEnabledTracks: enabledTracks.length,
    volume: config.volume,
    isPlaying: Boolean(bgmAudio && !bgmAudio.paused && !bgmAudio.ended),
  };

  const snapshot = { ...runtimeState };
  stateSubscribers.forEach((cb) => {
    try {
      cb(snapshot);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function getBgmRuntimeState(): BgmRuntimeState {
  return { ...runtimeState };
}

export function subscribeBgmState(cb: (state: BgmRuntimeState) => void): () => void {
  stateSubscribers.add(cb);
  cb({ ...runtimeState });
  return () => {
    stateSubscribers.delete(cb);
  };
}

function stopFadeTimer() {
  if (fadeTimer !== null) {
    clearInterval(fadeTimer);
    fadeTimer = null;
  }
}

function clearResumeDelayTimer() {
  if (resumeDelayTimer !== null) {
    clearTimeout(resumeDelayTimer);
    resumeDelayTimer = null;
  }
}

function clearErrorSkipTimer() {
  if (errorSkipTimer !== null) {
    clearTimeout(errorSkipTimer);
    errorSkipTimer = null;
  }
}

function markProgress(currentTimeSec: number) {
  lastProgressTimeSec = currentTimeSec;
  lastProgressAtMs = Date.now();
  if (Number.isFinite(currentTimeSec) && currentTimeSec > 0) {
    savedResumeTimeSec = currentTimeSec;
  }
}

/**
 * Smoothly ramps `audio.volume` from its current level to `targetVolume` over `durationMs`
 * using wall-clock elapsed time (immune to background tab setInterval throttling).
 * Resolves `true` if the ramp completed uninterrupted, `false` if superseded by a newer ramp.
 */
function rampBgmVolume(
  audio: HTMLAudioElement,
  targetVolume: number,
  durationMs: number
): Promise<boolean> {
  stopFadeTimer();
  const myGen = ++fadeGeneration;
  const clampedTarget = Math.max(0, Math.min(1, targetVolume));
  const startVolume = Math.max(0, Math.min(1, Number.isFinite(audio.volume) ? audio.volume : 0));

  if (durationMs <= 30 || Math.abs(clampedTarget - startVolume) < 0.004) {
    try {
      audio.volume = clampedTarget;
    } catch {
      // ignore
    }
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const startedAt = Date.now();
    const stepMs = 25;

    fadeTimer = setInterval(() => {
      if (myGen !== fadeGeneration || bgmAudio !== audio) {
        stopFadeTimer();
        resolve(false);
        return;
      }
      const elapsed = Math.max(0, Date.now() - startedAt);
      const linear = Math.min(1, elapsed / durationMs);
      // Smooth sine ease-in-out curve for natural station audio fade
      const eased = 0.5 - 0.5 * Math.cos(Math.PI * linear);
      const nextVol = Math.max(0, Math.min(1, startVolume + (clampedTarget - startVolume) * eased));
      try {
        audio.volume = nextVol;
      } catch {
        // ignore
      }
      if (linear >= 1) {
        stopFadeTimer();
        try {
          audio.volume = clampedTarget;
        } catch {
          // ignore
        }
        resolve(true);
      }
    }, stepMs);
  });
}

function pickNextTrack(enabledTracks: BgmTrackItem[], currentKey: string | null): BgmTrackItem | null {
  if (enabledTracks.length === 0) return null;
  if (enabledTracks.length === 1) return enabledTracks[0];

  const currentIdx = currentKey
    ? enabledTracks.findIndex((t) => t.audioKey === currentKey)
    : -1;

  if (config.shuffle) {
    const candidates = enabledTracks.filter((_, i) => i !== currentIdx);
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    return chosen || enabledTracks[0];
  }

  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % enabledTracks.length : 0;
  return enabledTracks[nextIdx];
}

function shouldPlayNow(now: Date = lastEvalDate): {
  allowed: boolean;
  reason: BgmPlaybackStatus;
} {
  pruneExpiredAnnouncementLocks();
  if (!config.enabled) {
    return { allowed: false, reason: 'off' };
  }
  const enabledTracks = getEnabledTracks();
  if (enabledTracks.length === 0) {
    return { allowed: false, reason: 'no_tracks' };
  }
  if (!config.canOwnPlayback) {
    return { allowed: false, reason: 'yielded_to_pids' };
  }
  if (!isWithinBgmTimeRanges(now, config.scheduleMode, config.timeRanges)) {
    return { allowed: false, reason: 'outside_schedule' };
  }
  if (activeAnnouncementLocks.size > 0) {
    return { allowed: false, reason: 'paused_for_announcement' };
  }
  return { allowed: true, reason: 'playing' };
}

function registerAutoplayUnlockOnce() {
  if (autoplayUnlockRegistered || typeof window === 'undefined') return;
  autoplayUnlockRegistered = true;
  const onInteract = () => {
    autoplayUnlockRegistered = false;
    window.removeEventListener('click', onInteract);
    window.removeEventListener('touchstart', onInteract);
    window.removeEventListener('keydown', onInteract);
    if (runtimeState.status === 'autoplay_blocked') {
      void evaluateBgmPlayback(lastEvalDate, true);
    }
  };
  window.addEventListener('click', onInteract, { passive: true });
  window.addEventListener('touchstart', onInteract, { passive: true });
  window.addEventListener('keydown', onInteract, { passive: true });
}

function ensureLifecycleListeners() {
  if (lifecycleListenersRegistered || typeof window === 'undefined') return;
  lifecycleListenersRegistered = true;
  window.addEventListener('online', () => {
    if (shouldPlayNow(lastEvalDate).allowed && (!bgmAudio || bgmAudio.paused || bgmAudio.error)) {
      consecutiveErrors = 0;
      stallRecoveryAttemptsOnTrack = 0;
      void evaluateBgmPlayback(lastEvalDate, true);
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        tickBgmSchedule(lastEvalDate);
      }
    });
  }
}

function destroyBgmAudioElement() {
  stopFadeTimer();
  fadeGeneration++;
  if (bgmAudio) {
    try {
      bgmAudio.onended = null;
      bgmAudio.onerror = null;
      bgmAudio.onplaying = null;
      bgmAudio.ontimeupdate = null;
      bgmAudio.pause();
      bgmAudio.removeAttribute('src');
      bgmAudio.load();
    } catch {
      // ignore
    }
    bgmAudio = null;
  }
  currentTrackSrc = null;
}

function scheduleErrorRecovery(advanceTrack: boolean) {
  const check = shouldPlayNow(lastEvalDate);
  if (!check.allowed) {
    emitState({ status: check.reason, isPlaying: false });
    return;
  }
  const enabledTracks = getEnabledTracks();
  if (enabledTracks.length === 0) {
    emitState({ status: 'no_tracks', isPlaying: false });
    return;
  }

  consecutiveErrors++;
  clearErrorSkipTimer();
  // Back off 12s only after trying every enabled track once, otherwise retry swiftly (900ms)
  const delayMs = consecutiveErrors >= enabledTracks.length ? 12000 : 900;
  if (consecutiveErrors >= enabledTracks.length) {
    consecutiveErrors = 0;
  }

  errorSkipTimer = setTimeout(() => {
    errorSkipTimer = null;
    const recheck = shouldPlayNow(lastEvalDate);
    if (!recheck.allowed) return;
    const latestTracks = getEnabledTracks();
    if (latestTracks.length === 0) return;

    let targetTrack: BgmTrackItem | null = null;
    if (!advanceTrack && currentTrackAudioKey) {
      targetTrack = latestTracks.find((t) => t.audioKey === currentTrackAudioKey) || null;
    }
    if (!targetTrack) {
      targetTrack = pickNextTrack(latestTracks, currentTrackAudioKey);
      savedResumeTimeSec = 0;
      stallRecoveryAttemptsOnTrack = 0;
    }

    if (targetTrack) {
      void playTrack(targetTrack, {
        withFadeIn: false,
        forceReload: true,
        seekToSec: advanceTrack ? 0 : savedResumeTimeSec,
      });
    }
  }, delayMs);
}

function ensureBgmAudioElement(forceRecreate = false): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  ensureLifecycleListeners();

  if (forceRecreate || (bgmAudio && bgmAudio.error)) {
    destroyBgmAudioElement();
  }

  if (!bgmAudio) {
    const audio = new Audio();
    // Stream on-demand without loading entire playlist into browser RAM
    audio.preload = 'metadata';
    audio.loop = false;
    audio.volume = 0;

    audio.onplaying = () => {
      if (bgmAudio !== audio) return;
      consecutiveErrors = 0;
      stallRecoveryAttemptsOnTrack = 0;
      markProgress(audio.currentTime);
    };

    audio.ontimeupdate = () => {
      if (bgmAudio !== audio) return;
      if (Math.abs(audio.currentTime - lastProgressTimeSec) >= 0.25) {
        markProgress(audio.currentTime);
      }
    };

    audio.onended = () => {
      if (bgmAudio !== audio) return;
      savedResumeTimeSec = 0;
      stallRecoveryAttemptsOnTrack = 0;
      const check = shouldPlayNow(lastEvalDate);
      if (!check.allowed) {
        emitState({ status: check.reason, isPlaying: false });
        return;
      }
      const enabledTracks = getEnabledTracks();
      const nextTrack = pickNextTrack(enabledTracks, currentTrackAudioKey);
      if (!nextTrack) {
        emitState({ status: 'no_tracks', isPlaying: false });
        return;
      }
      void playTrack(nextTrack, { withFadeIn: false, forceReload: false, seekToSec: 0 });
    };

    audio.onerror = () => {
      if (bgmAudio !== audio) return;
      isStartingPlayback = false;
      destroyBgmAudioElement();
      scheduleErrorRecovery(true);
    };

    bgmAudio = audio;
  }
  return bgmAudio;
}

interface PlayTrackOptions {
  withFadeIn: boolean;
  forceReload?: boolean;
  seekToSec?: number;
}

async function playTrack(track: BgmTrackItem, opts: PlayTrackOptions): Promise<void> {
  const { withFadeIn, forceReload = false, seekToSec } = opts;
  const audio = ensureBgmAudioElement(forceReload);
  if (!audio) return;

  const check = shouldPlayNow(lastEvalDate);
  if (!check.allowed) {
    emitState({ status: check.reason, isPlaying: false });
    return;
  }

  const myAttempt = ++playAttemptId;
  isStartingPlayback = true;
  startupBeganAtMs = Date.now();
  clearErrorSkipTimer();

  const nextSrc = resolveTrackStreamUrl(track);
  const isSameSrc = !forceReload && currentTrackSrc === nextSrc && Boolean(audio.src) && !audio.error;

  if (currentTrackAudioKey !== track.audioKey) {
    savedResumeTimeSec = 0;
    stallRecoveryAttemptsOnTrack = 0;
  }

  currentTrackAudioKey = track.audioKey;
  currentTrackSrc = nextSrc;

  if (!isSameSrc) {
    try {
      audio.src = nextSrc;
      const startSec =
        typeof seekToSec === 'number' && Number.isFinite(seekToSec) && seekToSec > 0 ? seekToSec : 0;
      audio.currentTime = startSec;
    } catch {
      // ignore initial seek before metadata; will seek after play/loadedmetadata if needed
    }
  } else if (audio.ended) {
    try {
      audio.currentTime = 0;
      savedResumeTimeSec = 0;
    } catch {
      // ignore
    }
  }

  audio.playbackRate = 1;
  audio.defaultPlaybackRate = 1;

  const targetVol = clampVolume(config.volume);
  if (withFadeIn) {
    audio.volume = 0;
  } else {
    audio.volume = targetVol;
  }

  try {
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      await playPromise;
    }
  } catch (err: any) {
    if (myAttempt !== playAttemptId) {
      return;
    }
    isStartingPlayback = false;
    const name = String(err?.name || '');
    if (name === 'NotAllowedError') {
      registerAutoplayUnlockOnce();
      emitState({ status: 'autoplay_blocked', isPlaying: false });
      return;
    }
    // Any other failure (network drop, AbortError, broken stream element): destroy & auto-recover cleanly
    destroyBgmAudioElement();
    scheduleErrorRecovery(name !== 'AbortError');
    return;
  }

  if (myAttempt !== playAttemptId) {
    return;
  }
  isStartingPlayback = false;

  // Apply deferred seek if we reloaded after a mid-song stall
  if (
    !isSameSrc &&
    typeof seekToSec === 'number' &&
    Number.isFinite(seekToSec) &&
    seekToSec > 1 &&
    audio.currentTime < 1
  ) {
    try {
      if (!Number.isFinite(audio.duration) || seekToSec < audio.duration - 2) {
        audio.currentTime = seekToSec;
      }
    } catch {
      // ignore seek failure on unseekable stream
    }
  }

  markProgress(audio.currentTime);

  // Re-check in case an announcement arrived during audio.play() startup
  const postCheck = shouldPlayNow(lastEvalDate);
  if (!postCheck.allowed) {
    audio.pause();
    audio.volume = 0;
    emitState({ status: postCheck.reason, isPlaying: false });
    return;
  }

  if (withFadeIn) {
    emitState({ status: 'fading_in', isPlaying: true });
    const completed = await rampBgmVolume(audio, clampVolume(config.volume), config.fadeInMs);
    if (completed && myAttempt === playAttemptId && shouldPlayNow(lastEvalDate).allowed && !audio.paused) {
      emitState({ status: 'playing', isPlaying: true });
    }
  } else {
    emitState({ status: 'playing', isPlaying: true });
  }
}

async function fadeOutAndPause(nextStatus: BgmPlaybackStatus, durationMs = config.fadeOutMs): Promise<void> {
  clearResumeDelayTimer();
  clearErrorSkipTimer();
  playAttemptId++;
  isStartingPlayback = false;

  const audio = bgmAudio;
  if (!audio || audio.paused) {
    stopFadeTimer();
    fadeGeneration++;
    emitState({ status: nextStatus, isPlaying: false });
    return;
  }

  if (Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
    savedResumeTimeSec = audio.currentTime;
  }

  emitState({ status: 'fading_out', isPlaying: true });
  const completed = await rampBgmVolume(audio, 0, durationMs);
  if (completed && bgmAudio === audio) {
    try {
      if (Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
        savedResumeTimeSec = audio.currentTime;
      }
      audio.pause();
    } catch {
      // ignore
    }
    emitState({ status: nextStatus, isPlaying: false });
  }
}

async function evaluateBgmPlayback(now: Date = lastEvalDate, forceFadeIn = true): Promise<void> {
  lastEvalDate = now;
  const check = shouldPlayNow(now);

  if (!check.allowed) {
    if (bgmAudio && !bgmAudio.paused) {
      await fadeOutAndPause(check.reason, config.fadeOutMs);
    } else {
      playAttemptId++;
      isStartingPlayback = false;
      emitState({ status: check.reason, isPlaying: false });
    }
    return;
  }

  const enabledTracks = getEnabledTracks();
  // Keep currently playing track if still enabled; otherwise switch to next valid track
  const activeTrack = currentTrackAudioKey
    ? enabledTracks.find((t) => t.audioKey === currentTrackAudioKey) || null
    : null;

  // Do not interrupt an already in-flight track startup for the same valid track
  if (isStartingPlayback && activeTrack) {
    return;
  }

  if (bgmAudio && !bgmAudio.paused && !bgmAudio.ended && !bgmAudio.error && activeTrack) {
    // Already playing a valid track — smoothly align volume if slider moved (unless fading)
    const targetVol = clampVolume(config.volume);
    if (
      runtimeState.status !== 'fading_in' &&
      runtimeState.status !== 'fading_out' &&
      Math.abs(bgmAudio.volume - targetVol) > 0.005
    ) {
      void rampBgmVolume(bgmAudio, targetVol, 220);
    }
    if (runtimeState.status !== 'fading_in' && runtimeState.status !== 'fading_out') {
      emitState({ status: 'playing', isPlaying: true });
    }
    return;
  }

  const targetTrack = activeTrack || enabledTracks[0];
  if (!targetTrack) {
    emitState({ status: 'no_tracks', isPlaying: false });
    return;
  }

  await playTrack(targetTrack, { withFadeIn: forceFadeIn });
}

function buildBgmConfigSignature(c: BgmPlayerConfig): string {
  return JSON.stringify({
    enabled: c.enabled,
    volume: c.volume,
    scheduleMode: c.scheduleMode,
    timeRanges: c.timeRanges,
    tracks: (c.tracks || []).map((t) => ({
      id: t.id,
      audioKey: t.audioKey,
      streamUrl: t.streamUrl,
      order: t.order,
      enabled: t.enabled,
      updatedAt: t.updatedAt,
    })),
    fadeOutMs: c.fadeOutMs,
    fadeInMs: c.fadeInMs,
    resumeDelayMs: c.resumeDelayMs,
    shuffle: c.shuffle,
    canOwnPlayback: c.canOwnPlayback,
  });
}

/**
 * Updates BGM configuration (called when AppSettings syncs or user edits settings)
 * and evaluates playback only when configuration actually changed.
 */
export function updateBgmConfig(partial: Partial<BgmPlayerConfig>, now?: Date): void {
  const prevSig = buildBgmConfigSignature(config);
  const prevVolume = config.volume;

  config = {
    ...config,
    ...partial,
    volume: partial.volume !== undefined ? clampVolume(partial.volume) : config.volume,
    fadeOutMs:
      partial.fadeOutMs !== undefined
        ? clampMs(partial.fadeOutMs, 200, 5000, 1200)
        : config.fadeOutMs,
    fadeInMs:
      partial.fadeInMs !== undefined
        ? clampMs(partial.fadeInMs, 200, 6000, 1500)
        : config.fadeInMs,
    resumeDelayMs:
      partial.resumeDelayMs !== undefined
        ? clampMs(partial.resumeDelayMs, 0, 5000, 500)
        : config.resumeDelayMs,
  };

  if (now) {
    lastEvalDate = now;
  }

  const nextSig = buildBgmConfigSignature(config);
  if (nextSig === prevSig) {
    return;
  }

  // If volume changed while actively playing, ramp smoothly right away
  if (
    bgmAudio &&
    !bgmAudio.paused &&
    activeAnnouncementLocks.size === 0 &&
    Math.abs(config.volume - prevVolume) > 0.004 &&
    shouldPlayNow(lastEvalDate).allowed
  ) {
    void rampBgmVolume(bgmAudio, config.volume, 180);
  }

  void evaluateBgmPlayback(lastEvalDate, true);
}

/**
 * Called on the server-synced 1-second clock tick so:
 * 1. Time-range boundaries trigger smooth fade-in / fade-out on the exact minute
 * 2. Silent mid-stream stalls, hung play() calls, missed `ended` events, or stuck volume=0
 *    auto-recover seamlessly without ever requiring a browser refresh.
 */
export function tickBgmSchedule(now: Date): void {
  lastEvalDate = now;
  const check = shouldPlayNow(now);

  if (!check.allowed) {
    if (bgmAudio && !bgmAudio.paused && runtimeState.status !== 'fading_out') {
      void fadeOutAndPause(check.reason, config.fadeOutMs);
    } else if (runtimeState.status !== check.reason && runtimeState.status !== 'fading_out') {
      emitState({ status: check.reason, isPlaying: false });
    }
    return;
  }

  // Case 1: Startup hung while buffering for > STARTUP_TIMEOUT_MS -> reset and recover
  if (isStartingPlayback) {
    if (Date.now() - startupBeganAtMs > STARTUP_TIMEOUT_MS) {
      isStartingPlayback = false;
      playAttemptId++;
      destroyBgmAudioElement();
      scheduleErrorRecovery(true);
    }
    return;
  }

  // Case 2: Error recovery timer already scheduled -> let it fire
  if (errorSkipTimer !== null || resumeDelayTimer !== null) {
    return;
  }

  // Case 3: Browser missed firing `onended` while tab was backgrounded -> advance cleanly
  if (bgmAudio && bgmAudio.ended) {
    savedResumeTimeSec = 0;
    stallRecoveryAttemptsOnTrack = 0;
    const enabledTracks = getEnabledTracks();
    const nextTrack = pickNextTrack(enabledTracks, currentTrackAudioKey);
    if (nextTrack) {
      void playTrack(nextTrack, { withFadeIn: false, forceReload: false, seekToSec: 0 });
    }
    return;
  }

  // Case 4: Not playing (paused or not yet created) and not blocked by autoplay policy -> start/resume
  if (!bgmAudio || bgmAudio.paused) {
    if (runtimeState.status !== 'autoplay_blocked') {
      void evaluateBgmPlayback(now, true);
    }
    return;
  }

  // Case 5: Element is unpaused — monitor real currentTime progress to detect silent stream stalls!
  const nowMs = Date.now();
  const curTime = Number.isFinite(bgmAudio.currentTime) ? bgmAudio.currentTime : 0;

  if (Math.abs(curTime - lastProgressTimeSec) >= 0.25) {
    markProgress(curTime);
  } else if (lastProgressAtMs > 0 && nowMs - lastProgressAtMs >= STALL_DETECTION_MS) {
    // Stream froze silently for >= 10 seconds -> self-heal by recreating Audio element!
    stallRecoveryAttemptsOnTrack++;
    const shouldSkipTrack = stallRecoveryAttemptsOnTrack > 2;
    const resumeAt = shouldSkipTrack ? 0 : savedResumeTimeSec;
    if (shouldSkipTrack) {
      stallRecoveryAttemptsOnTrack = 0;
      savedResumeTimeSec = 0;
    }

    const enabledTracks = getEnabledTracks();
    const targetTrack = shouldSkipTrack
      ? pickNextTrack(enabledTracks, currentTrackAudioKey)
      : enabledTracks.find((t) => t.audioKey === currentTrackAudioKey) || enabledTracks[0] || null;

    destroyBgmAudioElement();
    if (targetTrack) {
      void playTrack(targetTrack, {
        withFadeIn: true,
        forceReload: true,
        seekToSec: resumeAt,
      });
    }
    return;
  }

  // Case 6: Guard against silent stuck volume (e.g. volume=0 after an interrupted fade)
  if (
    fadeTimer === null &&
    runtimeState.status === 'playing' &&
    Math.abs(bgmAudio.volume - config.volume) > 0.02
  ) {
    void rampBgmVolume(bgmAudio, config.volume, 250);
  }
}

/**
 * Smoothly fades out and pauses BGM before an announcement begins.
 * Returns a lock ID that MUST be passed to `releaseBgmFromAnnouncement(lockId)` when the announcement finishes.
 */
export async function pauseBgmForAnnouncement(label = 'announce'): Promise<string> {
  const lockId = `${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  activeAnnouncementLocks.set(lockId, Date.now());
  clearResumeDelayTimer();
  clearErrorSkipTimer();

  if (bgmAudio && !bgmAudio.paused) {
    await fadeOutAndPause('paused_for_announcement', config.fadeOutMs);
  } else {
    playAttemptId++;
    isStartingPlayback = false;
    if (config.enabled) {
      emitState({ status: 'paused_for_announcement', isPlaying: false });
    }
  }

  return lockId;
}

/**
 * Releases an announcement lock. When no announcements remain active, waits `resumeDelayMs`
 * and smoothly fades BGM back in from the exact paused position.
 */
export function releaseBgmFromAnnouncement(lockId?: string | null): void {
  if (lockId) {
    activeAnnouncementLocks.delete(lockId);
  }

  pruneExpiredAnnouncementLocks();
  if (activeAnnouncementLocks.size > 0) {
    return;
  }

  clearResumeDelayTimer();
  const check = shouldPlayNow(lastEvalDate);
  if (!check.allowed) {
    emitState({ status: check.reason, isPlaying: false });
    return;
  }

  const delay = clampMs(config.resumeDelayMs, 0, 5000, 500);
  if (delay <= 0) {
    void evaluateBgmPlayback(lastEvalDate, true);
    return;
  }

  resumeDelayTimer = setTimeout(() => {
    resumeDelayTimer = null;
    pruneExpiredAnnouncementLocks();
    if (activeAnnouncementLocks.size === 0) {
      void evaluateBgmPlayback(lastEvalDate, true);
    }
  }, delay);
}

/**
 * Completely stops and resets BGM playback (for tests or full teardown).
 */
export function stopBgmCompletely(): void {
  clearResumeDelayTimer();
  clearErrorSkipTimer();
  activeAnnouncementLocks.clear();
  playAttemptId++;
  isStartingPlayback = false;
  consecutiveErrors = 0;
  stallRecoveryAttemptsOnTrack = 0;
  savedResumeTimeSec = 0;
  lastProgressTimeSec = -1;
  lastProgressAtMs = 0;
  destroyBgmAudioElement();
  currentTrackAudioKey = null;
  emitState({ status: 'off', isPlaying: false, currentTrackId: null, currentTrackFileName: null });
}
