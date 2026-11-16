import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Volume2,
} from 'lucide-react';
import { FeederSchedule } from '../data/scheduleData';
import { AppSettings } from '../services/scheduleService';
import {
  AudioMeterReading,
  connectAudioElementToMeter,
  ensureAudioContextReady,
  resetAudioMeterPeakHold,
  resolvePlayableAudioSrc,
  subscribeAudioMeter,
} from '../utils/audioAlert';

interface ServerAudioAnalysis {
  key: string;
  fileName: string;
  bytes: number;
  durationSec: number | null;
  integratedLufs: number | null;
  lraLu: number | null;
  truePeakDbfs: number | null;
  momentaryMaxLufs: number | null;
  normalizedVersion: string | null;
  targetVersion: string;
}

interface SelectableAudioItem {
  key: string;
  label: string;
  streamUrl: string;
}

interface AdminAudioDecibelMonitorProps {
  schedules: FeederSchedule[];
  appSettings: AppSettings | null;
  testVolume: number;
  onTestVolumeChange: (vol: number) => void;
  onStopAllAudio: () => void;
  externalActivePlaying: boolean;
}

function dbfsToPercent(dbfs: number): number {
  const clamped = Math.max(-60, Math.min(0, dbfs));
  return ((clamped + 60) / 60) * 100;
}

