import React, { useState, useEffect, useRef } from 'react';
import {
  Music,
  Upload,
  Play,
  Pause,
  Trash2,
  Clock,
  Volume2,
  Plus,
  ArrowUp,
  ArrowDown,
  Shuffle,
  Repeat,
  CheckCircle,
  AlertCircle,
  Loader2,
  Sliders,
} from 'lucide-react';
import {
  AppSettings,
  BgmScheduleMode,
  BgmTimeRange,
  BgmTrackItem,
  updateAppSetting,
  uploadBgmTrack,
  deleteBgmTrack,
} from '../services/scheduleService';
import {
  subscribeBgmState,
  BgmRuntimeState,
  updateBgmConfig,
  pauseBgmForAnnouncement,
  releaseBgmFromAnnouncement,
} from '../utils/bgmPlayer';

interface AdminBackgroundMusicPanelProps {
  appSettings: AppSettings | null;
}

const MAX_BGM_FILE_BYTES = 10.5 * 1024 * 1024; // Safe under MongoDB 16MB BSON doc limit after base64 (~14MB)

function formatDuration(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '--:--';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Gagal membaca file audio.'));
      }
    };
    reader.onerror = () => reject(new Error('Gagal membaca file audio.'));
    reader.readAsDataURL(file);
  });
}

