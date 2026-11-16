/**
 * Audio Alert Utility using Web Audio API for station chime
 * and Web Speech API for train departure boarding calls in Bahasa Indonesia.
 * Designed for full cross-browser compatibility (Chrome, Safari, Firefox, Edge, Opera, iOS/Android).
 */
import { FeederSchedule } from '../data/scheduleData';

let audioCtx: AudioContext | null = null;
let masterSafetyNode: DynamicsCompressorNode | null = null;
let meterAnalyserNode: AnalyserNode | null = null;
let meterTimeDomainBuf: Float32Array<ArrayBuffer> | null = null;
let activeAudioElement: HTMLAudioElement | null = null;
let activeAudioMeterCleanup: (() => void) | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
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

function getAudioContext(): AudioContext {
  if (!audioCtx) {
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioContextClass();
    masterSafetyNode = null;
    meterAnalyserNode = null;
  }
  // Safari / WebKit can enter 'suspended' or 'interrupted' state
  if (audioCtx.state === 'suspended' || (audioCtx.state as string) === 'interrupted') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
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
 * Smoothly attenuates the last `tailSeconds` (the "Kami siap melayani sepenuh hati" closing phrase)
 * so it matches the main announcement loudness without sudden speaker spikes.
 */
export function attachTailVolumeDucking(
  audio: HTMLAudioElement,
  baseVolume: number,
  gainNode?: GainNode,
  ctx?: AudioContext
): () => void {
  const safeBase = Math.max(0, Math.min(1, baseVolume));
  let isDucking = false;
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
          gainNode.gain.setTargetAtTime(clampedTarget, ctx.currentTime, 0.025);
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
    }, 18);
  };

  const evaluatePosition = () => {
    if (disposed) return;
    const cfg = tailDuckingConfig;
    const dur = audio.duration;
    const canDuck =
      cfg.enabled &&
      cfg.tailPercent < 100 &&
      Number.isFinite(dur) &&
      dur >= Math.max(8, cfg.tailSeconds + 3);

    const inTailWindow = canDuck && audio.currentTime >= dur - cfg.tailSeconds;

    if (inTailWindow && !isDucking) {
      isDucking = true;
      applyVolumeSmooth(safeBase * (cfg.tailPercent / 100));
    } else if (!inTailWindow && isDucking) {
      isDucking = false;
      applyVolumeSmooth(safeBase);
    }
  };

  const onPlay = () => {
    evaluatePosition();
    if (pollTimer === null) {
      pollTimer = setInterval(evaluatePosition, 60);
    }
  };

  const onPauseOrEnded = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (audio.ended || audio.currentTime === 0) {
      isDucking = false;
      applyVolumeSmooth(safeBase, true);
    }
  };

  audio.addEventListener('timeupdate', evaluatePosition);
  audio.addEventListener('seeked', evaluatePosition);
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
    audio.removeEventListener('timeupdate', evaluatePosition);
    audio.removeEventListener('seeked', evaluatePosition);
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
  targetUrl?: string
): () => void {
  const cleanupRateLock = enforceExactPlaybackSpeed(audio);
  const safeVol = Math.max(0, Math.min(1, volume));
  if (meterSubscribers.size === 0) {
    audio.volume = safeVol;
    const cleanupDucking = attachTailVolumeDucking(audio, safeVol);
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

    const cleanupDucking = attachTailVolumeDucking(audio, safeVol, gainNode, ctx);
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
    const cleanupDucking = attachTailVolumeDucking(audio, safeVol);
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
 * Stops any currently active announcement audio or speech synthesis.
 */
export function stopCurrentAlertAudio(): void {
  activePlayToken++;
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
  if (activeBufferSource) {
    try {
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
 * Plays an authentic 4-tone train station melodic chime (E5 -> G#5 -> B5 -> E6).
 */
export function playStationChime(volume = 0.8): Promise<void> {
  return new Promise((resolve) => {
    try {
      const ctx = getAudioContext();
      const now = ctx.currentTime;
      const notes = [
        { freq: 659.25, time: 0.0, duration: 0.4 }, // E5
        { freq: 830.61, time: 0.35, duration: 0.4 }, // G#5
        { freq: 987.77, time: 0.7, duration: 0.45 }, // B5
        { freq: 1318.51, time: 1.1, duration: 0.9 }, // E6
      ];

      const oscNodes: OscillatorNode[] = [];
      const gainNodes: GainNode[] = [];

      notes.forEach(({ freq, time, duration }) => {
        // Oscillator 1 (Warm tone)
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        // Oscillator 2 (Bell overtone)
        const oscOvertone = ctx.createOscillator();
        const gainOvertone = ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + time);

        oscOvertone.type = 'triangle';
        oscOvertone.frequency.setValueAtTime(freq * 2, now + time);

        // Balanced chime envelope aligned with -23 LUFS normalized announcements
        const safeVol = Math.max(0, Math.min(1, volume));
        gain.gain.setValueAtTime(0.0001, now + time);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, safeVol * 0.15), now + time + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + time + duration);

        gainOvertone.gain.setValueAtTime(0.0001, now + time);
        gainOvertone.gain.exponentialRampToValueAtTime(Math.max(0.0002, safeVol * 0.045), now + time + 0.03);
        gainOvertone.gain.exponentialRampToValueAtTime(0.0001, now + time + duration * 0.7);

        const safetyDest = getMasterSafetyNode(ctx);
        osc.connect(gain);
        gain.connect(safetyDest);

        oscOvertone.connect(gainOvertone);
        gainOvertone.connect(safetyDest);

        osc.start(now + time);
        osc.stop(now + time + duration);

        oscOvertone.start(now + time);
        oscOvertone.stop(now + time + duration);

        oscNodes.push(osc, oscOvertone);
        gainNodes.push(gain, gainOvertone);
      });

      const endMeter = beginMeterSession('chime', 'Bell Stasiun Pembuka');
      let finished = false;
      let timerId: ReturnType<typeof setTimeout> | null = null;

      const cleanupChime = () => {
        if (finished) return;
        finished = true;
        activeChimeCleanups.delete(cleanupChime);
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        for (const osc of oscNodes) {
          try {
            osc.stop();
            osc.disconnect();
          } catch {
            // ignore
          }
        }
        for (const g of gainNodes) {
          try {
            g.disconnect();
          } catch {
            // ignore
          }
        }
        endMeter();
        resolve();
      };

      activeChimeCleanups.add(cleanupChime);
      timerId = setTimeout(() => {
        if (finished) return;
        finished = true;
        activeChimeCleanups.delete(cleanupChime);
        endMeter();
        resolve();
      }, 2100);
    } catch (err) {
      console.warn('Audio playback error:', err);
      resolve();
    }
  });
}

/**
 * Plays an authentic closing train station bell/chime (outro chime: E6 -> B5 -> G#5 -> E5).
 */
export function playStationClosingChime(volume = 0.8): Promise<void> {
  return new Promise((resolve) => {
    try {
      const ctx = getAudioContext();
      const now = ctx.currentTime;
      // Melodic descending station outro chime
      const notes = [
        { freq: 1318.51, time: 0.0, duration: 0.38 }, // E6
        { freq: 987.77, time: 0.32, duration: 0.38 },  // B5
        { freq: 830.61, time: 0.65, duration: 0.42 }, // G#5
        { freq: 659.25, time: 1.0, duration: 1.1 },   // E5 (resonant concluding tone)
      ];

      const oscNodes: OscillatorNode[] = [];
      const gainNodes: GainNode[] = [];

      notes.forEach(({ freq, time, duration }) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const oscOvertone = ctx.createOscillator();
        const gainOvertone = ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + time);

        oscOvertone.type = 'triangle';
        oscOvertone.frequency.setValueAtTime(freq * 2, now + time);

        const safeVol = Math.max(0, Math.min(1, volume));
        gain.gain.setValueAtTime(0.0001, now + time);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, safeVol * 0.14), now + time + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + time + duration);

        gainOvertone.gain.setValueAtTime(0.0001, now + time);
        gainOvertone.gain.exponentialRampToValueAtTime(Math.max(0.0002, safeVol * 0.04), now + time + 0.03);
        gainOvertone.gain.exponentialRampToValueAtTime(0.0001, now + time + duration * 0.7);

        const safetyDest = getMasterSafetyNode(ctx);
        osc.connect(gain);
        gain.connect(safetyDest);
        oscOvertone.connect(gainOvertone);
        gainOvertone.connect(safetyDest);

        osc.start(now + time);
        osc.stop(now + time + duration);
        oscOvertone.start(now + time);
        oscOvertone.stop(now + time + duration);

        oscNodes.push(osc, oscOvertone);
        gainNodes.push(gain, gainOvertone);
      });

      const endMeter = beginMeterSession('chime', 'Bell Stasiun Penutup');
      let finished = false;
      let timerId: ReturnType<typeof setTimeout> | null = null;

      const cleanupChime = () => {
        if (finished) return;
        finished = true;
        activeChimeCleanups.delete(cleanupChime);
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        for (const osc of oscNodes) {
          try {
            osc.stop();
            osc.disconnect();
          } catch {
            // ignore
          }
        }
        for (const g of gainNodes) {
          try {
            g.disconnect();
          } catch {
            // ignore
          }
        }
        endMeter();
        resolve();
      };

      activeChimeCleanups.add(cleanupChime);
      timerId = setTimeout(() => {
        if (finished) return;
        finished = true;
        activeChimeCleanups.delete(cleanupChime);
        endMeter();
        resolve();
      }, 2100);
    } catch (err) {
      console.warn('Closing chime error:', err);
      resolve();
    }
  });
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

      setTimeout(() => {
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

      setTimeout(() => {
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
      setTimeout(() => {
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

const MAX_PREFETCHED_BLOBS = 10;
const prefetchedBlobCache = new Map<string, string>();
const prefetchedBlobInflight = new Map<string, Promise<string | null>>();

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

      while (prefetchedBlobCache.size >= MAX_PREFETCHED_BLOBS) {
        const oldestKey = prefetchedBlobCache.keys().next().value;
        if (!oldestKey) break;
        const oldestUrl = prefetchedBlobCache.get(oldestKey);
        prefetchedBlobCache.delete(oldestKey);
        if (oldestUrl) {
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

  const cached = prefetchedBlobCache.get(trimmed);
  if (cached) {
    prefetchedBlobCache.delete(trimmed);
    prefetchedBlobCache.set(trimmed, cached);
    return cached;
  }

  // Always fetch complete MP3 into a local RAM Blob URL first so HTTP Range chunk streaming never glitches timing
  const loader = prefetchedBlobInflight.get(trimmed) || warmAudioUrl(trimmed);
  const resolved = await Promise.race<string | null>([
    loader,
    new Promise<null>((r) => setTimeout(() => r(null), 8000)),
  ]);
  if (resolved) return resolved;

  return trimmed;
}

/**
 * Plays a custom recorded or uploaded audio track (MP3/data URL).
 * Returns true if successfully played, false if playback failed.
 */
export async function playCustomAudio(audioUrl: string, volume = 0.8): Promise<boolean> {
  if (!audioUrl || typeof audioUrl !== 'string' || !audioUrl.trim()) {
    return false;
  }

  stopCurrentAlertAudio();
  const myPlayToken = ++activePlayToken;
  unlockAudio();

  const playableSrc = await resolvePlayableAudioSrc(audioUrl.trim());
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
    const finish = (success: boolean) => {
      if (!settled) {
        settled = true;
        resolve(success);
      }
    };

    const runWebAudioFallback = async () => {
      if (fallbackStarted || settled || myPlayToken !== activePlayToken) {
        finish(false);
        return;
      }
      fallbackStarted = true;
      const webAudioSuccess = await playCustomAudioViaWebAudio(playableSrc, volume, myPlayToken);
      finish(webAudioSuccess);
    };

    try {
      const audio = new Audio();
      audio.preload = 'auto';
      const displayLabel = audioUrl.startsWith('data:')
        ? 'Audio MP3 Terunggah'
        : decodeURIComponent(audioUrl.split('/').pop()?.split('?')[0] || 'Audio MP3');
      const detachMeter = connectAudioElementToMeter(audio, volume, displayLabel, playableSrc);
      activeAudioMeterCleanup = detachMeter;
      activeAudioElement = audio;

      audio.onended = () => {
        if (activeAudioElement === audio) {
          activeAudioElement = null;
        }
        detachMeter();
        if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
        releaseAudioElement(audio);
        finish(true);
      };

      audio.onerror = (e) => {
        if (fallbackStarted || myPlayToken !== activePlayToken) {
          finish(false);
          return;
        }
        console.warn('Audio element error, trying Web Audio API decoding fallback:', e);
        if (activeAudioElement === audio) {
          activeAudioElement = null;
        }
        detachMeter();
        if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
        releaseAudioElement(audio);
        void runWebAudioFallback();
      };

      audio.src = playableSrc;
      audio.playbackRate = 1;
      audio.defaultPlaybackRate = 1;

      const playPromise = audio.play();
      if (playPromise !== undefined) {
        playPromise.catch((err) => {
          if (fallbackStarted || myPlayToken !== activePlayToken) {
            finish(false);
            return;
          }
          console.warn('Audio play() rejected, trying Web Audio fallback:', err);
          if (activeAudioElement === audio) {
            activeAudioElement = null;
          }
          detachMeter();
          if (activeAudioMeterCleanup === detachMeter) activeAudioMeterCleanup = null;
          releaseAudioElement(audio);
          void runWebAudioFallback();
        });
      }
    } catch (err) {
      console.warn('Exception creating Audio element, trying Web Audio:', err);
      void runWebAudioFallback();
    }
  });

  return result;
}

/**
 * Decodes and plays audio via AudioContext buffer source.
 */
async function playCustomAudioViaWebAudio(
  audioUrl: string,
  volume = 0.8,
  expectedToken?: number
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
      try {
        if (activeBufferSource) {
          try {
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

        gainNode.gain.setValueAtTime(safeVol, ctx.currentTime);
        const duckCfg = tailDuckingConfig;
        if (
          duckCfg.enabled &&
          duckCfg.tailPercent < 100 &&
          Number.isFinite(audioBuffer.duration) &&
          audioBuffer.duration >= Math.max(8, duckCfg.tailSeconds + 3)
        ) {
          const duckOffset = Math.max(0.5, audioBuffer.duration - duckCfg.tailSeconds);
          const duckAt = ctx.currentTime + duckOffset;
          const duckTarget = Math.max(0, Math.min(1, safeVol * (duckCfg.tailPercent / 100)));
          gainNode.gain.setValueAtTime(safeVol, Math.max(ctx.currentTime, duckAt - 0.01));
          gainNode.gain.linearRampToValueAtTime(duckTarget, duckAt + 0.07);
        }

        source.buffer = audioBuffer;
        source.playbackRate.setValueAtTime(1, ctx.currentTime);
        source.connect(gainNode);
        gainNode.connect(ctx.destination);
        gainNode.connect(getMeterAnalyserNode(ctx));

        activeBufferSource = source;
        const endMeter = beginMeterSession(
          'mp3_webaudio',
          decodeURIComponent(audioUrl.split('/').pop()?.split('?')[0] || 'Audio MP3')
        );

        source.onended = () => {
          endMeter();
          if (activeBufferSource === source) {
            activeBufferSource = null;
          }
          resolve(true);
        };

        source.start(0);
      } catch (err) {
        console.warn('Web Audio buffer playback error:', err);
        resolve(false);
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
  const sessionId = ++globalAlertSession;
  stopCurrentAlertAudio();

  // Preload MP3 in parallel while opening station chime plays (2.1s)
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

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
  const sessionId = ++globalAlertSession;
  stopCurrentAlertAudio();

  // Preload MP3 in parallel while opening station chime plays (2.1s)
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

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
  const sessionId = ++globalAlertSession;
  stopCurrentAlertAudio();

  // Preload MP3 in parallel while opening station chime plays (2.1s)
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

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

  const sessionId = ++globalAlertSession;
  stopCurrentAlertAudio();

  // Preload MP3 in parallel while opening station chime plays (2.1s)
  void warmAudioUrl(customAudioUrl);
  void warmAudioUrl(customAudioEnUrl);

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
 * Membatalkan / menghentikan pemutaran audio manual yang sedang berlangsung.
 */
export function cancelManualAnnouncement(): void {
  currentManualCancelToken++;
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

      setTimeout(() => {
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
  const onPhaseChange = options?.onPhaseChange;

  // Batalkan audio sebelumnya dan siapkan cancel token baru
  currentManualCancelToken++;
  const thisToken = currentManualCancelToken;
  stopCurrentAlertAudio();
  unlockAudio();

  const isCancelled = () => thisToken !== currentManualCancelToken;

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

    // Preload MP3 in parallel during opening bell chime + 400ms gap (~2.5s)
    void warmAudioUrl(audioUrlId);
    void warmAudioUrl(audioUrlEn);

    // ----------------------------------------------------
    // TAHAP 1: BELL CHIME STASIUN PEMBUKA
    // ----------------------------------------------------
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

    onPhaseChange?.('idle');
    return true;
  } catch (err) {
    console.warn('Error in triggerManualScheduleAnnouncement:', err);
    onPhaseChange?.('idle');
    return false;
  }
}