function extractStreamKey(url?: string): string | null {
  if (!url) return null;
  const match = url.match(/\/api\/audio\/stream\/([^/?]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export const AdminAudioDecibelMonitor: React.FC<AdminAudioDecibelMonitorProps> = ({
  schedules,
  appSettings,
  testVolume,
  onTestVolumeChange,
  onStopAllAudio,
  externalActivePlaying,
}) => {
  const [meter, setMeter] = useState<AudioMeterReading>({
    isActive: false,
    rmsDbfs: -60,
    peakDbfs: -60,
    maxPeakHoldDbfs: -60,
    label: '',
    sourceType: 'none',
  });

  const [selectedKey, setSelectedKey] = useState<string>('universal_pre_open');
  const [analyzing, setAnalyzing] = useState(false);
  const [analysis, setAnalysis] = useState<ServerAudioAnalysis | null>(null);
  const [analysisError, setAnalysisError] = useState<string>('');
  const [localPlayingKey, setLocalPlayingKey] = useState<string | null>(null);

  const localAudioRef = useRef<HTMLAudioElement | null>(null);
  const localDetachRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const unsub = subscribeAudioMeter((reading) => {
      setMeter(reading);
    });
    return () => {
      unsub();
    };
  }, []);

  const stopLocalPlayer = () => {
    if (localDetachRef.current) {
      localDetachRef.current();
      localDetachRef.current = null;
    }
    if (localAudioRef.current) {
      try {
        localAudioRef.current.onended = null;
        localAudioRef.current.onerror = null;
        localAudioRef.current.pause();
        localAudioRef.current.removeAttribute('src');
        localAudioRef.current.load();
      } catch {
        // ignore
      }
      localAudioRef.current = null;
    }
    setLocalPlayingKey(null);
  };

  useEffect(() => {
    if (externalActivePlaying) {
      stopLocalPlayer();
    }
  }, [externalActivePlaying]);

  useEffect(() => {
    return () => {
      stopLocalPlayer();
    };
  }, []);

  // Build deduplicated list of streamable audio files available in DB
  const selectableAudios = useMemo<SelectableAudioItem[]>(() => {
    const seen = new Set<string>();
    const list: SelectableAudioItem[] = [];

    const addIfValid = (url?: string, label?: string) => {
      const k = extractStreamKey(url);
      if (!k || !url || seen.has(k)) return;
      seen.add(k);
      list.push({ key: k, label: label || k, streamUrl: url });
    };

    if (appSettings?.universalPreOpenUrl) {
      addIfValid(
        appSettings.universalPreOpenUrl,
        `Universal 2m Sblm Buka (${appSettings.universalPreOpenFileName || 'ID'})`
      );
    }
    if (appSettings?.universalPreOpenEnUrl) {
      addIfValid(
        appSettings.universalPreOpenEnUrl,
        `Universal 2m Sblm Buka EN (${appSettings.universalPreOpenEnFileName || 'EN'})`
      );
    }

    for (const s of schedules) {
      addIfValid(s.audioPreOpenUrl, `${s.whooshTrainNo} • 2m Sblm Buka (${s.audioPreOpenFileName || 'ID'})`);
      addIfValid(s.audioGateOpenUrl, `${s.whooshTrainNo} • Gate Dibuka (${s.audioGateOpenFileName || 'ID'})`);
      addIfValid(s.audioClosingUrl || s.audioUrl, `${s.whooshTrainNo} • Closing (${s.audioClosingFileName || s.audioFileName || 'ID'})`);
      if (s.customAudioAlerts) {
        for (const ca of s.customAudioAlerts) {
          addIfValid(ca.audioUrl, `${s.whooshTrainNo} • ${ca.label} (${ca.audioFileName || 'ID'})`);
        }
      }
    }

    return list;
  }, [schedules, appSettings]);

  useEffect(() => {
    if (selectableAudios.length > 0 && !selectableAudios.some((a) => a.key === selectedKey)) {
      setSelectedKey(selectableAudios[0].key);
    }
  }, [selectableAudios, selectedKey]);

  const handleAnalyzeSelected = async () => {
    if (!selectedKey) return;
    setAnalyzing(true);
    setAnalysisError('');
    try {
      const res = await fetch(`/api/audio/analyze/${encodeURIComponent(selectedKey)}`);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Gagal menganalisa file audio');
      }
      setAnalysis(data);
    } catch (err: any) {
      setAnalysisError(err?.message || 'Gagal menganalisa desibel file');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleTogglePlaySelected = async () => {
    const target = selectableAudios.find((a) => a.key === selectedKey);
    if (!target) return;

    if (localPlayingKey === target.key) {
      stopLocalPlayer();
      return;
    }

    onStopAllAudio();
    stopLocalPlayer();

    const playableSrc = await resolvePlayableAudioSrc(target.streamUrl);
    await ensureAudioContextReady();

    const aud = new Audio();
    aud.preload = 'auto';
    const detach = connectAudioElementToMeter(aud, testVolume, target.label, playableSrc);
    localDetachRef.current = detach;
    localAudioRef.current = aud;

    aud.onended = () => {
      stopLocalPlayer();
    };
    aud.onerror = () => {
      stopLocalPlayer();
      setAnalysisError('Gagal memutar audio untuk pengukuran live.');
    };
    aud.src = playableSrc;
    aud.playbackRate = 1;
    aud.defaultPlaybackRate = 1;
    aud.play().then(() => {
      setLocalPlayingKey(target.key);
    }).catch(() => {
      stopLocalPlayer();
    });
  };

  const handleStopEverything = () => {
    stopLocalPlayer();
    onStopAllAudio();
  };

  const rmsPct = dbfsToPercent(meter.rmsDbfs);
  const peakPct = dbfsToPercent(meter.peakDbfs);
  const holdPct = dbfsToPercent(meter.maxPeakHoldDbfs);
  const safeThresholdPct = dbfsToPercent(-2.0); // 96.7%

  const hasMeasuredPeak = meter.maxPeakHoldDbfs > -59.5;
  const isOverload = meter.maxPeakHoldDbfs > -0.5;
  const isNearLimit = meter.maxPeakHoldDbfs > -2.0 && meter.maxPeakHoldDbfs <= -0.5;

  const isAnyPlaying = meter.isActive || Boolean(localPlayingKey) || externalActivePlaying;

  return (
    <div className="bg-gradient-to-br from-[#07142b] via-[#091936] to-[#061124] border-2 border-cyan-600/70 rounded-2xl p-4 sm:p-5 shadow-[0_0_25px_rgba(6,182,212,0.16)] space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 border ${
              meter.isActive
                ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300 shadow-[0_0_15px_rgba(34,211,238,0.35)]'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
          >
            <Activity className={`w-5 h-5 ${meter.isActive ? 'animate-pulse' : ''}`} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm sm:text-base font-black text-white tracking-wide">
                Monitor Desibel Output Audio (Cek Mixer TOA)
              </h3>
              {!hasMeasuredPeak && !meter.isActive ? (
                <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-400 text-[10px] font-bold uppercase tracking-wider">
                  Standby
                </span>
              ) : isOverload ? (
                <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400 text-rose-300 text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                  <ShieldAlert className="w-3 h-3" />
                  Overload (&gt; -0.5 dBFS)
                </span>
              ) : isNearLimit ? (
                <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400 text-amber-300 text-[10px] font-black uppercase tracking-wider">
                  Mendekati Batas (&gt; -2 dBFS)
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400 text-emerald-300 text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3" />
                  Aman Untuk Mixer TOA
                </span>
              )}
            </div>
            <p className="text-[11px] text-blue-200/75 mt-0.5 truncate">
              {meter.isActive && meter.label
                ? `Sedang mengukur: ${meter.label}`
                : 'Putar audio jadwal/universal di dashboard atau pilih file di bawah untuk memantau desibel (dBFS) secara langsung.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-end sm:self-center flex-shrink-0">
          {isAnyPlaying && (
            <button
              type="button"
              onClick={handleStopEverything}
              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow"
            >
              <Square className="w-3.5 h-3.5 fill-white" />
              <span>Stop</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => resetAudioMeterPeakHold()}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            title="Reset angka Peak Tertinggi (Max Hold)"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Peak</span>
          </button>
        </div>
      </div>

      {/* Real-time dBFS Bar & Metrics */}
      <div className="bg-[#040c1b] border border-blue-900/80 rounded-xl p-3.5 space-y-3">
        {/* dB Scale Bar */}
        <div className="space-y-1.5">
          <div className="relative h-5 bg-slate-950 rounded-lg overflow-hidden border border-slate-800">
            {/* Background danger zone tint (> -2 dBFS) */}
            <div
              className="absolute top-0 bottom-0 right-0 bg-rose-950/60"
              style={{ left: `${safeThresholdPct}%` }}
            />
            {/* Peak meter fill */}
            <div
              className={`absolute top-0 bottom-0 left-0 transition-[width] duration-75 ${
                meter.peakDbfs > -2
                  ? 'bg-gradient-to-r from-emerald-500 via-amber-400 to-rose-500'
                  : meter.peakDbfs > -12
                  ? 'bg-gradient-to-r from-emerald-500 to-amber-400'
                  : 'bg-emerald-500'
              } opacity-35`}
              style={{ width: `${peakPct}%` }}
            />
            {/* RMS meter fill */}
            <div
              className={`absolute top-0.5 bottom-0.5 left-0 rounded-r transition-[width] duration-75 ${
                meter.rmsDbfs > -2
                  ? 'bg-gradient-to-r from-emerald-500 via-amber-400 to-rose-500'
                  : meter.rmsDbfs > -12
                  ? 'bg-gradient-to-r from-emerald-500 to-amber-400'
                  : 'bg-gradient-to-r from-teal-500 to-emerald-400'
              }`}
              style={{ width: `${rmsPct}%` }}
            />
            {/* Max Peak Hold Tick */}
            {hasMeasuredPeak && (
              <div
                className={`absolute top-0 bottom-0 w-1 ${
                  isOverload ? 'bg-rose-400' : isNearLimit ? 'bg-amber-300' : 'bg-cyan-300'
                }`}
                style={{ left: `calc(${Math.min(99.5, holdPct)}% - 2px)` }}
                title={`Peak Hold: ${meter.maxPeakHoldDbfs.toFixed(1)} dBFS`}
              />
            )}
            {/* Safe Ceiling Guide Line (-2.0 dBFS) */}
            <div
              className="absolute top-0 bottom-0 w-0.5 bg-white/80"
              style={{ left: `${safeThresholdPct}%` }}
              title="Batas aman True Peak TOA: -2.0 dBFS"
            />
          </div>

          <div className="flex justify-between text-[10px] font-mono text-slate-400 px-0.5">
            <span>-60 dB</span>
            <span>-36 dB</span>
            <span>-23 dB (Standar)</span>
            <span>-6 dB</span>
            <span className="text-amber-300 font-bold">-2 dB (Batas Aman)</span>
            <span className="text-rose-400 font-bold">0 dB</span>
          </div>
        </div>

        {/* Numeric Readouts + Test Volume Slider */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 pt-1">
          <div className="bg-[#08152e] border border-blue-900/70 rounded-lg px-3 py-2">
            <div className="text-[10px] text-slate-400 uppercase font-bold">RMS Sekarang</div>
            <div className="text-base font-mono font-black text-cyan-300 mt-0.5">
              {meter.isActive && meter.rmsDbfs > -59.5 ? `${meter.rmsDbfs.toFixed(1)} dBFS` : '--.- dBFS'}
            </div>
          </div>

          <div className="bg-[#08152e] border border-blue-900/70 rounded-lg px-3 py-2">
            <div className="text-[10px] text-slate-400 uppercase font-bold">Peak Sesaat</div>
            <div
              className={`text-base font-mono font-black mt-0.5 ${
                meter.peakDbfs > -2 ? 'text-rose-400' : meter.peakDbfs > -6 ? 'text-amber-300' : 'text-emerald-300'
              }`}
            >
              {meter.isActive && meter.peakDbfs > -59.5 ? `${meter.peakDbfs.toFixed(1)} dBFS` : '--.- dBFS'}
            </div>
          </div>

          <div className="bg-[#08152e] border border-blue-900/70 rounded-lg px-3 py-2">
            <div className="text-[10px] text-slate-400 uppercase font-bold">Max Peak Hold</div>
            <div
              className={`text-base font-mono font-black mt-0.5 ${
                !hasMeasuredPeak
                  ? 'text-slate-500'
                  : isOverload
                  ? 'text-rose-400'
                  : isNearLimit
                  ? 'text-amber-300'
                  : 'text-emerald-300'
              }`}
            >
              {hasMeasuredPeak ? `${meter.maxPeakHoldDbfs.toFixed(1)} dBFS` : '--.- dBFS'}
            </div>
          </div>

          <div className="bg-[#08152e] border border-blue-900/70 rounded-lg px-3 py-2 flex flex-col justify-between">
            <div className="flex items-center justify-between text-[10px] text-slate-400 uppercase font-bold">
              <span className="flex items-center gap-1">
                <Volume2 className="w-3 h-3 text-cyan-400" />
                Volume Siaran
              </span>
              <span className="font-mono tabular-nums text-white">{Math.round(testVolume * 100)}%</span>
            </div>
            <input
              type="range"
              min={10}
              max={100}
              step={1}
              value={Math.round(testVolume * 100)}
              onChange={(e) => onTestVolumeChange(Number(e.target.value) / 100)}
              className="w-full accent-cyan-400 cursor-pointer mt-1.5"
              title="Atur Volume Siaran PIDS (tersinkron ke seluruh display)"
            />
          </div>
        </div>
      </div>

      {/* Server File Loudness Scanner (LUFS & True Peak Check) */}
      <div className="bg-[#050e21] border border-blue-900/70 rounded-xl p-3 sm:p-3.5 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center gap-2.5 justify-between">
          <div className="flex-1 min-w-0">
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
              Pilih File Audio Database Untuk Cek Desibel / Uji Putar:
            </label>
            <select
              value={selectedKey}
              onChange={(e) => {
                setSelectedKey(e.target.value);
                setAnalysisError('');
              }}
              className="w-full bg-[#091834] border border-blue-800 rounded-lg px-3 py-2 text-xs text-white font-medium focus:outline-none focus:border-cyan-400"
            >
              {selectableAudios.length === 0 ? (
                <option value="">Belum ada file MP3 tersimpan</option>
              ) : (
                selectableAudios.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="flex items-center gap-2 flex-wrap pt-1 md:pt-4">
            <button
              type="button"
              onClick={handleAnalyzeSelected}
              disabled={analyzing || selectableAudios.length === 0}
              className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow"
            >
              {analyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Activity className="w-3.5 h-3.5" />}
              <span>{analyzing ? 'Mengukur...' : 'Scan LUFS & Peak File'}</span>
            </button>

            <button
              type="button"
              onClick={handleTogglePlaySelected}
              disabled={selectableAudios.length === 0}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow ${
                localPlayingKey === selectedKey
                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                  : 'bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-black'
              }`}
            >
              {localPlayingKey === selectedKey ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-white" />
                  <span>Hentikan Uji</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-slate-950" />
                  <span>Putar & Pantau Live</span>
                </>
              )}
            </button>
          </div>
        </div>

        {analysisError && (
          <div className="text-xs text-rose-300 bg-rose-950/50 border border-rose-800 rounded-lg px-3 py-2">
            {analysisError}
          </div>
        )}

        {analysis && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1 border-t border-blue-900/60">
            <div className="bg-[#091834] rounded-lg px-2.5 py-2 border border-blue-900/60">
              <div className="text-[10px] text-slate-400">Integrated (I)</div>
              <div className="text-sm font-mono font-black text-cyan-300">
                {analysis.integratedLufs !== null ? `${analysis.integratedLufs} LUFS` : '-'}
              </div>
            </div>
            <div className="bg-[#091834] rounded-lg px-2.5 py-2 border border-blue-900/60">
              <div className="text-[10px] text-slate-400">True Peak</div>
              <div
                className={`text-sm font-mono font-black ${
                  (analysis.truePeakDbfs ?? 0) > -2 ? 'text-rose-400' : 'text-emerald-300'
                }`}
              >
                {analysis.truePeakDbfs !== null ? `${analysis.truePeakDbfs} dBFS` : '-'}
              </div>
            </div>
            <div className="bg-[#091834] rounded-lg px-2.5 py-2 border border-blue-900/60">
              <div className="text-[10px] text-slate-400">Max Momentary</div>
              <div className="text-sm font-mono font-black text-white">
                {analysis.momentaryMaxLufs !== null ? `${analysis.momentaryMaxLufs} LUFS` : '-'}
              </div>
            </div>
            <div className="bg-[#091834] rounded-lg px-2.5 py-2 border border-blue-900/60">
              <div className="text-[10px] text-slate-400">Dinamika (LRA)</div>
              <div className="text-sm font-mono font-black text-amber-200">
                {analysis.lraLu !== null ? `${analysis.lraLu} LU` : '-'}
              </div>
            </div>
            <div className="bg-[#091834] rounded-lg px-2.5 py-2 border border-blue-900/60 col-span-2 sm:col-span-1 flex flex-col justify-center">
              <div className="text-[10px] text-slate-400">Status File</div>
              {(analysis.truePeakDbfs ?? 0) <= -2 ? (
                <div className="text-xs font-black text-emerald-300 flex items-center gap-1 mt-0.5">
                  <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Asli • Peak Aman</span>
                </div>
              ) : (
                <div className="text-xs font-bold text-amber-300 mt-0.5">Peak &gt; -2 dBFS</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