function probeAudioDuration(file: File): Promise<number | undefined> {
  return new Promise((resolve) => {
    try {
      const objectUrl = URL.createObjectURL(file);
      const aud = new Audio();
      let settled = false;
      const done = (val?: number) => {
        if (settled) return;
        settled = true;
        try {
          aud.removeAttribute('src');
          aud.load();
          URL.revokeObjectURL(objectUrl);
        } catch {
          // ignore
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(undefined), 3500);
      aud.onloadedmetadata = () => {
        clearTimeout(timer);
        done(Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : undefined);
      };
      aud.onerror = () => {
        clearTimeout(timer);
        done(undefined);
      };
      aud.src = objectUrl;
    } catch {
      resolve(undefined);
    }
  });
}

export const AdminBackgroundMusicPanel: React.FC<AdminBackgroundMusicPanelProps> = ({
  appSettings,
}) => {
  const [bgmState, setBgmState] = useState<BgmRuntimeState>({
    status: 'off',
    currentTrackId: null,
    currentTrackFileName: null,
    currentTrackIndex: -1,
    totalEnabledTracks: 0,
    volume: 0.25,
    isPlaying: false,
  });

  // Local slider states for smooth dragging without jitter during 6s settings polling
  const [localVolume, setLocalVolume] = useState<number>(
    typeof appSettings?.bgmVolume === 'number' ? appSettings.bgmVolume : 0.25
  );
  const [localFadeOutSec, setLocalFadeOutSec] = useState<number>(
    typeof appSettings?.bgmFadeOutMs === 'number' ? Number((appSettings.bgmFadeOutMs / 1000).toFixed(1)) : 1.2
  );
  const [localFadeInSec, setLocalFadeInSec] = useState<number>(
    typeof appSettings?.bgmFadeInMs === 'number' ? Number((appSettings.bgmFadeInMs / 1000).toFixed(1)) : 1.5
  );
  const [localResumeDelaySec, setLocalResumeDelaySec] = useState<number>(
    typeof appSettings?.bgmResumeDelayMs === 'number'
      ? Number((appSettings.bgmResumeDelayMs / 1000).toFixed(1))
      : 0.5
  );

  const isVolumeDirtyRef = useRef(false);
  const volumeSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFadeDirtyRef = useRef(false);
  const fadeSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [saveFeedback, setSaveFeedback] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Time range form state
  const [newStartTime, setNewStartTime] = useState<string>('05:00');
  const [newEndTime, setNewEndTime] = useState<string>('22:00');
  const [newRangeLabel, setNewRangeLabel] = useState<string>('');

  // Multi-file upload state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<{
    current: number;
    total: number;
    percent: number;
    label: string;
  } | null>(null);
  const [deletingTrackId, setDeletingTrackId] = useState<string | null>(null);

  // Preview audio state (isolated from live BGM; pauses live BGM cleanly during preview)
  const [previewTrackId, setPreviewTrackId] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewBgmLockRef = useRef<string | null>(null);

  useEffect(() => {
    return subscribeBgmState(setBgmState);
  }, []);

  // Sync incoming DB settings to local sliders unless user is actively dragging
  useEffect(() => {
    if (!appSettings) return;
    if (!isVolumeDirtyRef.current && typeof appSettings.bgmVolume === 'number') {
      setLocalVolume(appSettings.bgmVolume);
    }
    if (!isFadeDirtyRef.current) {
      if (typeof appSettings.bgmFadeOutMs === 'number') {
        setLocalFadeOutSec(Number((appSettings.bgmFadeOutMs / 1000).toFixed(1)));
      }
      if (typeof appSettings.bgmFadeInMs === 'number') {
        setLocalFadeInSec(Number((appSettings.bgmFadeInMs / 1000).toFixed(1)));
      }
      if (typeof appSettings.bgmResumeDelayMs === 'number') {
        setLocalResumeDelaySec(Number((appSettings.bgmResumeDelayMs / 1000).toFixed(1)));
      }
    }
  }, [
    appSettings?.bgmVolume,
    appSettings?.bgmFadeOutMs,
    appSettings?.bgmFadeInMs,
    appSettings?.bgmResumeDelayMs,
    appSettings?.soundAccountId,
  ]);

  const stopPreview = () => {
    if (previewAudioRef.current) {
      try {
        previewAudioRef.current.onended = null;
        previewAudioRef.current.onerror = null;
        previewAudioRef.current.pause();
        previewAudioRef.current.removeAttribute('src');
        previewAudioRef.current.load();
      } catch {
        // ignore
      }
      previewAudioRef.current = null;
    }
    setPreviewTrackId(null);
    if (previewBgmLockRef.current) {
      const lock = previewBgmLockRef.current;
      previewBgmLockRef.current = null;
      releaseBgmFromAnnouncement(lock);
    }
  };

  useEffect(() => {
    return () => {
      if (volumeSaveTimerRef.current) clearTimeout(volumeSaveTimerRef.current);
      if (fadeSaveTimerRef.current) clearTimeout(fadeSaveTimerRef.current);
      stopPreview();
    };
  }, []);

  const bgmEnabled = appSettings?.bgmEnabled === true;
  const scheduleMode: BgmScheduleMode =
    appSettings?.bgmScheduleMode === 'time_ranges' ? 'time_ranges' : 'all_day';
  const timeRanges: BgmTimeRange[] = Array.isArray(appSettings?.bgmTimeRanges)
    ? appSettings!.bgmTimeRanges
    : [];
  const tracks: BgmTrackItem[] = Array.isArray(appSettings?.bgmTracks)
    ? [...appSettings!.bgmTracks].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];
  const bgmShuffle = appSettings?.bgmShuffle === true;

  const persistSetting = async (updates: Partial<AppSettings>) => {
    setErrorMsg(null);
    setSaveFeedback('saving');
    try {
      await updateAppSetting(updates);
      setSaveFeedback('saved');
      setTimeout(() => {
        setSaveFeedback((prev) => (prev === 'saved' ? 'idle' : prev));
      }, 2200);
    } catch (err: any) {
      setSaveFeedback('error');
      setErrorMsg(err?.message || 'Gagal menyimpan pengaturan musik latar.');
    }
  };

  const handleToggleEnabled = (nextEnabled: boolean) => {
    void persistSetting({ bgmEnabled: nextEnabled });
  };

  const handleScheduleModeChange = (mode: BgmScheduleMode) => {
    if (mode === 'time_ranges' && timeRanges.length === 0) {
      // Seed one sensible default operational range when switching for the first time
      const defaultRange: BgmTimeRange = {
        id: `bgm_range_${Date.now()}`,
        startTime: '05:00',
        endTime: '22:00',
        label: 'Jam Operasional Stasiun',
        enabled: true,
      };
      void persistSetting({ bgmScheduleMode: mode, bgmTimeRanges: [defaultRange] });
      return;
    }
    void persistSetting({ bgmScheduleMode: mode });
  };

  const handleVolumeChange = (nextVol: number, immediateSave = false) => {
    const clamped = Math.max(0.05, Math.min(1, Number(nextVol.toFixed(2))));
    isVolumeDirtyRef.current = true;
    setLocalVolume(clamped);
    // Live volume preview on active BGM player without interrupting track
    updateBgmConfig({ volume: clamped });
    if (previewAudioRef.current) {
      previewAudioRef.current.volume = clamped;
    }

    if (volumeSaveTimerRef.current) {
      clearTimeout(volumeSaveTimerRef.current);
      volumeSaveTimerRef.current = null;
    }

    const commit = async () => {
      try {
        await persistSetting({ bgmVolume: clamped });
      } finally {
        isVolumeDirtyRef.current = false;
      }
    };

    if (immediateSave) {
      void commit();
    } else {
      volumeSaveTimerRef.current = setTimeout(() => {
        volumeSaveTimerRef.current = null;
        void commit();
      }, 350);
    }
  };

  const handleFadeTimingChange = (
    nextOutSec: number,
    nextInSec: number,
    nextResumeSec: number
  ) => {
    isFadeDirtyRef.current = true;
    setLocalFadeOutSec(nextOutSec);
    setLocalFadeInSec(nextInSec);
    setLocalResumeDelaySec(nextResumeSec);

    if (fadeSaveTimerRef.current) {
      clearTimeout(fadeSaveTimerRef.current);
      fadeSaveTimerRef.current = null;
    }
    fadeSaveTimerRef.current = setTimeout(() => {
      fadeSaveTimerRef.current = null;
      void (async () => {
        try {
          await persistSetting({
            bgmFadeOutMs: Math.round(nextOutSec * 1000),
            bgmFadeInMs: Math.round(nextInSec * 1000),
            bgmResumeDelayMs: Math.round(nextResumeSec * 1000),
          });
        } finally {
          isFadeDirtyRef.current = false;
        }
      })();
    }, 400);
  };

  const handleAddTimeRange = () => {
    setErrorMsg(null);
    if (!newStartTime || !newEndTime) {
      setErrorMsg('Jam mulai dan jam selesai wajib diisi.');
      return;
    }
    if (newStartTime === newEndTime) {
      setErrorMsg('Jam mulai dan jam selesai tidak boleh sama. Gunakan mode Sepanjang Hari untuk 24 jam.');
      return;
    }
    const nextRange: BgmTimeRange = {
      id: `bgm_range_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      startTime: newStartTime,
      endTime: newEndTime,
      label: newRangeLabel.trim() || undefined,
      enabled: true,
    };
    setNewRangeLabel('');
    void persistSetting({
      bgmScheduleMode: 'time_ranges',
      bgmTimeRanges: [...timeRanges, nextRange],
    });
  };

  const handleToggleTimeRange = (id: string) => {
    const next = timeRanges.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r));
    void persistSetting({ bgmTimeRanges: next });
  };

  const handleDeleteTimeRange = (id: string) => {
    const next = timeRanges.filter((r) => r.id !== id);
    void persistSetting({ bgmTimeRanges: next });
  };

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    setErrorMsg(null);
    setIsUploading(true);

    const errors: string[] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (file.size > MAX_BGM_FILE_BYTES) {
          errors.push(`${file.name} terlalu besar (maksimal 10.5 MB per file).`);
          continue;
        }
        setUploadProgress({
          current: i + 1,
          total: files.length,
          percent: 10,
          label: `Membaca ${file.name}...`,
        });
        try {
          const [dataUrl, durationSec] = await Promise.all([
            readFileAsDataUrl(file),
            probeAudioDuration(file),
          ]);
          await uploadBgmTrack(dataUrl, file.name, durationSec, (pct, stepText) => {
            setUploadProgress({
              current: i + 1,
              total: files.length,
              percent: pct,
              label: stepText,
            });
          });
        } catch (err: any) {
          errors.push(`${file.name}: ${err?.message || 'gagal diunggah'}`);
        }
      }
      if (errors.length > 0) {
        setErrorMsg(errors.join(' · '));
      }
    } finally {
      setIsUploading(false);
      setUploadProgress(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleToggleTrack = (trackId: string) => {
    const next = tracks.map((t) => (t.id === trackId ? { ...t, enabled: !t.enabled } : t));
    void persistSetting({ bgmTracks: next });
  };

  const handleMoveTrack = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= tracks.length) return;
    const reordered = [...tracks];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIdx, 0, moved);
    const normalized = reordered.map((t, idx) => ({ ...t, order: idx }));
    void persistSetting({ bgmTracks: normalized });
  };

  const handleDeleteTrack = async (track: BgmTrackItem) => {
    if (!confirm(`Hapus lagu "${track.fileName}" dari playlist musik latar?`)) return;
    if (previewTrackId === track.id) {
      stopPreview();
    }
    setDeletingTrackId(track.id);
    setErrorMsg(null);
    try {
      await deleteBgmTrack(track.id, track.audioKey);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal menghapus lagu musik latar.');
    } finally {
      setDeletingTrackId(null);
    }
  };

  const handleTogglePreview = async (track: BgmTrackItem) => {
    if (previewTrackId === track.id) {
      stopPreview();
      return;
    }
    stopPreview();
    const url =
      track.streamUrl ||
      `/api/audio/stream/${encodeURIComponent(track.audioKey)}${
        track.updatedAt ? `?v=${encodeURIComponent(track.updatedAt)}` : ''
      }`;

    try {
      previewBgmLockRef.current = await pauseBgmForAnnouncement('bgm_preview');
      const aud = new Audio();
      aud.preload = 'auto';
      aud.volume = localVolume;
      aud.src = url;
      aud.onended = () => stopPreview();
      aud.onerror = () => {
        stopPreview();
        setErrorMsg(`Gagal memutar preview "${track.fileName}".`);
      };
      previewAudioRef.current = aud;
      setPreviewTrackId(track.id);
      await aud.play();
    } catch {
      stopPreview();
      setErrorMsg(`Browser memblokir atau gagal memutar preview "${track.fileName}".`);
    }
  };

  const statusBadge = (() => {
    switch (bgmState.status) {
      case 'playing':
      case 'fading_in':
        return {
          cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
          dot: 'bg-emerald-500 animate-pulse',
          text:
            bgmState.currentTrackIndex >= 0 && bgmState.currentTrackFileName
              ? `Memutar (${bgmState.currentTrackIndex + 1}/${bgmState.totalEnabledTracks}): ${bgmState.currentTrackFileName}`
              : 'Sedang Memutar',
        };
      case 'fading_out':
      case 'paused_for_announcement':
        return {
          cls: 'bg-amber-50 text-amber-800 border-amber-200',
          dot: 'bg-amber-500',
          text: 'Dijeda Halus · Pengumuman Sedang Berlangsung',
        };
      case 'outside_schedule':
        return {
          cls: 'bg-slate-100 text-slate-600 border-slate-200',
          dot: 'bg-slate-400',
          text: 'Di Luar Rentang Waktu Putar',
        };
      case 'yielded_to_pids':
        return {
          cls: 'bg-blue-50 text-blue-700 border-blue-200',
          dot: 'bg-blue-500',
          text: 'Aktif · Diputar di Tab Layar TV PIDS',
        };
      case 'autoplay_blocked':
        return {
          cls: 'bg-amber-50 text-amber-800 border-amber-200',
          dot: 'bg-amber-500',
          text: 'Menunggu Interaksi Klik di Layar',
        };
      case 'no_tracks':
        return {
          cls: 'bg-slate-100 text-slate-600 border-slate-200',
          dot: 'bg-slate-400',
          text: 'Aktif · Belum Ada File MP3',
        };
      default:
        return {
          cls: 'bg-slate-100 text-slate-500 border-slate-200',
          dot: 'bg-slate-300',
          text: 'Nonaktif (OFF)',
        };
    }
  })();

  const enabledTrackCount = tracks.filter((t) => t.enabled !== false).length;

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs space-y-5">
      {/* Header + Master ON/OFF Toggle */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-4 border-b border-slate-200">
        <div className="flex items-start gap-3.5 min-w-0">
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 border transition-colors ${
              bgmEnabled
                ? 'bg-emerald-50 border-emerald-200 text-emerald-600'
                : 'bg-slate-100 border-slate-200 text-slate-500'
            }`}
          >
            <Music className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
                Musik Latar Stasiun (BGM MP3 Looping)
              </h3>
              <span
                className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-0.5 rounded-full border max-w-full truncate ${statusBadge.cls}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${statusBadge.dot}`} />
                <span className="truncate">{statusBadge.text}</span>
              </span>
            </div>
            <p className="text-xs text-slate-600 mt-1 leading-relaxed">
              Putar playlist MP3 looping sepanjang hari atau sesuai rentang jam tertentu dengan volume terpisah dari pengumuman. Saat announce berbunyi, musik otomatis <strong className="text-slate-900">fade-out halus</strong> lalu <strong className="text-slate-900">fade-in kembali</strong> setelah announce selesai.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between lg:justify-end gap-3 flex-shrink-0 pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100">
          <div className="text-xs font-mono-tabular text-slate-500">
            {saveFeedback === 'saving' && (
              <span className="text-amber-700 font-semibold">Menyimpan...</span>
            )}
            {saveFeedback === 'saved' && (
              <span className="text-emerald-700 font-semibold inline-flex items-center gap-1">
                <CheckCircle className="w-3.5 h-3.5" />
                Tersimpan
              </span>
            )}
          </div>

          <label className="relative inline-flex items-center cursor-pointer select-none">
            <input
              type="checkbox"
              checked={bgmEnabled}
              onChange={(e) => handleToggleEnabled(e.target.checked)}
              className="sr-only peer"
            />
            <div className="w-12 h-6 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-6 after:content-[''] after:absolute after:top-[2px] after:left-[3px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600 border border-slate-300 peer-checked:border-emerald-600" />
            <span className="ml-2.5 text-xs font-mono-tabular font-bold text-slate-900 min-w-[36px]">
              {bgmEnabled ? 'ON' : 'OFF'}
            </span>
          </label>
        </div>
      </div>

      {errorMsg && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl px-3.5 py-2.5 flex items-start justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{errorMsg}</span>
          </span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-rose-600 hover:text-rose-900 font-bold cursor-pointer shrink-0"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Grid 1: Volume Mandiri + Transisi Fade-Out/Fade-In */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Independent BGM Volume */}
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Volume2 className="w-4 h-4 text-emerald-600" />
              <span className="text-xs font-extrabold text-slate-900 uppercase tracking-wide">
                Volume Musik Latar (Terpisah dari Announce)
              </span>
            </div>
            <span className="text-sm font-mono-tabular font-black text-emerald-700">
              {Math.round(localVolume * 100)}%
            </span>
          </div>

          <input
            type="range"
            min={5}
            max={100}
            step={1}
            value={Math.round(localVolume * 100)}
            onChange={(e) => handleVolumeChange(Number(e.target.value) / 100, false)}
            className="w-full accent-emerald-600 cursor-pointer"
            aria-label="Volume Musik Latar"
          />

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] text-slate-500">
              Profil: <strong className="text-slate-700">{appSettings?.soundAccountName || 'Akun Utama (Default)'}</strong>
            </span>
            <div className="flex items-center gap-1.5 flex-wrap">
              {[10, 20, 35, 50, 75].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => handleVolumeChange(pct / 100, true)}
                  className={`px-2 py-0.5 rounded-lg text-[11px] font-mono-tabular font-bold border transition-colors cursor-pointer ${
                    Math.round(localVolume * 100) === pct
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                  }`}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Fade-Out & Fade-In Timing Controls */}
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-blue-600" />
            <span className="text-xs font-extrabold text-slate-900 uppercase tracking-wide">
              Transisi Halus Saat Pengumuman (Fade-Out / Fade-In)
            </span>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <div className="flex items-center justify-between text-[11px] text-slate-600 mb-1">
                <span className="font-semibold">Fade-Out</span>
                <span className="font-mono-tabular font-bold text-slate-900">{localFadeOutSec.toFixed(1)}s</span>
              </div>
              <input
                type="range"
                min={0.3}
                max={3.5}
                step={0.1}
                value={localFadeOutSec}
                onChange={(e) =>
                  handleFadeTimingChange(Number(e.target.value), localFadeInSec, localResumeDelaySec)
                }
                className="w-full accent-blue-600 cursor-pointer"
                aria-label="Durasi Fade-Out"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-[11px] text-slate-600 mb-1">
                <span className="font-semibold">Fade-In</span>
                <span className="font-mono-tabular font-bold text-slate-900">{localFadeInSec.toFixed(1)}s</span>
              </div>
              <input
                type="range"
                min={0.3}
                max={4.0}
                step={0.1}
                value={localFadeInSec}
                onChange={(e) =>
                  handleFadeTimingChange(localFadeOutSec, Number(e.target.value), localResumeDelaySec)
                }
                className="w-full accent-blue-600 cursor-pointer"
                aria-label="Durasi Fade-In"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-[11px] text-slate-600 mb-1">
                <span className="font-semibold">Jeda Resume</span>
                <span className="font-mono-tabular font-bold text-slate-900">{localResumeDelaySec.toFixed(1)}s</span>
              </div>
              <input
                type="range"
                min={0}
                max={2.5}
                step={0.1}
                value={localResumeDelaySec}
                onChange={(e) =>
                  handleFadeTimingChange(localFadeOutSec, localFadeInSec, Number(e.target.value))
                }
                className="w-full accent-blue-600 cursor-pointer"
                aria-label="Jeda sebelum Fade-In"
              />
            </div>
          </div>

          <p className="text-[11px] text-slate-500">
            Saat pengumuman akan dimulai, musik turun mulus selama <strong className="text-slate-700">{localFadeOutSec.toFixed(1)} dtk</strong> lalu jeda; selesai bell penutup + jeda <strong className="text-slate-700">{localResumeDelaySec.toFixed(1)} dtk</strong>, musik lanjut dengan fade-in <strong className="text-slate-700">{localFadeInSec.toFixed(1)} dtk</strong>.
          </p>
        </div>
      </div>

      {/* Section 2: Jadwal Putar (Sepanjang Hari vs Rentang Waktu) */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-blue-600" />
            <span className="text-xs font-extrabold text-slate-900 uppercase tracking-wide">
              Jadwal Pemutaran Musik Latar
            </span>
          </div>

          <div className="inline-flex rounded-lg bg-white p-1 border border-slate-200 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => handleScheduleModeChange('all_day')}
              className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                scheduleMode === 'all_day'
                  ? 'bg-blue-600 text-white shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sepanjang Hari (24 Jam)
            </button>
            <button
              type="button"
              onClick={() => handleScheduleModeChange('time_ranges')}
              className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                scheduleMode === 'time_ranges'
                  ? 'bg-blue-600 text-white shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Atur Rentang Waktu
            </button>
          </div>
        </div>

        {scheduleMode === 'all_day' ? (
          <p className="text-xs text-slate-600">
            Seluruh lagu aktif di playlist ({enabledTrackCount} file) akan berputar <strong className="text-slate-900">looping terus-menerus 24 jam</strong> selama saklar Musik Latar dalam posisi ON.
          </p>
        ) : (
          <div className="space-y-3">
            {/* Add new range form */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2.5 bg-white border border-slate-200 rounded-xl p-3">
              <div className="flex items-center gap-2 flex-1">
                <div className="flex-1">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Mulai (WIB)
                  </label>
                  <input
                    type="time"
                    value={newStartTime}
                    onChange={(e) => setNewStartTime(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-tabular text-slate-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                  />
                </div>
                <span className="text-xs font-bold text-slate-400 pt-5">–</span>
                <div className="flex-1">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Selesai (WIB)
                  </label>
                  <input
                    type="time"
                    value={newEndTime}
                    onChange={(e) => setNewEndTime(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-mono-tabular text-slate-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                  />
                </div>
              </div>

              <div className="flex-1">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Label (Opsional)
                </label>
                <input
                  type="text"
                  value={newRangeLabel}
                  onChange={(e) => setNewRangeLabel(e.target.value)}
                  placeholder="Mis. Sesi Pagi / Sore"
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500 focus:bg-white"
                />
              </div>

              <button
                type="button"
                onClick={handleAddTimeRange}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Tambah Rentang</span>
              </button>
            </div>

            {/* Active time ranges list */}
            {timeRanges.length === 0 ? (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                Belum ada rentang waktu yang ditambahkan. Tambahkan minimal 1 rentang waktu agar musik latar dapat berputar.
              </div>
            ) : (
              <div className="space-y-2">
                {timeRanges.map((r) => (
                  <div
                    key={r.id}
                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-xs ${
                      r.enabled !== false
                        ? 'bg-white border-slate-200 text-slate-900'
                        : 'bg-slate-100/70 border-slate-200 text-slate-400'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="font-mono-tabular font-extrabold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-md whitespace-nowrap">
                        {r.startTime} – {r.endTime} WIB
                      </span>
                      {r.label && <span className="truncate font-semibold">{r.label}</span>}
                    </div>

                    <div className="flex items-center gap-2 flex-shrink-0">
                      <button
                        type="button"
                        onClick={() => handleToggleTimeRange(r.id)}
                        className={`px-2 py-1 rounded-md text-[11px] font-bold border cursor-pointer transition-colors ${
                          r.enabled !== false
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-white text-slate-500 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        {r.enabled !== false ? 'Aktif' : 'Nonaktif'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteTimeRange(r.id)}
                        className="p-1.5 rounded-md text-rose-600 hover:bg-rose-50 border border-transparent hover:border-rose-200 cursor-pointer"
                        title="Hapus rentang waktu"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Section 3: Playlist MP3 Multi-File */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <h4 className="text-xs font-extrabold text-slate-900 uppercase tracking-wide">
              Playlist File MP3 ({enabledTrackCount}/{tracks.length} Aktif · Looping Otomatis)
            </h4>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Anda dapat memilih 1 atau beberapa file MP3 sekaligus (mis. 5 lagu → diputar bergantian 1→2→3→4→5 lalu kembali ke 1). Maks. 10.5 MB per file.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap self-start sm:self-auto">
            <button
              type="button"
              onClick={() => void persistSetting({ bgmShuffle: !bgmShuffle })}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                bgmShuffle
                  ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
              title={bgmShuffle ? 'Mode Acak (Shuffle) aktif' : 'Mode Urut (Loop 1 → akhir → 1)'}
            >
              {bgmShuffle ? <Shuffle className="w-3.5 h-3.5" /> : <Repeat className="w-3.5 h-3.5" />}
              <span>{bgmShuffle ? 'Acak (Shuffle)' : 'Berurutan (Loop)'}</span>
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.ogg,.m4a"
              multiple
              className="hidden"
              onChange={(e) => void handleUploadFiles(e.target.files)}
            />
            <button
              type="button"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white shadow-xs transition-colors cursor-pointer whitespace-nowrap"
            >
              {isUploading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Upload className="w-3.5 h-3.5" />
              )}
              <span>{isUploading ? 'Mengunggah...' : 'Tambah File MP3'}</span>
            </button>
          </div>
        </div>

        {/* Upload progress indicator */}
        {uploadProgress && (
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-blue-800 font-semibold">
              <span className="truncate">
                File {uploadProgress.current}/{uploadProgress.total}: {uploadProgress.label}
              </span>
              <span className="font-mono-tabular font-bold shrink-0 ml-2">
                {uploadProgress.percent}%
              </span>
            </div>
            <div className="w-full h-2 bg-blue-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all duration-200"
                style={{ width: `${Math.min(100, Math.max(5, uploadProgress.percent))}%` }}
              />
            </div>
          </div>
        )}

        {/* Track list */}
        {tracks.length === 0 ? (
          <div className="border-2 border-dashed border-slate-200 rounded-xl p-6 text-center space-y-2 bg-slate-50/60">
            <Music className="w-7 h-7 text-slate-400 mx-auto" />
            <div className="text-xs font-bold text-slate-700">
              Belum ada file MP3 di playlist musik latar
            </div>
            <p className="text-[11px] text-slate-500 max-w-md mx-auto">
              Klik <strong>Tambah File MP3</strong> di atas untuk memasukkan satu atau beberapa lagu (misalnya 5 file MP3). Semua lagu aktif akan diputar looping secara otomatis.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden bg-white">
            {tracks.map((track, idx) => {
              const isCurrentlyPlayingLive =
                bgmState.isPlaying && bgmState.currentTrackId === track.id;
              const isPreviewing = previewTrackId === track.id;
              const isEnabled = track.enabled !== false;

              return (
                <div
                  key={track.id}
                  className={`flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors ${
                    isCurrentlyPlayingLive
                      ? 'bg-emerald-50/70'
                      : !isEnabled
                      ? 'bg-slate-50/80 opacity-65'
                      : 'hover:bg-slate-50/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <span
                      className={`w-6 h-6 rounded-lg text-[11px] font-mono-tabular font-extrabold flex items-center justify-center flex-shrink-0 border ${
                        isCurrentlyPlayingLive
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {idx + 1}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-bold text-slate-900 truncate">
                          {track.fileName}
                        </span>
                        {isCurrentlyPlayingLive && (
                          <span className="text-[10px] font-bold uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-200 px-1.5 py-0.5 rounded shrink-0">
                            Sedang Diputar
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono-tabular">
                        Durasi: {formatDuration(track.durationSec)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleTogglePreview(track)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border inline-flex items-center gap-1 cursor-pointer transition-colors ${
                        isPreviewing
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                      title={isPreviewing ? 'Hentikan preview' : 'Preview lagu ini'}
                    >
                      {isPreviewing ? (
                        <Pause className="w-3 h-3" />
                      ) : (
                        <Play className="w-3 h-3" />
                      )}
                      <span className="hidden sm:inline">{isPreviewing ? 'Stop' : 'Tes'}</span>
                    </button>

                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleMoveTrack(idx, -1)}
                      className="p-1.5 rounded-lg bg-white hover:bg-slate-100 disabled:opacity-35 border border-slate-200 text-slate-600 cursor-pointer disabled:cursor-not-allowed"
                      title="Geser ke atas"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      disabled={idx === tracks.length - 1}
                      onClick={() => handleMoveTrack(idx, 1)}
                      className="p-1.5 rounded-lg bg-white hover:bg-slate-100 disabled:opacity-35 border border-slate-200 text-slate-600 cursor-pointer disabled:cursor-not-allowed"
                      title="Geser ke bawah"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggleTrack(track.id)}
                      className={`px-2 py-1 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors ${
                        isEnabled
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                      }`}
                    >
                      {isEnabled ? 'Aktif' : 'Mati'}
                    </button>

                    <button
                      type="button"
                      disabled={deletingTrackId === track.id}
                      onClick={() => void handleDeleteTrack(track)}
                      className="p-1.5 rounded-lg bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-rose-600 cursor-pointer disabled:opacity-40"
                      title="Hapus lagu"
                    >
                      {deletingTrackId === track.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
