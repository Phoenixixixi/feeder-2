import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Train,
  Plus,
  RotateCcw,
  Search,
  Upload,
  Play,
  Pause,
  Edit2,
  Trash2,
  Volume2,
  VolumeX,
  CheckCircle,
  FileAudio,
  AlertCircle,
  AlertTriangle,
  Shield,
  Clock,
  Sparkles,
  Navigation,
  Radio,
  Bell,
  BellRing,
  Megaphone,
  Sliders,
  ChevronRight,
} from 'lucide-react';
import { FeederSchedule } from '../data/scheduleData';
import {
  updateSchedule,
  deleteSchedule,
  seedDefaultSchedules,
  getOrFetchAudioUrl,
  clearAllAudiosFromAllSchedules,
  subscribeAppSettings,
  updateAppSetting,
  ensureAppSettingsLoaded,
  hasLoadedAppSettingsFromDb,
  AppSettings,
  SoundConfigAccount,
} from '../services/scheduleService';
import { AudioUploadModal, AudioEventSlot } from './AudioUploadModal';
import { UniversalAudioModal } from './UniversalAudioModal';
import { ScheduleFormModal } from './ScheduleFormModal';
import { DelayModal } from './DelayModal';
import { AdminAudioDecibelMonitor } from './AdminAudioDecibelMonitor';
import { AdminSegmentDuckingPanel } from './AdminSegmentDuckingPanel';
import { AdminSoundAccountsPanel } from './AdminSoundAccountsPanel';
import { AdminBackgroundMusicPanel } from './AdminBackgroundMusicPanel';
import {
  AudioSegmentDuckingRule,
  connectAudioElementToMeter,
  ensureAudioContextReady,
  extractAudioKeyFromUrl,
  resolvePlayableAudioSrc,
  triggerManualScheduleAnnouncement,
  cancelManualAnnouncement,
  getScheduleAudioUrl,
  setTailDuckingConfig,
  setChimeVolumePercent,
  setSegmentDuckingRules,
  playStationChime,
  playStationClosingChime,
  stopCurrentAlertAudio,
  unlockAudio,
  ManualAnnouncementType,
  ManualAudioPhase,
} from '../utils/audioAlert';
import {
  getTrainGateTimes,
  getCustomAlertTriggerTime,
  minutesToTimeStr,
} from '../utils/scheduleRules';
import {
  triggerBroadcastPlayback,
  stopBroadcastPlayback,
  BroadcastCommand,
  BroadcastPresenceSummary,
} from '../services/broadcastService';

export interface SchedulePlaybackOption {
  key: string;
  category: 'schedule' | 'file';
  label: string;
  sublabel: string;
  timeStr?: string;
  fileName?: string;
  lang?: 'id' | 'en' | 'bilingual' | 'system';
  audioUrl?: string;
}

/**
 * Menghasilkan opsi pemutaran audio manual untuk suatu jadwal kereta:
 * 1. Berdasarkan Jadwal Pemutaran (Waktu Pemicu: 2m sblm buka, saat buka, closing/last call, dll.)
 * 2. Berdasarkan Nama File MP3 yang tersimpan/terunggah di server
 */
export function getSchedulePlaybackOptions(item: FeederSchedule): {
  scheduleOptions: SchedulePlaybackOption[];
  fileOptions: SchedulePlaybackOption[];
} {
  const gateTimes = getTrainGateTimes(item.departureTime);
  const preOpenTime = minutesToTimeStr(gateTimes.checkingMinutes - 2);
  const gateOpenTime = gateTimes.checkingStartTime;
  const closingTime = gateTimes.closeGateTime;
  const departureTime = item.departureTime;

  const hasPreOpenId = Boolean(item.audioPreOpenUrl || item.audioPreOpenFileName);
  const hasPreOpenEn = Boolean(item.audioPreOpenEnUrl || item.audioPreOpenEnFileName);
  const hasGateOpenId = Boolean(item.audioGateOpenUrl || item.audioGateOpenFileName);
  const hasGateOpenEn = Boolean(item.audioGateOpenEnUrl || item.audioGateOpenEnFileName);
  const hasClosingId = Boolean(item.audioClosingUrl || item.audioClosingFileName || item.audioUrl || item.audioFileName);
  const hasClosingEn = Boolean(item.audioClosingEnUrl || item.audioClosingEnFileName || item.audioEnUrl || item.audioEnFileName);

  const scheduleOptions: SchedulePlaybackOption[] = [
    {
      key: 'slot_pre_open',
      category: 'schedule',
      label: `🔔 ${preOpenTime} WIB • 2 Mnt Sblm Buka`,
      timeStr: preOpenTime,
      lang: hasPreOpenId && hasPreOpenEn ? 'bilingual' : hasPreOpenId ? 'id' : hasPreOpenEn ? 'en' : 'system',
      sublabel:
        hasPreOpenId && hasPreOpenEn
          ? 'Bilingual (🇮🇩 ID ➔ Jeda 1.5s ➔ 🇬🇧 EN)'
          : hasPreOpenId
          ? `File MP3 (ID): ${item.audioPreOpenFileName || 'pre_open.mp3'}`
          : hasPreOpenEn
          ? `File MP3 (EN): ${item.audioPreOpenEnFileName || 'pre_open_en.mp3'}`
          : 'Suara Sistem Stasiun Resmi',
    },
    {
      key: 'slot_gate_open',
      category: 'schedule',
      label: `🚪 ${gateOpenTime} WIB • Gate In Dibuka`,
      timeStr: gateOpenTime,
      lang: hasGateOpenId && hasGateOpenEn ? 'bilingual' : hasGateOpenId ? 'id' : hasGateOpenEn ? 'en' : 'system',
      sublabel:
        hasGateOpenId && hasGateOpenEn
          ? 'Bilingual (🇮🇩 ID ➔ Jeda 1.5s ➔ 🇬🇧 EN)'
          : hasGateOpenId
          ? `File MP3 (ID): ${item.audioGateOpenFileName || 'gate_open.mp3'}`
          : hasGateOpenEn
          ? `File MP3 (EN): ${item.audioGateOpenEnFileName || 'gate_open_en.mp3'}`
          : 'Suara Sistem Stasiun Resmi',
    },
    {
      key: 'boarding',
      category: 'schedule',
      label: `📢 ${departureTime} WIB • Keberangkatan`,
      timeStr: departureTime,
      lang: 'system',
      sublabel: 'Suara Sistem Stasiun Resmi',
    },
  ];

  if (item.customAudioAlerts && item.customAudioAlerts.length > 0) {
    for (const ca of item.customAudioAlerts) {
      const trigger = getCustomAlertTriggerTime(item.departureTime, ca);
      const hasCaId = Boolean(ca.audioUrl || ca.audioFileName);
      const hasCaEn = Boolean(ca.audioEnUrl || ca.audioEnFileName);
      scheduleOptions.push({
        key: `custom_${ca.id}`,
        category: 'schedule',
        label: `🎵 ${trigger.triggerTimeStr} WIB • ${ca.label}`,
        timeStr: trigger.triggerTimeStr,
        lang: hasCaId && hasCaEn ? 'bilingual' : hasCaId ? 'id' : hasCaEn ? 'en' : 'system',
        sublabel:
          hasCaId && hasCaEn
            ? 'Bilingual (🇮🇩 ID ➔ Jeda 1.5s ➔ 🇬🇧 EN)'
            : hasCaId
            ? `File MP3 (ID): ${ca.audioFileName || 'custom.mp3'}`
            : hasCaEn
            ? `File MP3 (EN): ${ca.audioEnFileName || 'custom_en.mp3'}`
            : 'Alarm Notifikasi',
      });
    }
  }

  // File Options (Berdasarkan Nama File MP3 Terunggah - baik sudah di-cache maupun sedang disinkron dari Cloud)
  const fileOptions: SchedulePlaybackOption[] = [];

  if (item.audioPreOpenUrl || item.audioPreOpenFileName) {
    fileOptions.push({
      key: 'file_pre_open_id',
      category: 'file',
      label: `🇮🇩 ${item.audioPreOpenFileName || 'pre_open_id.mp3'}`,
      sublabel: `2 Mnt Sblm Buka (${preOpenTime} WIB) • Bahasa Indonesia`,
      audioUrl: item.audioPreOpenUrl,
      fileName: item.audioPreOpenFileName,
      lang: 'id',
    });
  }

  if (item.audioPreOpenEnUrl || item.audioPreOpenEnFileName) {
    fileOptions.push({
      key: 'file_pre_open_en',
      category: 'file',
      label: `🇬🇧 ${item.audioPreOpenEnFileName || 'pre_open_en.mp3'}`,
      sublabel: `2 Min Before Open (${preOpenTime} WIB) • English`,
      audioUrl: item.audioPreOpenEnUrl,
      fileName: item.audioPreOpenEnFileName,
      lang: 'en',
    });
  }

  if (item.audioGateOpenUrl || item.audioGateOpenFileName) {
    fileOptions.push({
      key: 'file_gate_open_id',
      category: 'file',
      label: `🇮🇩 ${item.audioGateOpenFileName || 'gate_open_id.mp3'}`,
      sublabel: `Saat Gate Dibuka (${gateOpenTime} WIB) • Bahasa Indonesia`,
      audioUrl: item.audioGateOpenUrl,
      fileName: item.audioGateOpenFileName,
      lang: 'id',
    });
  }

  if (item.audioGateOpenEnUrl || item.audioGateOpenEnFileName) {
    fileOptions.push({
      key: 'file_gate_open_en',
      category: 'file',
      label: `🇬🇧 ${item.audioGateOpenEnFileName || 'gate_open_en.mp3'}`,
      sublabel: `Gate Opened (${gateOpenTime} WIB) • English`,
      audioUrl: item.audioGateOpenEnUrl,
      fileName: item.audioGateOpenEnFileName,
      lang: 'en',
    });
  }

  if (item.customAudioAlerts && item.customAudioAlerts.length > 0) {
    for (const ca of item.customAudioAlerts) {
      const trigger = getCustomAlertTriggerTime(item.departureTime, ca);
      if (ca.audioUrl || ca.audioFileName) {
        fileOptions.push({
          key: `file_custom_${ca.id}_id`,
          category: 'file',
          label: `🇮🇩 ${ca.audioFileName || 'custom_id.mp3'}`,
          sublabel: `${ca.label} (${trigger.triggerTimeStr} WIB) • Bahasa Indonesia`,
          audioUrl: ca.audioUrl,
          fileName: ca.audioFileName,
          lang: 'id',
        });
      }
      if (ca.audioEnUrl || ca.audioEnFileName) {
        fileOptions.push({
          key: `file_custom_${ca.id}_en`,
          category: 'file',
          label: `🇬🇧 ${ca.audioEnFileName || 'custom_en.mp3'}`,
          sublabel: `${ca.label} (${trigger.triggerTimeStr} WIB) • English`,
          audioUrl: ca.audioEnUrl,
          fileName: ca.audioEnFileName,
          lang: 'en',
        });
      }
    }
  }

  return { scheduleOptions, fileOptions };
}

interface AdminScheduleDashboardProps {
  schedules: FeederSchedule[];
  onRefresh?: () => void;
  onOpenSimulate?: (scheduleId?: string) => void;
  gateAnimationEnabled?: boolean;
  onToggleGateAnimation?: (enabled: boolean) => void;
  activeSection?: 'schedules' | 'audio';
  onChangeSection?: (section: 'schedules' | 'audio') => void;
  onSoundAccountChanged?: (account: SoundConfigAccount) => void;
  broadcastPresence?: BroadcastPresenceSummary;
  isBroadcastConnected?: boolean;
  activeBroadcastCommand?: BroadcastCommand | null;
}

export const AdminScheduleDashboard: React.FC<AdminScheduleDashboardProps> = ({
  schedules,
  onRefresh,
  onOpenSimulate,
  gateAnimationEnabled = false,
  onToggleGateAnimation,
  activeSection = 'schedules',
  onChangeSection,
  onSoundAccountChanged,
  broadcastPresence,
  isBroadcastConnected = false,
  activeBroadcastCommand = null,
}) => {
  const [internalSchedules, setInternalSchedules] = useState<FeederSchedule[]>(schedules);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'delayed'>('all');
  const [editingSchedule, setEditingSchedule] = useState<FeederSchedule | null>(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [audioTargetSchedule, setAudioTargetSchedule] = useState<FeederSchedule | null>(null);
  const [audioTargetSlot, setAudioTargetSlot] = useState<AudioEventSlot>('pre_open');
  const [delayTargetSchedule, setDelayTargetSchedule] = useState<FeederSchedule | null>(null);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [audioElement, setAudioElement] = useState<HTMLAudioElement | null>(null);
  const audioMeterDetachRef = useRef<(() => void) | null>(null);
  const [testVolume, setTestVolume] = useState<number>(0.35);
  const [chimeVolumePercent, setChimeVolumePercentState] = useState<number>(20);
  const [tailDuckingEnabled, setTailDuckingEnabled] = useState<boolean>(true);
  const [tailDuckingPercent, setTailDuckingPercent] = useState<number>(10);
  const [tailDuckingSeconds, setTailDuckingSeconds] = useState<number>(6);
  const [segmentDuckingRules, setSegmentDuckingRulesState] = useState<AudioSegmentDuckingRule[]>([]);
  const [segmentPanelPlaying, setSegmentPanelPlaying] = useState<boolean>(false);
  const [monitorPlaying, setMonitorPlaying] = useState<boolean>(false);
  const [volumeSaveStatus, setVolumeSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const volumeSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isLocalVolumeDirtyRef = useRef<boolean>(false);
  const [isResetting, setIsResetting] = useState(false);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [isUniversalModalOpen, setIsUniversalModalOpen] = useState(false);
  const [universalPlaying, setUniversalPlaying] = useState(false);
  const [testingBell, setTestingBell] = useState<'open' | 'close' | null>(null);

  // State untuk Siaran Langsung ke Seluruh Perangkat (Broadcast Multi-Perangkat)
  const [broadcastMode, setBroadcastMode] = useState<'schedule' | 'universal'>('schedule');
  const [broadcastScheduleId, setBroadcastScheduleId] = useState<string>('');
  const [broadcastSlotKey, setBroadcastSlotKey] = useState<string>('slot_gate_open');
  const [broadcastIncludeChime, setBroadcastIncludeChime] = useState<boolean>(true);
  const [isSendingBroadcast, setIsSendingBroadcast] = useState<boolean>(false);
  const [isStoppingBroadcast, setIsStoppingBroadcast] = useState<boolean>(false);
  const [broadcastFeedback, setBroadcastFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const releasePreviewAudio = (aud: HTMLAudioElement | null) => {
    if (audioMeterDetachRef.current) {
      audioMeterDetachRef.current();
      audioMeterDetachRef.current = null;
    }
    if (aud) {
      aud.onended = null;
      aud.onerror = null;
      aud.pause();
      aud.removeAttribute('src');
      aud.load();
    }
  };

  useEffect(() => {
    const unsub = subscribeAppSettings((settings) => {
      setAppSettings(settings);
      if (!isLocalVolumeDirtyRef.current) {
        if (typeof settings.masterVolume === 'number' && Number.isFinite(settings.masterVolume)) {
          setTestVolume(Math.max(0.1, Math.min(1, settings.masterVolume)));
        }
        const nextChimePercent =
          typeof settings.chimeVolumePercent === 'number' && Number.isFinite(settings.chimeVolumePercent)
            ? Math.max(5, Math.min(100, Math.round(settings.chimeVolumePercent)))
            : 20;
        setChimeVolumePercentState(nextChimePercent);
        setChimeVolumePercent(nextChimePercent);
        const nextEnabled = settings.tailDuckingEnabled !== false;
        const nextPercent =
          typeof settings.tailDuckingPercent === 'number' && Number.isFinite(settings.tailDuckingPercent)
            ? settings.tailDuckingPercent
            : 10;
        const nextSeconds =
          typeof settings.tailDuckingSeconds === 'number' && Number.isFinite(settings.tailDuckingSeconds)
            ? settings.tailDuckingSeconds
            : 6;
        setTailDuckingEnabled(nextEnabled);
        setTailDuckingPercent(nextPercent);
        setTailDuckingSeconds(nextSeconds);
        setTailDuckingConfig({
          enabled: nextEnabled,
          tailPercent: nextPercent,
          tailSeconds: nextSeconds,
        });
        const nextSegmentRules = Array.isArray(settings.segmentDuckingRules)
          ? settings.segmentDuckingRules
          : [];
        setSegmentDuckingRulesState(nextSegmentRules);
        setSegmentDuckingRules(nextSegmentRules);
      }
    });
    return () => {
      unsub();
      if (volumeSaveTimerRef.current) {
        clearTimeout(volumeSaveTimerRef.current);
      }
    };
  }, []);

  const persistAudioSettings = (patch: Partial<AppSettings>, immediate = false) => {
    isLocalVolumeDirtyRef.current = true;
    setVolumeSaveStatus('saving');
    if (volumeSaveTimerRef.current) {
      clearTimeout(volumeSaveTimerRef.current);
    }
    const commit = async () => {
      try {
        await updateAppSetting(patch);
        setVolumeSaveStatus('saved');
      } catch (err) {
        console.error('Gagal menyimpan pengaturan volume:', err);
        setVolumeSaveStatus('idle');
      } finally {
        isLocalVolumeDirtyRef.current = false;
      }
    };
    if (immediate) {
      void commit();
    } else {
      volumeSaveTimerRef.current = setTimeout(() => {
        void commit();
      }, 280);
    }
  };

  const handleMasterVolumeChange = (nextVol: number, immediate = false) => {
    const clamped = Math.max(0.1, Math.min(1, Number(nextVol.toFixed(2))));
    setTestVolume(clamped);
    persistAudioSettings({ masterVolume: clamped }, immediate);
  };

  const handleChimeVolumeChange = (percent: number, immediate = false) => {
    const clamped = Math.max(5, Math.min(100, Math.round(percent)));
    setChimeVolumePercentState(clamped);
    setChimeVolumePercent(clamped);
    persistAudioSettings({ chimeVolumePercent: clamped }, immediate);
  };

  const handleToggleTailDucking = (enabled: boolean) => {
    setTailDuckingEnabled(enabled);
    setTailDuckingConfig({ enabled });
    persistAudioSettings({ tailDuckingEnabled: enabled }, true);
  };

  const handleTailPercentChange = (percent: number, immediate = false) => {
    const clamped = Math.max(5, Math.min(100, Math.round(percent)));
    setTailDuckingPercent(clamped);
    setTailDuckingConfig({ tailPercent: clamped });
    persistAudioSettings({ tailDuckingPercent: clamped }, immediate);
  };

  const handleTailSecondsChange = (seconds: number, immediate = false) => {
    const clamped = Math.max(1.0, Math.min(15.0, Number(seconds.toFixed(2))));
    setTailDuckingSeconds(clamped);
    setTailDuckingConfig({ tailSeconds: clamped });
    persistAudioSettings({ tailDuckingSeconds: clamped }, immediate);
  };

  const handleSaveSegmentDuckingRules = async (nextRules: AudioSegmentDuckingRule[]) => {
    setSegmentDuckingRulesState(nextRules);
    setSegmentDuckingRules(nextRules);
    await updateAppSetting({ segmentDuckingRules: nextRules });
  };

  // Pastikan volume, chime, redaman akhiran, dan segmen redaman sudah tersinkron dari MongoDB sebelum audio diputar di laptop baru
  const resolveSyncedVolume = async (): Promise<number> => {
    if (hasLoadedAppSettingsFromDb() || isLocalVolumeDirtyRef.current) {
      return testVolume;
    }
    const synced = await ensureAppSettingsLoaded();
    const syncedVol =
      typeof synced.masterVolume === 'number' && Number.isFinite(synced.masterVolume)
        ? Math.max(0.1, Math.min(1, synced.masterVolume))
        : testVolume;
    const syncedChime =
      typeof synced.chimeVolumePercent === 'number' && Number.isFinite(synced.chimeVolumePercent)
        ? Math.max(5, Math.min(100, Math.round(synced.chimeVolumePercent)))
        : chimeVolumePercent;
    const syncedDuckEnabled = synced.tailDuckingEnabled !== false;
    const syncedDuckPercent =
      typeof synced.tailDuckingPercent === 'number' && Number.isFinite(synced.tailDuckingPercent)
        ? synced.tailDuckingPercent
        : tailDuckingPercent;
    const syncedDuckSeconds =
      typeof synced.tailDuckingSeconds === 'number' && Number.isFinite(synced.tailDuckingSeconds)
        ? synced.tailDuckingSeconds
        : tailDuckingSeconds;
    const syncedSegmentRules = Array.isArray(synced.segmentDuckingRules)
      ? synced.segmentDuckingRules
      : [];

    if (!isLocalVolumeDirtyRef.current) {
      setTestVolume(syncedVol);
      setChimeVolumePercentState(syncedChime);
      setTailDuckingEnabled(syncedDuckEnabled);
      setTailDuckingPercent(syncedDuckPercent);
      setTailDuckingSeconds(syncedDuckSeconds);
      setSegmentDuckingRulesState(syncedSegmentRules);
    }
    setChimeVolumePercent(syncedChime);
    setTailDuckingConfig({
      enabled: syncedDuckEnabled,
      tailPercent: syncedDuckPercent,
      tailSeconds: syncedDuckSeconds,
    });
    setSegmentDuckingRules(syncedSegmentRules);
    return isLocalVolumeDirtyRef.current ? testVolume : syncedVol;
  };

  // State untuk Pemutaran Pengumuman Manual (+ Bell Pembuka & Penutup)
  const [manualPlayingScheduleId, setManualPlayingScheduleId] = useState<string | null>(null);
  const [manualPlayingPhase, setManualPlayingPhase] = useState<ManualAudioPhase>('idle');
  const [selectedAnnounceType, setSelectedAnnounceType] = useState<Record<string, ManualAnnouncementType>>({});
  const [audioFilterMode, setAudioFilterMode] = useState<Record<string, 'all' | 'schedule' | 'file'>>({});

  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  audioElementRef.current = audioElement;

  // Cleanup pemutaran audio hanya saat berpindah halaman/unmount (bukan saat preview audio berubah)
  useEffect(() => {
    return () => {
      cancelManualAnnouncement();
      releasePreviewAudio(audioElementRef.current);
    };
  }, []);

  // Sync internal schedules whenever parent schedules prop changes
  useEffect(() => {
    setInternalSchedules(schedules);
  }, [schedules]);

  // Filtered schedules
  const filteredSchedules = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return internalSchedules.filter((item) => {
      const matchesSearch =
        !q ||
        item.whooshTrainNo.toLowerCase().includes(q) ||
        item.feederTrainNo.toLowerCase().includes(q) ||
        item.departureTime.includes(q) ||
        item.whooshDepartureTime.includes(q);
      if (!matchesSearch) return false;
      if (statusFilter === 'active') return item.isActive !== false;
      if (statusFilter === 'delayed') return Boolean(item.isDelayed);
      return true;
    });
  }, [internalSchedules, searchQuery, statusFilter]);

  const totalSchedules = internalSchedules.length;
  const activeSchedules = internalSchedules.filter((s) => s.isActive !== false).length;
  const delayedCount = internalSchedules.filter((s) => Boolean(s.isDelayed)).length;
  const uploadedAudioCount = internalSchedules.filter(
    (s) =>
      Boolean(
        s.audioPreOpenUrl ||
        s.audioPreOpenFileName ||
        s.audioGateOpenUrl ||
        s.audioGateOpenFileName ||
        s.audioClosingUrl ||
        s.audioClosingFileName ||
        s.audioUrl ||
        (s.customAudioAlerts &&
          s.customAudioAlerts.some((a) => Boolean(a.audioUrl || a.audioFileName || a.audioEnUrl || a.audioEnFileName)))
      )
  ).length;

  const handleSaveDelay = async (
    scheduleId: string,
    delayData: {
      isDelayed: boolean;
      delayMinutes: number;
      delayedDepartureTime: string;
      delayedWhooshDepartureTime: string;
      delayedFeederArrivalTime: string;
      delayReason?: string;
    }
  ) => {
    try {
      await updateSchedule(scheduleId, delayData);
      setInternalSchedules((prev) =>
        prev.map((s) => (s.id === scheduleId ? { ...s, ...delayData } : s))
      );
    } catch (err: any) {
      console.error('Failed to update delay status:', err);
      alert('Gagal memperbarui status keterlambatan: ' + err.message);
    }
  };

  const handleToggleActive = async (item: FeederSchedule) => {
    try {
      await updateSchedule(item.id, {
        isActive: item.isActive === false ? true : false,
      });
    } catch (err: any) {
      console.error('Failed to toggle active status:', err);
      alert('Gagal mengubah status: ' + err.message);
    }
  };

  const handleDelete = async (id: string, trainNo: string) => {
    if (!confirm(`Hapus jadwal kereta ${trainNo}? Tindakan ini tidak dapat dibatalkan.`)) return;
    try {
      await deleteSchedule(id);
    } catch (err: any) {
      console.error('Failed to delete schedule:', err);
      alert('Gagal menghapus jadwal: ' + err.message);
    }
  };

  const handlePlayPreview = async (item: FeederSchedule) => {
    const selectedKey = selectedAnnounceType[item.id] || 'slot_pre_open';
    const { fileOptions } = getSchedulePlaybackOptions(item);
    let audioUrlToPlay: string | undefined;

    if (selectedKey.startsWith('file_')) {
      const opt = fileOptions.find((f) => f.key === selectedKey);
      audioUrlToPlay = opt?.audioUrl;
      if (!audioUrlToPlay && opt) {
        // Resolve on demand from Firestore chunked storage
        const slot = selectedKey.replace(/^file_/, '').replace(/_(id|en)$/, '');
        audioUrlToPlay = (await getOrFetchAudioUrl(item, slot, opt.lang === 'en' ? 'en' : 'id')) || undefined;
      }
    } else {
      const slotName = selectedKey.replace(/^slot_/, '');
      audioUrlToPlay =
        getScheduleAudioUrl(item, slotName, 'id') ||
        (slotName === 'pre_open' ? appSettings?.universalPreOpenUrl : undefined) ||
        getScheduleAudioUrl(item, undefined, 'id');
      if (!audioUrlToPlay) {
        audioUrlToPlay = (await getOrFetchAudioUrl(item, slotName, 'id')) || undefined;
      }
    }

    if (!audioUrlToPlay) {
      alert('Tidak ada file rekaman MP3 untuk opsi ini. Anda dapat mengunggah file MP3 di menu Kelola MP3.');
      return;
    }

    if (playingAudioId === item.id && audioElement) {
      releasePreviewAudio(audioElement);
      setAudioElement(null);
      setPlayingAudioId(null);
      return;
    }

    if (audioElement) {
      releasePreviewAudio(audioElement);
      setUniversalPlaying(false);
    }

    const [playableSrc, effectiveVol] = await Promise.all([
      resolvePlayableAudioSrc(audioUrlToPlay),
      resolveSyncedVolume(),
    ]);
    await ensureAudioContextReady();

    const audio = new Audio();
    audio.preload = 'auto';
    audioMeterDetachRef.current = connectAudioElementToMeter(
      audio,
      effectiveVol,
      `Preview KA ${item.whooshTrainNo}`,
      playableSrc,
      extractAudioKeyFromUrl(audioUrlToPlay)
    );
    audio.onended = () => {
      releasePreviewAudio(audio);
      setPlayingAudioId(null);
      setAudioElement(null);
    };
    audio.onerror = () => {
      releasePreviewAudio(audio);
      alert('Gagal memutar audio preview.');
      setPlayingAudioId(null);
      setAudioElement(null);
    };
    audio.src = playableSrc;
    audio.playbackRate = 1;
    audio.defaultPlaybackRate = 1;
    audio.play().then(() => {
      setAudioElement(audio);
      setPlayingAudioId(item.id);
    }).catch(() => {
      releasePreviewAudio(audio);
      setPlayingAudioId(null);
      setAudioElement(null);
    });
  };

  const handlePlayManualAnnouncement = async (item: FeederSchedule, overrideType?: ManualAnnouncementType) => {
    // Jika tombol di klik pada jadwal yang sedang berputar siaran, hentikan
    if (manualPlayingScheduleId === item.id) {
      handleStopManualAnnouncement();
      return;
    }

    // Hentikan audio preview biasa jika sedang jalan
    if (audioElement) {
      releasePreviewAudio(audioElement);
      setAudioElement(null);
      setPlayingAudioId(null);
      setUniversalPlaying(false);
    }

    cancelManualAnnouncement();
    const typeToPlay = overrideType || selectedAnnounceType[item.id] || 'slot_pre_open';

    setManualPlayingScheduleId(item.id);
    setManualPlayingPhase('chime_start');

    try {
      const effectiveVol = await resolveSyncedVolume();

      // Jika yang dipilih adalah file spesifik (berdasarkan nama file MP3)
      if (typeToPlay.startsWith('file_')) {
        const { fileOptions } = getSchedulePlaybackOptions(item);
        const targetFile = fileOptions.find((f) => f.key === typeToPlay);
        let targetUrl = targetFile?.audioUrl;
        if (!targetUrl && targetFile) {
          const slot = typeToPlay.replace(/^file_/, '').replace(/_(id|en)$/, '');
          targetUrl = (await getOrFetchAudioUrl(item, slot, targetFile.lang === 'en' ? 'en' : 'id')) || undefined;
        }

        if (targetUrl) {
          await triggerManualScheduleAnnouncement(item, {
            volume: effectiveVol,
            specificAudioUrl: targetUrl,
            specificAudioEnUrl: undefined,
            announcementType: 'custom_mp3',
            preferUploadedAudio: true,
            onPhaseChange: (phase) => {
              setManualPlayingPhase(phase);
              if (phase === 'idle') {
                setManualPlayingScheduleId(null);
              }
            },
          });
          return;
        }
      }

      // Opsi berdasarkan Jadwal Pemutaran (Waktu Pemicu: bilingual ID -> jeda 1.5s -> EN -> chime)
      const isPreOpenSlot = typeToPlay === 'slot_pre_open' || typeToPlay === 'gate_soon';
      await triggerManualScheduleAnnouncement(item, {
        volume: effectiveVol,
        announcementType: typeToPlay,
        preferUploadedAudio: true,
        ...(isPreOpenSlot && !item.audioPreOpenUrl && appSettings?.universalPreOpenUrl
          ? { specificAudioUrl: appSettings.universalPreOpenUrl }
          : {}),
        ...(isPreOpenSlot && !item.audioPreOpenEnUrl && appSettings?.universalPreOpenEnUrl
          ? { specificAudioEnUrl: appSettings.universalPreOpenEnUrl }
          : {}),
        onPhaseChange: (phase) => {
          setManualPlayingPhase(phase);
          if (phase === 'idle') {
            setManualPlayingScheduleId(null);
          }
        },
      });
    } catch (e) {
      console.error('Error playing manual schedule announcement:', e);
      setManualPlayingScheduleId(null);
      setManualPlayingPhase('idle');
    }
  };

  const handleStopManualAnnouncement = () => {
    cancelManualAnnouncement();
    setManualPlayingScheduleId(null);
    setManualPlayingPhase('idle');
  };

  // Default pilihan KA di panel Siaran Langsung mengarah ke KA terdekat yang belum berangkat
  useEffect(() => {
    if (internalSchedules.length === 0) return;
    if (broadcastScheduleId && internalSchedules.some((s) => s.id === broadcastScheduleId)) return;
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const upcoming =
      internalSchedules.find((s) => {
        if (s.isActive === false) return false;
        const [h, m] = (s.departureTime || '00:00').split(':').map(Number);
        return h * 60 + m >= nowMin;
      }) || internalSchedules[0];
    if (upcoming) {
      setBroadcastScheduleId(upcoming.id);
    }
  }, [internalSchedules, broadcastScheduleId]);

  const selectedBroadcastSchedule = useMemo(() => {
    return (
      internalSchedules.find((s) => s.id === broadcastScheduleId) ||
      internalSchedules[0] ||
      null
    );
  }, [internalSchedules, broadcastScheduleId]);

  const selectedBroadcastOptions = useMemo(() => {
    if (!selectedBroadcastSchedule) {
      return { scheduleOptions: [], fileOptions: [] };
    }
    return getSchedulePlaybackOptions(selectedBroadcastSchedule);
  }, [selectedBroadcastSchedule]);

  // Pastikan broadcastSlotKey valid ketika KA diganti
  useEffect(() => {
    const allOpts = [
      ...selectedBroadcastOptions.scheduleOptions,
      ...selectedBroadcastOptions.fileOptions,
    ];
    if (allOpts.length === 0) return;
    if (!allOpts.some((o) => o.key === broadcastSlotKey)) {
      setBroadcastSlotKey(
        allOpts.find((o) => o.key === 'slot_gate_open')?.key || allOpts[0].key
      );
    }
  }, [selectedBroadcastOptions, broadcastSlotKey]);

  const handleBroadcastScheduleAnnouncement = async (
    item: FeederSchedule,
    overrideType?: ManualAnnouncementType,
    includeChime = true
  ) => {
    setIsSendingBroadcast(true);
    setBroadcastFeedback(null);
    try {
      const typeToPlay = overrideType || selectedAnnounceType[item.id] || 'slot_pre_open';
      const { scheduleOptions, fileOptions } = getSchedulePlaybackOptions(item);
      const selectedOpt = [...scheduleOptions, ...fileOptions].find((o) => o.key === typeToPlay);

      let audioUrlId: string | undefined;
      let audioUrlEn: string | undefined;
      let effectiveAnnType: string = typeToPlay;

      if (typeToPlay.startsWith('file_')) {
        const targetFile = fileOptions.find((f) => f.key === typeToPlay);
        audioUrlId = targetFile?.audioUrl;
        if (!audioUrlId && targetFile) {
          const slot = typeToPlay.replace(/^file_/, '').replace(/_(id|en)$/, '');
          audioUrlId =
            (await getOrFetchAudioUrl(item, slot, targetFile.lang === 'en' ? 'en' : 'id')) ||
            undefined;
        }
        effectiveAnnType = 'custom_mp3';
      } else {
        const isPreOpenSlot = typeToPlay === 'slot_pre_open' || typeToPlay === 'gate_soon';
        let slotName = typeToPlay.replace(/^slot_/, '');
        if (slotName === 'gate_soon') slotName = 'pre_open';
        if (slotName === 'gate_opened') slotName = 'gate_open';
        if (slotName === 'last_call' || slotName === 'boarding') slotName = 'closing';

        audioUrlId = getScheduleAudioUrl(item, slotName, 'id');
        audioUrlEn = getScheduleAudioUrl(item, slotName, 'en');

        if (isPreOpenSlot && !audioUrlId && appSettings?.universalPreOpenUrl) {
          audioUrlId = appSettings.universalPreOpenUrl;
        }
        if (isPreOpenSlot && !audioUrlEn && appSettings?.universalPreOpenEnUrl) {
          audioUrlEn = appSettings.universalPreOpenEnUrl;
        }
      }

      const labelText = `${item.whooshTrainNo} / KA ${item.feederTrainNo} · ${
        selectedOpt?.label || typeToPlay
      }`;

      const result = await triggerBroadcastPlayback({
        scheduleId: item.id,
        whooshTrainNo: item.whooshTrainNo,
        feederTrainNo: item.feederTrainNo,
        departureTime: item.departureTime,
        announcementType: effectiveAnnType,
        audioUrlId,
        audioUrlEn,
        label: labelText,
        includeChime,
        triggeredBy: appSettings?.soundAccountName || 'Dashboard Admin',
      });

      const nowTime = new Date().toLocaleTimeString('id-ID', { hour12: false });
      const totalDev = result.summary?.total ?? result.deliveredClients;
      setBroadcastFeedback({
        type: 'success',
        text: `Siaran terkirim ke ${totalDev} perangkat terbuka (${labelText}) · ${nowTime} WIB`,
      });
    } catch (err: any) {
      setBroadcastFeedback({
        type: 'error',
        text: err?.message || 'Gagal memicu siaran ke seluruh perangkat.',
      });
    } finally {
      setIsSendingBroadcast(false);
    }
  };

  const handleBroadcastUniversal = async (includeChime = true) => {
    if (!appSettings?.universalPreOpenUrl && !appSettings?.universalPreOpenEnUrl) {
      setBroadcastFeedback({
        type: 'error',
        text: 'Audio Universal belum terpasang. Unggah terlebih dahulu di menu Audio & Mixer TOA.',
      });
      return;
    }

    setIsSendingBroadcast(true);
    setBroadcastFeedback(null);
    try {
      const labelText = `Audio Universal (${
        appSettings.universalPreOpenFileName || '2 Menit Sebelum Gate Buka'
      })`;
      const result = await triggerBroadcastPlayback({
        announcementType: 'slot_pre_open',
        audioUrlId: appSettings.universalPreOpenUrl || undefined,
        audioUrlEn: appSettings.universalPreOpenEnUrl || undefined,
        label: labelText,
        includeChime,
        triggeredBy: appSettings?.soundAccountName || 'Dashboard Admin',
      });

      const nowTime = new Date().toLocaleTimeString('id-ID', { hour12: false });
      const totalDev = result.summary?.total ?? result.deliveredClients;
      setBroadcastFeedback({
        type: 'success',
        text: `Siaran universal terkirim ke ${totalDev} perangkat terbuka · ${nowTime} WIB`,
      });
    } catch (err: any) {
      setBroadcastFeedback({
        type: 'error',
        text: err?.message || 'Gagal memicu siaran universal ke seluruh perangkat.',
      });
    } finally {
      setIsSendingBroadcast(false);
    }
  };

  const handleStopAllBroadcast = async () => {
    setIsStoppingBroadcast(true);
    handleStopManualAnnouncement();
    try {
      const result = await stopBroadcastPlayback(
        appSettings?.soundAccountName || 'Dashboard Admin'
      );
      const nowTime = new Date().toLocaleTimeString('id-ID', { hour12: false });
      const totalDev = result.summary?.total ?? result.deliveredClients;
      setBroadcastFeedback({
        type: 'success',
        text: `Perintah hentikan audio terkirim ke ${totalDev} perangkat terbuka · ${nowTime} WIB`,
      });
    } catch (err: any) {
      setBroadcastFeedback({
        type: 'error',
        text: err?.message || 'Gagal menghentikan audio di seluruh perangkat.',
      });
    } finally {
      setIsStoppingBroadcast(false);
    }
  };

  // Jadwal yang sedang aktif disiarkan manual
  const manualPlayingSchedule = useMemo(() => {
    if (!manualPlayingScheduleId) return null;
    return internalSchedules.find((s) => s.id === manualPlayingScheduleId) || null;
  }, [internalSchedules, manualPlayingScheduleId]);

  const [isClearingAudios, setIsClearingAudios] = useState(false);

  const handleResetToStandard = async () => {
    if (!confirm('Kembalikan ke jadwal standar 31 KA Feeder? Jadwal kustom yang dibuat manual akan ditimpa.')) return;
    setIsResetting(true);
    try {
      await seedDefaultSchedules();
      alert('Jadwal berhasil di-reset ke standar 31 KA (bersih dari file audio)!');
    } catch (err: any) {
      console.error('Reset error:', err);
      alert('Gagal reset database: ' + err.message);
    } finally {
      setIsResetting(false);
    }
  };

  const handleClearAllAudios = async () => {
    if (
      !confirm(
        'Hapus seluruh file audio rekaman/MP3 dari semua jadwal kereta?\n\nJadwal dan jam keberangkatan kereta TIDAK AKAN terhapus, hanya data file audio yang dikosongkan agar Anda dapat menginput file MP3 secara manual.'
      )
    ) {
      return;
    }
    setIsClearingAudios(true);
    try {
      await clearAllAudiosFromAllSchedules();
      alert('Semua data file audio berhasil dihapus! Seluruh slot audio kini kosong dan siap diinput manual.');
    } catch (err: any) {
      console.error('Error clearing all audios:', err);
      alert('Gagal menghapus file audio: ' + err.message);
    } finally {
      setIsClearingAudios(false);
    }
  };

  return (
    <div className="space-y-5 text-slate-900">
      {/* Banner Status Pengumuman Manual Aktif (Sedang Mengudara - Tampil di semua sub-halaman admin) */}
      {manualPlayingSchedule && (
        <div className="bg-white border border-emerald-300 ring-2 ring-emerald-500/15 rounded-2xl p-4 shadow-sm flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-emerald-600 text-white flex items-center justify-center flex-shrink-0 shadow-xs">
              <BellRing className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
                  Sedang Mengudara
                </span>
                <span className="text-slate-300">·</span>
                <span className="font-mono-tabular text-slate-900 font-bold text-sm">
                  KA Feeder {manualPlayingSchedule.feederTrainNo} (Whoosh {manualPlayingSchedule.whooshTrainNo})
                </span>
                <span className="text-slate-300">·</span>
                <span className="text-xs text-slate-600 font-mono-tabular">
                  {manualPlayingSchedule.departureTime} WIB
                </span>
              </div>
              <div className="text-xs font-semibold mt-1.5 flex items-center gap-2 flex-wrap">
                {manualPlayingPhase === 'chime_start' && (
                  <span className="text-amber-800 flex items-center gap-1.5 bg-amber-50 px-2.5 py-1 rounded-lg border border-amber-200">
                    <Bell className="w-3.5 h-3.5 text-amber-600 animate-spin" />
                    Tahap 1: Membunyikan Bell Stasiun Pembuka...
                  </span>
                )}
                {manualPlayingPhase === 'announcing' && (
                  <span className="text-emerald-800 flex items-center gap-1.5 bg-emerald-50 px-2.5 py-1 rounded-lg border border-emerald-200">
                    <Megaphone className="w-3.5 h-3.5 text-emerald-600 animate-pulse" />
                    Tahap 2: Menyiarkan Pengumuman Suara Resmi / MP3...
                  </span>
                )}
                {manualPlayingPhase === 'chime_end' && (
                  <span className="text-blue-800 flex items-center gap-1.5 bg-blue-50 px-2.5 py-1 rounded-lg border border-blue-200">
                    <Bell className="w-3.5 h-3.5 text-blue-600 animate-spin" />
                    Tahap 3: Membunyikan Bell Stasiun Penutup...
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            onClick={handleStopManualAnnouncement}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center gap-2 shadow-xs transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title="Hentikan pemutaran audio dan chime stasiun sekarang"
          >
            <VolumeX className="w-4 h-4" />
            <span>Hentikan Siaran</span>
          </button>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SECTION 1: JADWAL KA FEEDER & AUDIO PER KERETA                        */}
      {/* ===================================================================== */}
      {activeSection === 'schedules' && (
        <div className="space-y-5">
          {/* Metric Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center gap-3.5 shadow-2xs">
              <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-100 text-blue-600 flex items-center justify-center flex-shrink-0">
                <Train className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider truncate">Total KA</div>
                <div className="text-2xl font-extrabold text-slate-900 font-mono-tabular leading-tight mt-0.5">{totalSchedules}</div>
                <div className="text-[11px] text-slate-500 truncate">{activeSchedules} aktif di display</div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center gap-3.5 shadow-2xs">
              <div className="w-10 h-10 rounded-lg bg-emerald-50 border border-emerald-100 text-emerald-600 flex items-center justify-center flex-shrink-0">
                <CheckCircle className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider truncate">KA Aktif</div>
                <div className="text-2xl font-extrabold text-slate-900 font-mono-tabular leading-tight mt-0.5">{activeSchedules}</div>
                <div className="text-[11px] text-slate-500 truncate">Tampil di layar TV</div>
              </div>
            </div>

            <div className={`bg-white border rounded-xl p-4 flex items-center gap-3.5 shadow-2xs transition-colors ${
              delayedCount > 0 ? 'border-amber-300 bg-amber-50/30' : 'border-slate-200'
            }`}>
              <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 border ${
                delayedCount > 0
                  ? 'bg-amber-100 border-amber-200 text-amber-700'
                  : 'bg-slate-50 border-slate-200 text-slate-500'
              }`}>
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider truncate">KA Delay</div>
                <div className="text-2xl font-extrabold text-slate-900 font-mono-tabular leading-tight mt-0.5">{delayedCount}</div>
                <div className={`text-[11px] truncate ${delayedCount > 0 ? 'text-amber-700 font-medium' : 'text-slate-500'}`}>
                  {delayedCount > 0 ? 'Status delay aktif' : 'Semua tepat waktu'}
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center gap-3.5 shadow-2xs">
              <div className="w-10 h-10 rounded-lg bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center flex-shrink-0">
                <FileAudio className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider truncate">Audio MP3</div>
                <div className="text-2xl font-extrabold text-slate-900 font-mono-tabular leading-tight mt-0.5">{uploadedAudioCount}</div>
                <div className="text-[11px] text-slate-500 truncate">Jadwal dengan file</div>
              </div>
            </div>
          </div>

          {/* Ringkasan Konfigurasi Siaran & Akses Cepat */}
          <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
            <div className="flex items-center gap-3 flex-wrap text-xs text-slate-600">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <Volume2 className="w-4 h-4 text-blue-600" />
                Volume Master: <strong className="font-mono-tabular text-slate-900">{Math.round(testVolume * 100)}%</strong>
              </span>
              <span className="text-slate-300">·</span>
              <span className="inline-flex items-center gap-1.5">
                Redam Akhiran:
                <strong className="font-mono-tabular text-slate-900">
                  {tailDuckingEnabled ? `${tailDuckingPercent}% (${tailDuckingSeconds.toFixed(1)}s)` : 'Nonaktif'}
                </strong>
              </span>
              <span className="text-slate-300 hidden md:inline">·</span>
              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <span className="text-slate-600">Animasi Gate PIDS:</span>
                <input
                  type="checkbox"
                  checked={gateAnimationEnabled === true}
                  onChange={(e) => onToggleGateAnimation?.(e.target.checked)}
                  className="sr-only peer"
                />
                <span className="relative inline-block w-9 h-5 bg-slate-200 rounded-full peer peer-checked:bg-emerald-600 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-4 border border-slate-300 peer-checked:border-emerald-600" />
                <span className="font-mono-tabular font-bold text-slate-900 text-[11px]">
                  {gateAnimationEnabled ? 'ON' : 'OFF'}
                </span>
              </label>
            </div>

            {onChangeSection && (
              <button
                type="button"
                onClick={() => onChangeSection('audio')}
                className="text-xs font-semibold text-blue-700 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 self-start sm:self-center"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>Buka Audio &amp; Mixer TOA</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Panel Siaran Langsung ke Seluruh Perangkat yang Terbuka */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs space-y-3.5">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 pb-3 border-b border-slate-100">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Siaran Langsung ke Seluruh Perangkat
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Memicu pemutaran audio serentak di semua layar TV PIDS dan perangkat yang sedang terbuka, mengikuti profil volume masing-masing perangkat.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-600 font-mono-tabular whitespace-nowrap shrink-0">
                <span className={isBroadcastConnected ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                  {isBroadcastConnected ? 'Tersambung' : 'Menyambungkan...'}
                </span>
                <span className="text-slate-300" aria-hidden="true">·</span>
                <span>
                  <strong className="text-slate-900">{broadcastPresence?.pidsCount ?? 0}</strong> Layar TV PIDS
                </span>
                <span className="text-slate-300" aria-hidden="true">·</span>
                <span>
                  <strong className="text-slate-900">{broadcastPresence?.adminCount ?? 0}</strong> Admin
                </span>
              </div>
            </div>

            <div className="flex flex-col xl:flex-row xl:items-center gap-2.5">
              {/* Segmented Mode Toggle */}
              <div className="inline-flex rounded-lg bg-slate-100 p-1 border border-slate-200 self-start shrink-0">
                <button
                  type="button"
                  onClick={() => setBroadcastMode('schedule')}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    broadcastMode === 'schedule'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Pengumuman Jadwal
                </button>
                <button
                  type="button"
                  onClick={() => setBroadcastMode('universal')}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    broadcastMode === 'universal'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Audio Universal
                </button>
              </div>

              {/* Target Selectors */}
              {broadcastMode === 'schedule' ? (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1 min-w-0">
                  <select
                    value={selectedBroadcastSchedule?.id || ''}
                    onChange={(e) => setBroadcastScheduleId(e.target.value)}
                    className="bg-slate-50 border border-slate-300 hover:border-blue-500 text-slate-900 text-xs rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:bg-white cursor-pointer sm:w-56 font-mono-tabular"
                    aria-label="Pilih jadwal KA untuk disiarkan"
                  >
                    {internalSchedules.map((sc) => (
                      <option key={sc.id} value={sc.id}>
                        {sc.departureTime} · {sc.whooshTrainNo} / KA {sc.feederTrainNo}
                      </option>
                    ))}
                  </select>

                  <select
                    value={broadcastSlotKey}
                    onChange={(e) => setBroadcastSlotKey(e.target.value)}
                    className="bg-slate-50 border border-slate-300 hover:border-blue-500 text-slate-900 text-xs rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:bg-white cursor-pointer flex-1 min-w-0 font-mono"
                    aria-label="Pilih audio pengumuman untuk disiarkan"
                  >
                    <optgroup label="Berdasarkan Jadwal Pemutaran">
                      {selectedBroadcastOptions.scheduleOptions.map((opt) => (
                        <option key={opt.key} value={opt.key}>
                          {opt.label} ({opt.sublabel})
                        </option>
                      ))}
                    </optgroup>
                    {selectedBroadcastOptions.fileOptions.length > 0 && (
                      <optgroup label="Berdasarkan File MP3">
                        {selectedBroadcastOptions.fileOptions.map((opt) => (
                          <option key={opt.key} value={opt.key}>
                            {opt.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              ) : (
                <div className="flex-1 min-w-0 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 truncate">
                  {appSettings?.universalPreOpenFileName ? (
                    <>
                      File aktif:{' '}
                      <strong className="text-slate-900 font-mono">
                        {appSettings.universalPreOpenFileName}
                      </strong>
                    </>
                  ) : (
                    'Belum ada file Audio Universal yang terpasang.'
                  )}
                </div>
              )}

              {/* Chime Checkbox & Action Buttons */}
              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer select-none px-2 py-1.5">
                  <input
                    type="checkbox"
                    checked={broadcastIncludeChime}
                    onChange={(e) => setBroadcastIncludeChime(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                  <span>Bell Stasiun</span>
                </label>

                <button
                  type="button"
                  disabled={
                    isSendingBroadcast ||
                    (broadcastMode === 'schedule' && !selectedBroadcastSchedule) ||
                    (broadcastMode === 'universal' && !appSettings?.universalPreOpenUrl)
                  }
                  onClick={() => {
                    if (broadcastMode === 'universal') {
                      void handleBroadcastUniversal(broadcastIncludeChime);
                    } else if (selectedBroadcastSchedule) {
                      void handleBroadcastScheduleAnnouncement(
                        selectedBroadcastSchedule,
                        broadcastSlotKey as ManualAnnouncementType,
                        broadcastIncludeChime
                      );
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white shadow-2xs transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Megaphone className="w-3.5 h-3.5" />
                  <span>
                    {isSendingBroadcast ? 'Mengirim...' : 'Putar di Semua Perangkat'}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={isStoppingBroadcast}
                  onClick={() => void handleStopAllBroadcast()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                  title="Hentikan pemutaran audio di seluruh perangkat yang sedang terbuka"
                >
                  <VolumeX className="w-3.5 h-3.5" />
                  <span>{isStoppingBroadcast ? 'Menghentikan...' : 'Stop Semua'}</span>
                </button>
              </div>
            </div>

            {(broadcastFeedback || activeBroadcastCommand) && (
              <div
                className={`text-xs px-3 py-2 rounded-lg border flex items-center justify-between gap-2 ${
                  broadcastFeedback?.type === 'error'
                    ? 'bg-rose-50 border-rose-200 text-rose-700'
                    : 'bg-slate-50 border-slate-200 text-slate-700'
                }`}
              >
                <span className="truncate">
                  {broadcastFeedback
                    ? broadcastFeedback.text
                    : `Sedang menyiarkan ke semua perangkat: ${activeBroadcastCommand?.label || 'Audio PIDS'}`}
                </span>
                {broadcastFeedback && (
                  <button
                    type="button"
                    onClick={() => setBroadcastFeedback(null)}
                    className="text-slate-400 hover:text-slate-700 text-xs font-semibold cursor-pointer shrink-0"
                  >
                    Tutup
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Control Bar: Search, Status Filter & Action Buttons */}
          <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-4 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3 shadow-2xs">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 flex-1">
              {/* Search */}
              <div className="relative w-full sm:w-72">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-2.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cari nomor KA (G1004) / jam..."
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-600 focus:bg-white transition-colors"
                />
              </div>

              {/* Status Filter Tabs */}
              <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200 self-start">
                <button
                  type="button"
                  onClick={() => setStatusFilter('all')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                    statusFilter === 'all'
                      ? 'bg-white text-slate-900 shadow-2xs border border-slate-200/80'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Semua ({totalSchedules})
                </button>
                <button
                  type="button"
                  onClick={() => setStatusFilter('active')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                    statusFilter === 'active'
                      ? 'bg-white text-emerald-700 shadow-2xs border border-slate-200/80'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Aktif ({activeSchedules})
                </button>
                <button
                  type="button"
                  onClick={() => setStatusFilter('delayed')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                    statusFilter === 'delayed'
                      ? 'bg-white text-amber-700 shadow-2xs border border-slate-200/80'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Delay ({delayedCount})
                </button>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex items-center gap-2 flex-wrap justify-start xl:justify-end">
              {onOpenSimulate && (
                <button
                  onClick={() => onOpenSimulate()}
                  className="text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 px-3 py-2 rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                  title="Buka Simulasi Rute Real-time Bandung-Cimahi-Padalarang (/admin/simulate)"
                >
                  <Navigation className="w-3.5 h-3.5 text-blue-600" />
                  <span>Live Tracking</span>
                </button>
              )}

              <button
                onClick={handleClearAllAudios}
                disabled={isClearingAudios}
                className="text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-3 py-2 rounded-xl transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                title="Hapus seluruh data file audio dari semua jadwal (agar bersih untuk input manual)"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                <span>{isClearingAudios ? 'Menghapus Audio...' : 'Hapus Semua Audio'}</span>
              </button>

              <button
                onClick={handleResetToStandard}
                disabled={isResetting}
                className="text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 px-3 py-2 rounded-xl transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                title="Kembalikan database ke 31 jadwal resmi (tanpa audio)"
              >
                <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
                <span>{isResetting ? 'Mereset...' : 'Reset 31 KA'}</span>
              </button>

              <button
                onClick={() => {
                  setEditingSchedule(null);
                  setIsAddModalOpen(true);
                }}
                className="text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 px-3.5 py-2 rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                <span>Tambah Jadwal</span>
              </button>
            </div>
          </div>

          {/* 1. Mobile Cards View (Tampilan Khusus Layar HP / Smartphone & Tablet - block lg:hidden) */}
          <div className="block lg:hidden space-y-3.5">
            {filteredSchedules.length === 0 ? (
              <div className="py-12 text-center text-slate-500 bg-white border border-slate-200 rounded-2xl p-6">
                <AlertCircle className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                <p className="font-semibold text-slate-900">Tidak ada jadwal ditemukan</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Coba kata kunci pencarian lain atau tambahkan jadwal baru.
                </p>
              </div>
            ) : (
              filteredSchedules.map((item, index) => {
                const { scheduleOptions, fileOptions } = getSchedulePlaybackOptions(item);
                const filterMode = audioFilterMode[item.id] || 'all';
                const currentSelectedKey = selectedAnnounceType[item.id] || scheduleOptions[0]?.key || 'slot_pre_open';
                const selectedOptionObj =
                  [...scheduleOptions, ...fileOptions].find((o) => o.key === currentSelectedKey) ||
                  scheduleOptions[0];

                const hasPreOpen = Boolean(
                  item.audioPreOpenUrl ||
                  item.audioPreOpenFileName ||
                  appSettings?.universalPreOpenFileName ||
                  appSettings?.universalPreOpenUrl
                );
                const hasGateOpen = Boolean(item.audioGateOpenUrl || item.audioGateOpenFileName);
                const customAlerts = item.customAudioAlerts || [];
                const totalAudioCount = fileOptions.length;
                const isThisPlaying = playingAudioId === item.id;
                const isManualPlayingThis = manualPlayingScheduleId === item.id;

                return (
                  <div
                    key={`mobile-${item.id}`}
                    className={`bg-white border rounded-2xl p-4 shadow-xs flex flex-col gap-3 transition-colors ${
                      item.isDelayed
                        ? 'border-amber-300 bg-amber-50/20'
                        : item.isActive === false
                        ? 'border-slate-200 opacity-65 bg-slate-50'
                        : 'border-slate-200'
                    }`}
                  >
                    {/* Header Kartu: Nomor KA, Whoosh, Delay badge & Status Toggle */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-mono-tabular font-semibold text-slate-500">
                          #{index + 1}
                        </span>
                        <span className="font-mono-tabular font-extrabold text-sm text-slate-900 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-md">
                          {item.feederTrainNo}
                        </span>
                        <span className="font-mono-tabular font-bold text-xs text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md">
                          {item.whooshTrainNo}
                        </span>
                        {item.isDelayed && (
                          <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1.5 py-0.5 rounded-md flex items-center gap-1 font-mono-tabular">
                            <AlertTriangle className="w-2.5 h-2.5" />
                            Delay +{item.delayMinutes}m
                          </span>
                        )}
                      </div>

                      {/* Toggle Aktif / Nonaktif */}
                      <button
                        onClick={() => handleToggleActive(item)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-colors flex items-center gap-1.5 cursor-pointer flex-shrink-0 ${
                          item.isActive !== false
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                        }`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full ${item.isActive !== false ? 'bg-emerald-600' : 'bg-slate-400'}`} />
                        <span>{item.isActive !== false ? 'Aktif' : 'Off'}</span>
                      </button>
                    </div>

                    {/* Grid Waktu 3 Stasiun */}
                    <div className="grid grid-cols-3 gap-2 bg-slate-50 p-2.5 rounded-xl border border-slate-200 text-center">
                      <div>
                        <div className="text-[10px] text-slate-500 font-bold uppercase flex items-center justify-center gap-0.5">
                          <Clock className="w-2.5 h-2.5 text-blue-600" />
                          <span>Bandung</span>
                        </div>
                        {item.isDelayed && item.delayedDepartureTime ? (
                          <div className="mt-0.5">
                            <span className="font-mono-tabular text-[11px] text-slate-400 line-through block">{item.departureTime}</span>
                            <span className="font-mono-tabular font-extrabold text-amber-700 text-sm">{item.delayedDepartureTime} WIB</span>
                          </div>
                        ) : (
                          <div className="font-mono-tabular font-extrabold text-slate-900 text-sm mt-0.5">
                            {item.departureTime} <span className="text-[9px] text-slate-500 font-semibold">WIB</span>
                          </div>
                        )}
                      </div>

                      <div className="border-x border-slate-200 px-1">
                        <div className="text-[10px] text-slate-500 font-bold uppercase flex items-center justify-center gap-0.5">
                          <Clock className="w-2.5 h-2.5 text-rose-600" />
                          <span>Whoosh PDL</span>
                        </div>
                        {item.isDelayed && item.delayedWhooshDepartureTime ? (
                          <div className="mt-0.5">
                            <span className="font-mono-tabular text-[11px] text-slate-400 line-through block">{item.whooshDepartureTime}</span>
                            <span className="font-mono-tabular font-extrabold text-amber-700 text-sm">{item.delayedWhooshDepartureTime} WIB</span>
                          </div>
                        ) : (
                          <div className="font-mono-tabular font-extrabold text-blue-700 text-sm mt-0.5">
                            {item.whooshDepartureTime} <span className="text-[9px] text-slate-500 font-semibold">WIB</span>
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="text-[10px] text-slate-500 font-bold uppercase">Tiba PDL</div>
                        <div className="font-mono-tabular font-bold text-slate-700 text-sm mt-0.5">
                          {item.delayedFeederArrivalTime || item.feederArrivalTime} <span className="text-[9px] text-slate-400 font-semibold">WIB</span>
                        </div>
                      </div>
                    </div>

                    {/* Section Audio Pengumuman Mobile */}
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex flex-col gap-2.5">
                      {/* Slot Status Chips */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            setAudioTargetSlot('pre_open');
                            setAudioTargetSchedule(item);
                          }}
                          className={`text-[10px] px-2 py-0.5 rounded-md border font-semibold transition-colors flex items-center gap-1 cursor-pointer ${
                            hasPreOpen
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                              : 'bg-white text-slate-500 border-slate-200 hover:border-slate-300'
                          }`}
                          title="Slot 1: 2 Menit Sebelum Gate Buka"
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${hasPreOpen ? 'bg-emerald-600' : 'bg-slate-400'}`} />
                          <span>2m Buka</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setAudioTargetSlot('gate_open');
                            setAudioTargetSchedule(item);
                          }}
                          className={`text-[10px] px-2 py-0.5 rounded-md border font-semibold transition-colors flex items-center gap-1 cursor-pointer ${
                            hasGateOpen
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                              : 'bg-white text-slate-500 border-slate-200 hover:border-slate-300'
                          }`}
                          title="Slot 2: Gate Masuk Dibuka"
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${hasGateOpen ? 'bg-emerald-600' : 'bg-slate-400'}`} />
                          <span>Gate Buka</span>
                        </button>

                        {customAlerts.map((ca) => (
                          <button
                            key={ca.id}
                            type="button"
                            onClick={() => {
                              setAudioTargetSlot(`custom_${ca.id}`);
                              setAudioTargetSchedule(item);
                            }}
                            className="text-[10px] px-2 py-0.5 rounded-md border font-semibold bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100 transition-colors flex items-center gap-1 cursor-pointer"
                            title={`Custom: ${ca.label}`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-blue-600" />
                            <span className="max-w-[70px] truncate">{ca.label}</span>
                          </button>
                        ))}

                        <button
                          type="button"
                          onClick={() => {
                            setAudioTargetSlot('new_custom');
                            setAudioTargetSchedule(item);
                          }}
                          className="text-[10px] px-2 py-0.5 rounded-md border border-dashed border-blue-300 text-blue-700 hover:bg-blue-50 transition-colors flex items-center gap-0.5 cursor-pointer ml-auto"
                          title="Tambah slot audio kustom baru"
                        >
                          <Plus className="w-2.5 h-2.5" />
                          <span>Waktu</span>
                        </button>
                      </div>

                      {/* Filter Mode Selector */}
                      <div className="flex items-center gap-1 text-[10px] bg-white p-1 rounded-lg border border-slate-200">
                        <span className="text-slate-400 font-semibold px-1">Mode:</span>
                        <button
                          type="button"
                          onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'all' }))}
                          className={`px-2 py-0.5 rounded transition-all font-semibold cursor-pointer ${
                            filterMode === 'all'
                              ? 'bg-blue-600 text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Semua
                        </button>
                        <button
                          type="button"
                          onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'schedule' }))}
                          className={`px-2 py-0.5 rounded transition-all font-semibold cursor-pointer ${
                            filterMode === 'schedule'
                              ? 'bg-blue-600 text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Waktu Jadwal
                        </button>
                        <button
                          type="button"
                          onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'file' }))}
                          className={`px-2 py-0.5 rounded transition-all font-semibold cursor-pointer ${
                            filterMode === 'file'
                              ? 'bg-blue-600 text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Nama File ({fileOptions.length})
                        </button>
                      </div>

                      {/* Dropdown Selection */}
                      <select
                        value={currentSelectedKey}
                        onChange={(e) => {
                          setSelectedAnnounceType((prev) => ({
                            ...prev,
                            [item.id]: e.target.value as ManualAnnouncementType,
                          }));
                        }}
                        className="w-full bg-white border border-slate-300 text-slate-900 text-xs rounded-xl px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600 font-mono cursor-pointer"
                      >
                        {(filterMode === 'all' || filterMode === 'schedule') && (
                          <optgroup label="BERDASARKAN JADWAL PEMUTARAN">
                            {scheduleOptions.map((opt) => (
                              <option key={opt.key} value={opt.key}>
                                {opt.label} • {opt.sublabel}
                              </option>
                            ))}
                          </optgroup>
                        )}

                        {(filterMode === 'all' || filterMode === 'file') && fileOptions.length > 0 && (
                          <optgroup label="BERDASARKAN NAMA FILE MP3">
                            {fileOptions.map((opt) => (
                              <option key={opt.key} value={opt.key}>
                                {opt.label} • {opt.sublabel}
                              </option>
                            ))}
                          </optgroup>
                        )}

                        {filterMode === 'file' && fileOptions.length === 0 && (
                          <option disabled value="">
                            (Belum ada file MP3 yang diunggah)
                          </option>
                        )}
                      </select>

                      {/* Ribbon Info Audio yang Dipilih */}
                      {selectedOptionObj && (
                        <div className="flex items-center justify-between gap-1.5 text-[10px] bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-600">
                          <div className="flex items-center gap-1.5 truncate">
                            {selectedOptionObj.timeStr && (
                              <span className="font-mono-tabular font-bold text-blue-700 flex items-center gap-0.5">
                                <Clock className="w-2.5 h-2.5" />
                                {selectedOptionObj.timeStr} WIB
                              </span>
                            )}
                            <span className="text-slate-500 truncate">· {selectedOptionObj.sublabel}</span>
                          </div>
                          {selectedOptionObj.lang === 'bilingual' && (
                            <span className="text-[9px] bg-emerald-50 text-emerald-700 border border-emerald-200 rounded px-1.5 font-bold whitespace-nowrap">
                              ID ➔ EN
                            </span>
                          )}
                          {selectedOptionObj.lang === 'id' && (
                            <span className="text-[9px] bg-blue-50 text-blue-700 border border-blue-200 rounded px-1.5 font-bold whitespace-nowrap">
                              ID
                            </span>
                          )}
                          {selectedOptionObj.lang === 'en' && (
                            <span className="text-[9px] bg-indigo-50 text-indigo-700 border border-indigo-200 rounded px-1.5 font-bold whitespace-nowrap">
                              EN
                            </span>
                          )}
                        </div>
                      )}

                      {/* Tombol Aksi Siaran & Preview */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handlePlayManualAnnouncement(item)}
                            className={`flex-1 py-2.5 px-3 rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                              isManualPlayingThis
                                ? 'bg-rose-600 text-white border border-rose-600'
                                : 'bg-emerald-600 hover:bg-emerald-700 text-white'
                            }`}
                          >
                            {isManualPlayingThis ? (
                              <>
                                <VolumeX className="w-4 h-4" />
                                <span>
                                  {manualPlayingPhase === 'chime_start' && 'Bell Buka...'}
                                  {manualPlayingPhase === 'announcing' && 'Siaran...'}
                                  {manualPlayingPhase === 'chime_end' && 'Bell Tutup...'}
                                  {manualPlayingPhase === 'idle' && 'Stop'}
                                </span>
                              </>
                            ) : (
                              <>
                                <Bell className="w-4 h-4" />
                                <span>Putar Lokal</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={isSendingBroadcast}
                            onClick={() => {
                              if (activeBroadcastCommand?.scheduleId === item.id) {
                                void handleStopAllBroadcast();
                              } else {
                                void handleBroadcastScheduleAnnouncement(item, currentSelectedKey, true);
                              }
                            }}
                            className={`flex-1 py-2.5 px-3 rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                              activeBroadcastCommand?.scheduleId === item.id
                                ? 'bg-rose-600 hover:bg-rose-700 text-white'
                                : 'bg-blue-600 hover:bg-blue-700 text-white'
                            }`}
                            title="Putar pengumuman ini serentak di seluruh perangkat yang terbuka"
                          >
                            {activeBroadcastCommand?.scheduleId === item.id ? (
                              <>
                                <VolumeX className="w-4 h-4" />
                                <span>Stop Semua</span>
                              </>
                            ) : (
                              <>
                                <Megaphone className="w-4 h-4" />
                                <span>Semua Perangkat</span>
                              </>
                            )}
                          </button>
                        </div>

                        <div className="flex items-center gap-2">
                          {totalAudioCount > 0 && (
                            <button
                              type="button"
                              onClick={() => handlePlayPreview(item)}
                              className="flex-1 py-2 px-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                              title="Preview Cepat Audio MP3 Mentah"
                            >
                              {isThisPlaying ? <Pause className="w-3.5 h-3.5 text-blue-600" /> : <Play className="w-3.5 h-3.5 text-blue-600" />}
                              <span>Preview</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setAudioTargetSlot('pre_open');
                              setAudioTargetSchedule(item);
                            }}
                            className="flex-1 py-2 px-2.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <Upload className="w-3.5 h-3.5 text-blue-600" />
                            <span>{totalAudioCount > 0 ? `Kelola (${totalAudioCount})` : 'Upload'}</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Footer Kartu Mobile: Tombol Delay, Live, Ubah & Hapus */}
                    <div className="flex items-center justify-between gap-1.5 pt-2 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => setDelayTargetSchedule(item)}
                        className={`flex-1 py-2 px-2.5 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                          item.isDelayed
                            ? 'bg-amber-500 text-slate-950 border-amber-500'
                            : 'bg-white text-amber-700 border-amber-200 hover:bg-amber-50'
                        }`}
                      >
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>{item.isDelayed ? `Delay (+${item.delayMinutes ?? 0}m)` : 'Atur Delay'}</span>
                      </button>

                      {onOpenSimulate && (
                        <button
                          type="button"
                          onClick={() => onOpenSimulate(item.id)}
                          className="py-2 px-3 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 transition-colors flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <Radio className="w-3.5 h-3.5 text-emerald-600" />
                          <span>Live Track</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setEditingSchedule(item);
                          setIsAddModalOpen(true);
                        }}
                        className="p-2 rounded-xl bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 hover:text-slate-900 transition-colors cursor-pointer"
                        title="Ubah Jadwal"
                      >
                        <Edit2 className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDelete(item.id, item.whooshTrainNo)}
                        className="p-2 rounded-xl bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-rose-600 transition-colors cursor-pointer"
                        title="Hapus Jadwal"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* 2. Desktop Management Table (Tampilan Khusus Layar Laptop / Desktop - hidden lg:block) */}
          <div className="hidden lg:block bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold tracking-wider text-slate-500 uppercase">
                    <th className="py-3.5 px-4 text-center w-12">No</th>
                    <th className="py-3.5 px-4">No. Kereta</th>
                    <th className="py-3.5 px-4">
                      <div className="flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-blue-600" />
                        <span>Berangkat Bandung</span>
                      </div>
                    </th>
                    <th className="py-3.5 px-4">
                      <div className="flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-rose-600" />
                        <span>Berangkat Whoosh</span>
                      </div>
                    </th>
                    <th className="py-3.5 px-4">Tiba Padalarang</th>
                    <th className="py-3.5 px-4 text-center">Status Display</th>
                    <th className="py-3.5 px-4">Audio Pengumuman (+ Bell Stasiun)</th>
                    <th className="py-3.5 px-4 text-center">Aksi</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredSchedules.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-12 text-center text-slate-500 bg-white">
                        <AlertCircle className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                        <p className="font-semibold text-slate-900">Tidak ada jadwal ditemukan</p>
                        <p className="text-xs text-slate-500 mt-0.5">
                          Coba kata kunci pencarian lain atau tambahkan jadwal baru.
                        </p>
                      </td>
                    </tr>
                  ) : (
                    filteredSchedules.map((item, index) => {
                      const { scheduleOptions, fileOptions } = getSchedulePlaybackOptions(item);
                      const filterMode = audioFilterMode[item.id] || 'all';
                      const currentSelectedKey = selectedAnnounceType[item.id] || scheduleOptions[0]?.key || 'slot_pre_open';
                      const selectedOptionObj =
                        [...scheduleOptions, ...fileOptions].find((o) => o.key === currentSelectedKey) ||
                        scheduleOptions[0];

                      const hasPreOpen = Boolean(item.audioPreOpenUrl || item.audioPreOpenFileName);
                      const hasGateOpen = Boolean(item.audioGateOpenUrl || item.audioGateOpenFileName);
                      const customAlerts = item.customAudioAlerts || [];
                      const totalAudioCount = fileOptions.length;
                      const isThisPlaying = playingAudioId === item.id;
                      const isManualPlayingThis = manualPlayingScheduleId === item.id;

                      return (
                        <tr
                          key={item.id}
                          className={`hover:bg-slate-50/90 transition-colors ${
                            item.isActive === false ? 'opacity-55 bg-slate-50/70' : 'bg-white'
                          }`}
                        >
                          {/* No */}
                          <td className="py-3.5 px-4 text-center font-mono-tabular text-xs text-slate-400">
                            {index + 1}
                          </td>

                          {/* No. Kereta */}
                          <td className="py-3.5 px-4">
                            <div className="font-extrabold text-slate-900 tracking-tight text-sm flex items-center gap-1.5">
                              <span className="font-mono-tabular">{item.whooshTrainNo}</span>
                              {item.isDelayed && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-bold uppercase flex items-center gap-0.5">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  +{item.delayMinutes ?? 0}m
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono-tabular mt-0.5">
                              {item.feederTrainNo}
                            </div>
                            {item.isDelayed && item.delayReason && (
                              <div className="text-[10px] text-amber-700 italic mt-0.5 truncate max-w-[150px]">
                                {item.delayReason}
                              </div>
                            )}
                          </td>

                          {/* Berangkat Bandung */}
                          <td className="py-3.5 px-4">
                            {item.isDelayed && item.delayedDepartureTime ? (
                              <div className="flex flex-col">
                                <div className="flex items-baseline gap-1">
                                  <span className="font-mono-tabular text-xs text-slate-400 line-through">
                                    {item.departureTime}
                                  </span>
                                  <span className="font-mono-tabular font-extrabold text-amber-700 text-base">
                                    {item.delayedDepartureTime}
                                  </span>
                                  <span className="text-[10px] text-amber-700 ml-0.5 font-semibold">WIB</span>
                                </div>
                                <span className="text-[10px] text-amber-700 font-semibold">
                                  Terlambat (+{item.delayMinutes ?? 0}m)
                                </span>
                              </div>
                            ) : (
                              <div>
                                <span className="font-mono-tabular font-extrabold text-slate-900 text-base">
                                  {item.departureTime}
                                </span>
                                <span className="text-[10px] text-slate-500 ml-1 font-semibold">WIB</span>
                              </div>
                            )}
                          </td>

                          {/* Berangkat Whoosh (Padalarang) */}
                          <td className="py-3.5 px-4">
                            {item.isDelayed && item.delayedWhooshDepartureTime ? (
                              <div className="flex flex-col">
                                <div className="flex items-baseline gap-1">
                                  <span className="font-mono-tabular text-xs text-slate-400 line-through">
                                    {item.whooshDepartureTime}
                                  </span>
                                  <span className="font-mono-tabular font-extrabold text-amber-700 text-base">
                                    {item.delayedWhooshDepartureTime}
                                  </span>
                                  <span className="text-[10px] text-amber-700 ml-0.5 font-semibold">WIB</span>
                                </div>
                                <span className="text-[10px] text-amber-700 font-semibold">
                                  Terlambat (+{item.delayMinutes ?? 0}m)
                                </span>
                              </div>
                            ) : (
                              <div>
                                <span className="font-mono-tabular font-extrabold text-blue-700 text-base">
                                  {item.whooshDepartureTime}
                                </span>
                                <span className="text-[10px] text-slate-500 ml-1 font-semibold">WIB</span>
                              </div>
                            )}
                          </td>

                          {/* Tiba Padalarang */}
                          <td className="py-3.5 px-4 font-mono-tabular text-xs text-slate-600">
                            {item.isDelayed && item.delayedFeederArrivalTime ? (
                              <span className="text-amber-700 font-bold">
                                {item.delayedFeederArrivalTime} WIB
                              </span>
                            ) : (
                              <span>{item.feederArrivalTime} WIB</span>
                            )}
                          </td>

                          {/* Toggle Aktif / Non-Aktif */}
                          <td className="py-3.5 px-4 text-center">
                            <button
                              onClick={() => handleToggleActive(item)}
                              className={`text-xs px-2.5 py-1 rounded-full font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                item.isActive !== false
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                  : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                              }`}
                              title="Klik untuk ubah status tampil di layar publik"
                            >
                              {item.isActive !== false ? 'Aktif' : 'Non-Aktif'}
                            </button>
                          </td>

                          {/* Audio MP3 Column */}
                          <td className="py-3.5 px-4">
                            <div className="flex flex-col gap-2 min-w-[290px]">
                              {/* Slot Status Chips */}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <button
                                  onClick={() => {
                                    setAudioTargetSlot('pre_open');
                                    setAudioTargetSchedule(item);
                                  }}
                                  className={`text-[10px] font-mono px-2 py-0.5 rounded-md border font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                                    hasPreOpen
                                      ? 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100'
                                      : 'bg-slate-50 text-slate-500 border-slate-200 hover:text-slate-700'
                                  }`}
                                  title={hasPreOpen ? 'File MP3 2 mnt sebelum buka aktif (Klik untuk kelola)' : 'Klik untuk upload/rekam slot 2m Buka'}
                                >
                                  <span className={`w-1.5 h-1.5 rounded-full ${hasPreOpen ? 'bg-blue-600' : 'bg-slate-400'}`}></span>
                                  2m Buka
                                </button>

                                <button
                                  onClick={() => {
                                    setAudioTargetSlot('gate_open');
                                    setAudioTargetSchedule(item);
                                  }}
                                  className={`text-[10px] font-mono px-2 py-0.5 rounded-md border font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                                    hasGateOpen
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                      : 'bg-slate-50 text-slate-500 border-slate-200 hover:text-slate-700'
                                  }`}
                                  title={hasGateOpen ? 'File MP3 saat gate dibuka aktif (Klik untuk kelola)' : 'Klik untuk upload/rekam slot Gate Buka'}
                                >
                                  <span className={`w-1.5 h-1.5 rounded-full ${hasGateOpen ? 'bg-emerald-600' : 'bg-slate-400'}`}></span>
                                  Gate Buka
                                </button>

                                {customAlerts.map((ca) => {
                                  const hasCaAudio = Boolean(ca.audioUrl || ca.audioFileName || ca.audioEnUrl || ca.audioEnFileName);
                                  return (
                                    <button
                                      key={ca.id}
                                      onClick={() => {
                                        setAudioTargetSlot(`custom_${ca.id}`);
                                        setAudioTargetSchedule(item);
                                      }}
                                      className={`text-[10px] font-mono px-2 py-0.5 rounded-md border font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                                        hasCaAudio
                                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
                                          : 'bg-slate-50 text-slate-500 border-slate-200 hover:text-slate-700'
                                      }`}
                                      title={`MP3 Kustom: ${ca.label} (Klik untuk kelola/ganti)`}
                                    >
                                      <span className={`w-1.5 h-1.5 rounded-full ${hasCaAudio ? 'bg-indigo-600' : 'bg-amber-500'}`}></span>
                                      {ca.offsetMinutes}m {ca.relativeTo === 'departure' ? 'Berangkat' : 'Tutup'}
                                    </button>
                                  );
                                })}

                                <button
                                  onClick={() => {
                                    setAudioTargetSlot('new_custom');
                                    setAudioTargetSchedule(item);
                                  }}
                                  className="text-[10px] text-blue-700 hover:text-blue-800 px-1.5 py-0.5 rounded-md border border-dashed border-blue-300 hover:border-blue-500 bg-white flex items-center gap-1 transition-colors cursor-pointer"
                                  title="Tambah waktu pemicu MP3 baru untuk kereta ini"
                                >
                                  <Plus className="w-2.5 h-2.5" />
                                  <span>+ Waktu</span>
                                </button>
                              </div>

                              {/* Filter Mode Selector */}
                              <div className="flex items-center gap-1 text-[10px] bg-slate-100 p-1 rounded-lg border border-slate-200">
                                <span className="text-slate-500 font-semibold px-1">Pilihan:</span>
                                <button
                                  type="button"
                                  onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'all' }))}
                                  className={`px-2 py-0.5 rounded transition-all cursor-pointer font-semibold ${
                                    filterMode === 'all'
                                      ? 'bg-white text-slate-900 shadow-2xs'
                                      : 'text-slate-600 hover:text-slate-900'
                                  }`}
                                  title="Tampilkan semua pilihan jadwal dan nama file"
                                >
                                  Semua
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'schedule' }))}
                                  className={`px-2 py-0.5 rounded transition-all cursor-pointer font-semibold flex items-center gap-1 ${
                                    filterMode === 'schedule'
                                      ? 'bg-white text-blue-700 shadow-2xs'
                                      : 'text-slate-600 hover:text-slate-900'
                                  }`}
                                  title="Pilihan disesuaikan dengan Jadwal Pemutaran"
                                >
                                  <Clock className="w-2.5 h-2.5" />
                                  <span>Waktu Jadwal</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setAudioFilterMode((prev) => ({ ...prev, [item.id]: 'file' }))}
                                  className={`px-2 py-0.5 rounded transition-all cursor-pointer font-semibold flex items-center gap-1 ${
                                    filterMode === 'file'
                                      ? 'bg-white text-indigo-700 shadow-2xs'
                                      : 'text-slate-600 hover:text-slate-900'
                                  }`}
                                  title="Pilihan berdasarkan Nama File MP3 yang tersimpan"
                                >
                                  <FileAudio className="w-2.5 h-2.5" />
                                  <span>Nama File ({fileOptions.length})</span>
                                </button>
                              </div>

                              {/* Control Row */}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <button
                                  type="button"
                                  onClick={() => handlePlayManualAnnouncement(item)}
                                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors shadow-2xs cursor-pointer whitespace-nowrap ${
                                    isManualPlayingThis
                                      ? 'bg-rose-600 hover:bg-rose-700 text-white'
                                      : 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                  }`}
                                  title={
                                    isManualPlayingThis
                                      ? 'Klik untuk Hentikan Siaran Suara Sekarang'
                                      : `Putar Pengumuman Suara KA ${item.feederTrainNo} (dengan Bell Pembuka & Penutup)`
                                  }
                                >
                                  {isManualPlayingThis ? (
                                    <>
                                      <VolumeX className="w-3.5 h-3.5" />
                                      <span>
                                        {manualPlayingPhase === 'chime_start' && 'Bell Buka...'}
                                        {manualPlayingPhase === 'announcing' && 'Siaran...'}
                                        {manualPlayingPhase === 'chime_end' && 'Bell Tutup...'}
                                        {manualPlayingPhase === 'idle' && 'Stop'}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      <Bell className="w-3.5 h-3.5" />
                                      <span>Putar (+Bell)</span>
                                    </>
                                  )}
                                </button>

                                <button
                                  type="button"
                                  disabled={isSendingBroadcast}
                                  onClick={() => {
                                    if (activeBroadcastCommand?.scheduleId === item.id) {
                                      void handleStopAllBroadcast();
                                    } else {
                                      void handleBroadcastScheduleAnnouncement(item, currentSelectedKey, true);
                                    }
                                  }}
                                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors shadow-2xs cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                                    activeBroadcastCommand?.scheduleId === item.id
                                      ? 'bg-rose-600 hover:bg-rose-700 text-white'
                                      : 'bg-blue-600 hover:bg-blue-700 text-white'
                                  }`}
                                  title={
                                    activeBroadcastCommand?.scheduleId === item.id
                                      ? 'Klik untuk hentikan siaran di semua perangkat'
                                      : `Putar pengumuman KA ${item.feederTrainNo} serentak di semua perangkat terbuka`
                                  }
                                >
                                  {activeBroadcastCommand?.scheduleId === item.id ? (
                                    <>
                                      <VolumeX className="w-3.5 h-3.5" />
                                      <span>Stop Semua</span>
                                    </>
                                  ) : (
                                    <>
                                      <Megaphone className="w-3.5 h-3.5" />
                                      <span>Semua Perangkat</span>
                                    </>
                                  )}
                                </button>

                                <select
                                  value={currentSelectedKey}
                                  onChange={(e) =>
                                    setSelectedAnnounceType((prev) => ({
                                      ...prev,
                                      [item.id]: e.target.value as ManualAnnouncementType,
                                    }))
                                  }
                                  className="bg-white border border-slate-300 hover:border-blue-500 text-slate-800 text-[11px] rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500/20 cursor-pointer max-w-[205px] font-mono"
                                  title="Pilih pemicu pengumuman berdasarkan jadwal pemutaran atau nama file rekaman MP3"
                                >
                                  {(filterMode === 'all' || filterMode === 'schedule') && (
                                    <optgroup label="BERDASARKAN JADWAL PEMUTARAN">
                                      {scheduleOptions.map((opt) => (
                                        <option key={opt.key} value={opt.key}>
                                          {opt.label}
                                        </option>
                                      ))}
                                    </optgroup>
                                  )}

                                  {(filterMode === 'all' || filterMode === 'file') && (
                                    <optgroup label={`BERDASARKAN NAMA FILE MP3 (${fileOptions.length})`}>
                                      {fileOptions.length === 0 ? (
                                        <option disabled value="">
                                          Belum ada file MP3 diunggah
                                        </option>
                                      ) : (
                                        fileOptions.map((fOpt) => (
                                          <option key={fOpt.key} value={fOpt.key}>
                                            {fOpt.label}
                                          </option>
                                        ))
                                      )}
                                    </optgroup>
                                  )}
                                </select>

                                {totalAudioCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => handlePlayPreview(item)}
                                    className="p-1.5 rounded-lg bg-white hover:bg-slate-100 text-blue-600 border border-slate-300 transition-colors cursor-pointer"
                                    title={isThisPlaying ? 'Jeda Audio MP3 Mentah' : 'Preview Cepat Audio MP3 Mentah (Tanpa Bell)'}
                                  >
                                    {isThisPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                                  </button>
                                )}

                                <button
                                  onClick={() => {
                                    setAudioTargetSlot('pre_open');
                                    setAudioTargetSchedule(item);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
                                  title="Kelola atau upload rekaman MP3"
                                >
                                  <Upload className="w-3 h-3 text-blue-600" />
                                  <span>{totalAudioCount > 0 ? `Kelola (${totalAudioCount})` : 'Upload'}</span>
                                </button>
                              </div>

                              {/* Selected Announcement Info Ribbon */}
                              {selectedOptionObj && (
                                <div className="flex items-center gap-1.5 text-[10px] bg-slate-50 border border-slate-200 rounded-md px-2 py-1 text-slate-600">
                                  <span className="text-blue-700 font-bold flex items-center gap-1">
                                    {selectedOptionObj.category === 'schedule' ? (
                                      <>
                                        <Clock className="w-2.5 h-2.5" />
                                        <span className="font-mono-tabular">{selectedOptionObj.timeStr} WIB</span>
                                      </>
                                    ) : (
                                      <>
                                        <FileAudio className="w-2.5 h-2.5 text-indigo-600" />
                                        <span className="text-indigo-700">File MP3</span>
                                      </>
                                    )}
                                  </span>
                                  <span className="text-slate-300">·</span>
                                  <span className="text-slate-600 truncate max-w-[170px]" title={selectedOptionObj.sublabel}>
                                    {selectedOptionObj.sublabel}
                                  </span>
                                  {selectedOptionObj.lang === 'bilingual' && (
                                    <span className="ml-auto text-[9px] bg-emerald-50 text-emerald-700 border border-emerald-200 rounded px-1 font-bold whitespace-nowrap">
                                      ID ➔ EN
                                    </span>
                                  )}
                                  {selectedOptionObj.lang === 'id' && (
                                    <span className="ml-auto text-[9px] bg-blue-50 text-blue-700 border border-blue-200 rounded px-1 font-bold whitespace-nowrap">
                                      ID
                                    </span>
                                  )}
                                  {selectedOptionObj.lang === 'en' && (
                                    <span className="ml-auto text-[9px] bg-indigo-50 text-indigo-700 border border-indigo-200 rounded px-1 font-bold whitespace-nowrap">
                                      EN
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </td>

                          {/* Aksi */}
                          <td className="py-3.5 px-4 text-center">
                            <div className="flex items-center justify-center gap-1.5 flex-wrap">
                              <button
                                type="button"
                                onClick={() => handlePlayManualAnnouncement(item)}
                                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                                  isManualPlayingThis
                                    ? 'bg-rose-600 hover:bg-rose-700 border-rose-600 text-white'
                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                }`}
                                title={
                                  isManualPlayingThis
                                    ? 'Sedang siaran! Klik untuk hentikan audio.'
                                    : `Putar Audio Pengumuman KA ${item.feederTrainNo} (dengan Bell Pembuka & Penutup)`
                                }
                              >
                                {isManualPlayingThis ? (
                                  <>
                                    <VolumeX className="w-3.5 h-3.5" />
                                    <span>Stop</span>
                                  </>
                                ) : (
                                  <>
                                    <Bell className="w-3.5 h-3.5" />
                                    <span className="hidden xl:inline">Putar Suara</span>
                                  </>
                                )}
                              </button>

                              {onOpenSimulate && (
                                <button
                                  type="button"
                                  onClick={() => onOpenSimulate(item.id)}
                                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 transition-colors flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                  title={`Buka live tracking pergerakan perjalanan (${item.departureTime} WIB)`}
                                >
                                  <Radio className="w-3.5 h-3.5 text-emerald-600" />
                                  <span className="hidden xl:inline">Live</span>
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => setDelayTargetSchedule(item)}
                                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                                  item.isDelayed
                                    ? 'bg-amber-500 text-slate-950 border-amber-500 hover:bg-amber-400'
                                    : 'bg-white text-amber-700 border-amber-200 hover:bg-amber-50'
                                }`}
                                title={
                                  item.isDelayed
                                    ? `Kereta ini berstatus TERLAMBAT (+${item.delayMinutes ?? 0} mnt). Klik untuk edit/reset!`
                                    : 'Klik untuk mengatur status keterlambatan kereta ini'
                                }
                              >
                                <AlertTriangle className="w-3.5 h-3.5" />
                                <span>{item.isDelayed ? `Delay (+${item.delayMinutes ?? 0}m)` : 'Delay'}</span>
                              </button>

                              <button
                                onClick={() => {
                                  setEditingSchedule(item);
                                  setIsAddModalOpen(true);
                                }}
                                className="p-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 hover:text-slate-900 transition-colors cursor-pointer"
                                title="Ubah Jadwal"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </button>

                              <button
                                onClick={() => handleDelete(item.id, item.whooshTrainNo)}
                                className="p-1.5 rounded-lg bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-rose-600 transition-colors cursor-pointer"
                                title="Hapus Jadwal"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SECTION 2: AUDIO STUDIO, MIXER TOA & MONITOR DBFS                     */}
      {/* ===================================================================== */}
      {activeSection === 'audio' && (
        <div className="space-y-5">
          {/* Akun Konfigurasi Sound per Perangkat / Hardware */}
          <AdminSoundAccountsPanel
            appSettings={appSettings}
            onAccountSwitched={(account) => {
              if (volumeSaveTimerRef.current) {
                clearTimeout(volumeSaveTimerRef.current);
              }
              isLocalVolumeDirtyRef.current = false;
              setVolumeSaveStatus('idle');
              onSoundAccountChanged?.(account);
            }}
          />

          {/* Pengaturan Audio Universal (2 Menit Sebelum Gate In Dibuka / Prioritas Boarding) */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-start gap-3.5 min-w-0">
                <div className="w-11 h-11 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center flex-shrink-0">
                  <Radio className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm sm:text-base font-extrabold text-slate-900">
                      Audio Universal: 2 Menit Sebelum Gate In Dibuka
                    </span>
                    <span className="text-slate-300">·</span>
                    <span className="text-xs font-bold text-blue-700">
                      Universal Seluruh 31 KA
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 mt-1 leading-relaxed max-w-2xl">
                    Satu file MP3 universal yang otomatis dipakai bersama oleh <strong className="text-slate-900">seluruh 31 jadwal Kereta Api Feeder</strong> tepat pada 2 menit sebelum gate in dibuka.
                  </p>

                  {/* Status File Indicator */}
                  <div className="mt-3 flex items-center gap-3 flex-wrap">
                    <div className="flex items-center gap-2 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-xl text-xs">
                      <span className="font-semibold text-slate-500">🇮🇩 Indonesia:</span>
                      {appSettings?.universalPreOpenFileName ? (
                        <span className="font-mono font-bold text-emerald-700 flex items-center gap-1.5">
                          <CheckCircle className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                          {appSettings.universalPreOpenFileName}
                        </span>
                      ) : (
                        <span className="text-slate-500 italic">Suara Sistem Stasiun (Default)</span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-xl text-xs">
                      <span className="font-semibold text-slate-500">🇬🇧 English:</span>
                      {appSettings?.universalPreOpenEnFileName ? (
                        <span className="font-mono font-bold text-emerald-700 flex items-center gap-1.5">
                          <CheckCircle className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                          {appSettings.universalPreOpenEnFileName}
                        </span>
                      ) : (
                        <span className="text-slate-400 italic">Belum diatur</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2.5 flex-wrap self-start lg:self-center">
                {appSettings?.universalPreOpenUrl && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (audioElement && universalPlaying) {
                        releasePreviewAudio(audioElement);
                        setAudioElement(null);
                        setUniversalPlaying(false);
                      } else {
                        if (audioElement) {
                          releasePreviewAudio(audioElement);
                          setPlayingAudioId(null);
                        }
                        const [playableSrc, effectiveVol] = await Promise.all([
                          resolvePlayableAudioSrc(appSettings.universalPreOpenUrl!),
                          resolveSyncedVolume(),
                        ]);
                        await ensureAudioContextReady();
                        const aud = new Audio();
                        aud.preload = 'auto';
                        audioMeterDetachRef.current = connectAudioElementToMeter(
                          aud,
                          effectiveVol,
                          appSettings.universalPreOpenFileName || 'Audio Universal',
                          playableSrc,
                          extractAudioKeyFromUrl(appSettings.universalPreOpenUrl)
                        );
                        aud.onended = () => {
                          releasePreviewAudio(aud);
                          setAudioElement(null);
                          setUniversalPlaying(false);
                        };
                        aud.onerror = () => {
                          releasePreviewAudio(aud);
                          setAudioElement(null);
                          alert('Gagal memutar audio universal.');
                          setUniversalPlaying(false);
                        };
                        aud.src = playableSrc;
                        aud.playbackRate = 1;
                        aud.defaultPlaybackRate = 1;
                        aud.play().then(() => {
                          setAudioElement(aud);
                          setUniversalPlaying(true);
                        }).catch(() => {
                          releasePreviewAudio(aud);
                          setAudioElement(null);
                          setUniversalPlaying(false);
                        });
                      }
                    }}
                    className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 text-xs font-bold transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap"
                    title="Dengarkan pratinjau audio universal"
                  >
                    {universalPlaying ? <Pause className="w-4 h-4 text-blue-600" /> : <Play className="w-4 h-4 text-blue-600" />}
                    <span>{universalPlaying ? 'Jeda Suara' : 'Putar Audio Universal'}</span>
                  </button>
                )}

                {appSettings?.universalPreOpenUrl && (
                  <button
                    type="button"
                    disabled={isSendingBroadcast}
                    onClick={() => void handleBroadcastUniversal(true)}
                    className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold transition-colors flex items-center gap-2 cursor-pointer shadow-xs whitespace-nowrap"
                    title="Putar audio universal ini serentak di seluruh perangkat terbuka"
                  >
                    <Megaphone className="w-4 h-4" />
                    <span>Siarkan Semua Perangkat</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setIsUniversalModalOpen(true)}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors flex items-center gap-2 cursor-pointer shadow-xs whitespace-nowrap"
                >
                  <Upload className="w-4 h-4" />
                  <span>{appSettings?.universalPreOpenFileName ? 'Ubah Audio Universal' : 'Pasang Audio Universal'}</span>
                </button>
              </div>
            </div>
          </div>

          {/* Set Volume Siaran PIDS & Penutup Otomatis ("Kami Siap Melayani Sepenuh Hati") */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center flex-shrink-0">
                  <Volume2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
                    Set Volume Siaran &amp; Akhiran Audio
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Mengatur volume utama seluruh display PIDS sekaligus menurunkan volume otomatis saat frasa penutup &ldquo;Kami siap melayani sepenuh hati&rdquo;.
                  </p>
                </div>
              </div>

              <div className="text-xs font-mono-tabular text-slate-500 flex items-center gap-2 self-end sm:self-center flex-shrink-0">
                {volumeSaveStatus === 'saving' ? (
                  <span className="text-amber-700 font-semibold">
                    Menyimpan ke {appSettings?.soundAccountName || 'Akun Utama'}...
                  </span>
                ) : volumeSaveStatus === 'saved' ? (
                  <span className="text-emerald-700 font-semibold flex items-center gap-1">
                    <CheckCircle className="w-3.5 h-3.5" />
                    Tersimpan · {appSettings?.soundAccountName || 'Akun Utama'}
                  </span>
                ) : (
                  <span className="text-slate-500">
                    Akun: <strong className="text-slate-800 font-sans">{appSettings?.soundAccountName || 'Akun Utama (Default)'}</strong>
                  </span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Kolom 1: Master Volume Utama */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-slate-900">Volume Utama Siaran (Master)</div>
                    <div className="text-[11px] text-slate-500">Berlaku untuk siaran otomatis TV &amp; uji putar Admin</div>
                  </div>
                  <div className="text-right font-mono-tabular">
                    <span className="text-lg font-extrabold text-blue-700">{Math.round(testVolume * 100)}%</span>
                    <span className="block text-[11px] text-slate-500">
                      {(20 * Math.log10(Math.max(0.01, testVolume))).toFixed(1)} dB
                    </span>
                  </div>
                </div>

                <input
                  type="range"
                  min={10}
                  max={100}
                  step={1}
                  value={Math.round(testVolume * 100)}
                  onChange={(e) => handleMasterVolumeChange(Number(e.target.value) / 100)}
                  className="w-full accent-blue-600 cursor-pointer"
                  aria-label="Master Volume Siaran PIDS"
                />

                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  {[50, 70, 80, 90, 100].map((pct) => {
                    const isSelected = Math.round(testVolume * 100) === pct;
                    return (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => handleMasterVolumeChange(pct / 100, true)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-mono-tabular font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 border ${
                          isSelected
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                        }`}
                      >
                        {pct}%
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Kolom 2: Pengatur Volume Akhiran ("Kami siap melayani sepenuh hati") */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900">
                      Redam Otomatis Akhiran (&ldquo;Kami Siap Melayani Sepenuh Hati&rdquo;)
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      Turun halus di {tailDuckingSeconds.toFixed(1)} detik terakhir sebelum audio selesai
                    </div>
                  </div>

                  <label className="relative inline-flex items-center cursor-pointer select-none flex-shrink-0">
                    <input
                      type="checkbox"
                      checked={tailDuckingEnabled}
                      onChange={(e) => handleToggleTailDucking(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-slate-200 rounded-full peer peer-checked:after:translate-x-5 after:content-[''] after:absolute after:top-[2px] after:left-[3px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600 border border-slate-300 peer-checked:border-emerald-600" />
                    <span className="ml-2 text-xs font-mono-tabular font-bold text-slate-800 min-w-[32px]">
                      {tailDuckingEnabled ? 'ON' : 'OFF'}
                    </span>
                  </label>
                </div>

                <div className={`space-y-3 transition-opacity ${tailDuckingEnabled ? 'opacity-100' : 'opacity-45 pointer-events-none'}`}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex items-center justify-between text-[11px] mb-1">
                        <span className="text-slate-600 font-semibold">Volume Akhiran</span>
                        <span className="font-mono-tabular font-bold text-emerald-700">
                          {tailDuckingPercent}% ({(20 * Math.log10(Math.max(0.01, tailDuckingPercent / 100))).toFixed(1)} dB)
                        </span>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={100}
                        step={1}
                        value={tailDuckingPercent}
                        onChange={(e) => handleTailPercentChange(Number(e.target.value))}
                        className="w-full accent-emerald-600 cursor-pointer"
                        aria-label="Persentase Volume Akhiran"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-[11px] mb-1">
                        <span className="text-slate-600 font-semibold">Mulai Sblm Selesai</span>
                        <span className="font-mono-tabular font-bold text-blue-700">
                          {tailDuckingSeconds.toFixed(1)} dtk
                        </span>
                      </div>
                      <input
                        type="range"
                        min={1.0}
                        max={12.0}
                        step={0.5}
                        value={tailDuckingSeconds}
                        onChange={(e) => handleTailSecondsChange(Number(e.target.value))}
                        className="w-full accent-blue-600 cursor-pointer"
                        aria-label="Durasi Akhiran Sebelum Audio Selesai"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {[
                        { pct: 10, label: '10% (-20 dB)' },
                        { pct: 25, label: '25% (-12 dB)' },
                        { pct: 52, label: '52% (-5,7 dB)' },
                        { pct: 100, label: '100%' },
                      ].map((preset) => (
                        <button
                          key={preset.pct}
                          type="button"
                          onClick={() => handleTailPercentChange(preset.pct, true)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-mono-tabular font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 border ${
                            tailDuckingPercent === preset.pct
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => handleTailSecondsChange(6, true)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 cursor-pointer whitespace-nowrap shrink-0"
                        title="Kembalikan waktu mulai ke default 6 detik sebelum selesai"
                      >
                        Default 6 dtk
                      </button>
                    </div>

                    <div className="text-[11px] font-mono-tabular text-slate-600">
                      Output akhir: <strong className="text-slate-900">{Math.round(testVolume * tailDuckingPercent)}%</strong>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Kontrol Volume Chime & Uji Bel Pembuka / Penutup */}
            <div className="pt-3 border-t border-slate-100 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-slate-100 border border-slate-200 text-slate-600 flex items-center justify-center flex-shrink-0">
                    <Bell className="w-4 h-4 text-blue-600" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900">
                      Volume &amp; Uji Bel Chime Stasiun
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Pembuka (E5 → G#5 → B5 → E6) &amp; Penutup (E6 → B5 → G#5 → E5) disetel di {chimeVolumePercent}% ({(20 * Math.log10(Math.max(0.01, chimeVolumePercent / 100))).toFixed(1)} dB dari level awal).
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
                  <button
                    type="button"
                    onClick={async () => {
                      if (testingBell === 'open') {
                        stopCurrentAlertAudio();
                        setTestingBell(null);
                        return;
                      }
                      stopCurrentAlertAudio();
                      handleStopManualAnnouncement();
                      unlockAudio();
                      setTestingBell('open');
                      const effectiveVol = await resolveSyncedVolume();
                      await playStationChime(effectiveVol);
                      setTestingBell((curr) => (curr === 'open' ? null : curr));
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 border ${
                      testingBell === 'open'
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-300'
                    }`}
                  >
                    <BellRing className="w-3.5 h-3.5" />
                    <span>{testingBell === 'open' ? 'Memutar Pembuka...' : 'Tes Bel Pembuka'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      if (testingBell === 'close') {
                        stopCurrentAlertAudio();
                        setTestingBell(null);
                        return;
                      }
                      stopCurrentAlertAudio();
                      handleStopManualAnnouncement();
                      unlockAudio();
                      setTestingBell('close');
                      const effectiveVol = await resolveSyncedVolume();
                      await playStationClosingChime(effectiveVol);
                      setTestingBell((curr) => (curr === 'close' ? null : curr));
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 border ${
                      testingBell === 'close'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-300'
                    }`}
                  >
                    <Bell className="w-3.5 h-3.5" />
                    <span>{testingBell === 'close' ? 'Memutar Penutup...' : 'Tes Bel Penutup'}</span>
                  </button>
                </div>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex flex-col md:flex-row md:items-center gap-3 justify-between">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between text-[11px] mb-1">
                    <span className="text-slate-700 font-semibold">Level Volume Chime</span>
                    <span className="font-mono-tabular font-bold text-blue-700">
                      {chimeVolumePercent}% ({(20 * Math.log10(Math.max(0.01, chimeVolumePercent / 100))).toFixed(1)} dB)
                    </span>
                  </div>
                  <input
                    type="range"
                    min={5}
                    max={100}
                    step={1}
                    value={chimeVolumePercent}
                    onChange={(e) => handleChimeVolumeChange(Number(e.target.value))}
                    className="w-full accent-blue-600 cursor-pointer"
                    aria-label="Level Volume Bel Chime"
                  />
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {[
                    { pct: 10, label: '10%' },
                    { pct: 20, label: '20% (-80%)' },
                    { pct: 40, label: '40%' },
                    { pct: 80, label: '80%' },
                    { pct: 100, label: '100%' },
                  ].map((preset) => (
                    <button
                      key={preset.pct}
                      type="button"
                      onClick={() => handleChimeVolumeChange(preset.pct, true)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-mono-tabular font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 border ${
                        chimeVolumePercent === preset.pct
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Musik Latar Stasiun (BGM MP3 Looping + Auto Fade-Out / Fade-In saat Announce) */}
          <AdminBackgroundMusicPanel appSettings={appSettings} />

          {/* Eksekusi Redaman Segmen per File Audio (3 Kategori Pengumuman) */}
          <AdminSegmentDuckingPanel
            schedules={internalSchedules}
            appSettings={appSettings}
            rules={segmentDuckingRules}
            onSaveRules={handleSaveSegmentDuckingRules}
            testVolume={testVolume}
            tailDuckingEnabled={tailDuckingEnabled}
            tailDuckingPercent={tailDuckingPercent}
            tailDuckingSeconds={tailDuckingSeconds}
            externalActivePlaying={Boolean(
              manualPlayingScheduleId || playingAudioId || universalPlaying || monitorPlaying
            )}
            onPlayingStateChange={setSegmentPanelPlaying}
            onStopAllAudio={() => {
              handleStopManualAnnouncement();
              if (audioElement) {
                releasePreviewAudio(audioElement);
                setAudioElement(null);
              }
              setPlayingAudioId(null);
              setUniversalPlaying(false);
            }}
          />

          {/* Pengaturan Animasi Visual Gate Open / Close */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 shadow-xs">
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 border transition-colors ${
                gateAnimationEnabled
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-600'
                  : 'bg-slate-100 border-slate-200 text-slate-500'
              }`}>
                <Train className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-extrabold text-slate-900">
                    Animasi Kereta &amp; Gate (Open / Close)
                  </span>
                  <span className="text-slate-300">·</span>
                  <span className={`text-xs font-bold ${gateAnimationEnabled ? 'text-emerald-700' : 'text-slate-500'}`}>
                    {gateAnimationEnabled ? 'Aktif (8 Detik)' : 'Nonaktif (Default)'}
                  </span>
                </div>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  Mengontrol efek animasi transisi (kereta KAI melintas 3 detik, gelombang teks huruf, dan warna baris selama 8 detik) ke <strong className="text-slate-900">seluruh layar display PIDS stasiun</strong> secara real-time.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3 self-end sm:self-center flex-shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 w-full sm:w-auto justify-between sm:justify-end">
              <span className="text-xs font-semibold text-slate-600 sm:hidden">
                Status Animasi:
              </span>
              <label className="relative inline-flex items-center cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={gateAnimationEnabled === true}
                  onChange={(e) => onToggleGateAnimation?.(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-12 h-6 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-6 after:content-[''] after:absolute after:top-[2px] after:left-[3px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600 border border-slate-300 peer-checked:border-emerald-600"></div>
                <span className="ml-2.5 text-xs font-mono-tabular font-bold text-slate-900 min-w-[48px]">
                  {gateAnimationEnabled ? 'ON (8s)' : 'OFF'}
                </span>
              </label>
            </div>
          </div>

          {/* Monitor Desibel Volume Audio (Live dBFS Meter & Server LUFS/Peak Scanner) */}
          <AdminAudioDecibelMonitor
            schedules={internalSchedules}
            appSettings={appSettings}
            testVolume={testVolume}
            onTestVolumeChange={(vol) => handleMasterVolumeChange(vol)}
            externalActivePlaying={Boolean(
              manualPlayingScheduleId || playingAudioId || universalPlaying || segmentPanelPlaying
            )}
            onPlayingStateChange={setMonitorPlaying}
            onStopAllAudio={() => {
              handleStopManualAnnouncement();
              if (audioElement) {
                releasePreviewAudio(audioElement);
                setAudioElement(null);
              }
              setPlayingAudioId(null);
              setUniversalPlaying(false);
            }}
          />
        </div>
      )}

      {/* Modal Upload/Record MP3 */}
      {audioTargetSchedule && (
        <AudioUploadModal
          schedule={audioTargetSchedule}
          initialSlot={audioTargetSlot}
          onClose={() => setAudioTargetSchedule(null)}
          onSaved={(updated) => {
            if (updated) {
              setInternalSchedules((prev) =>
                prev.map((s) => (s.id === updated.id ? updated : s))
              );
            }
            setAudioTargetSchedule(null);
            onRefresh?.();
          }}
        />
      )}

      {/* Modal Add/Edit Schedule */}
      {isAddModalOpen && (
        <ScheduleFormModal
          initialData={editingSchedule}
          onClose={() => {
            setIsAddModalOpen(false);
            setEditingSchedule(null);
          }}
          onSaved={() => {
            setIsAddModalOpen(false);
            setEditingSchedule(null);
          }}
        />
      )}

      {/* Modal Kelola Keterlambatan Kereta (Delay) */}
      {delayTargetSchedule && (
        <DelayModal
          schedule={delayTargetSchedule}
          isOpen={Boolean(delayTargetSchedule)}
          onClose={() => setDelayTargetSchedule(null)}
          onSave={handleSaveDelay}
        />
      )}

      {/* Modal Audio Universal (2 Menit Sebelum Gate In Dibuka) */}
      {isUniversalModalOpen && (
        <UniversalAudioModal
          appSettings={appSettings}
          onClose={() => setIsUniversalModalOpen(false)}
          onSaved={() => {
            onRefresh?.();
          }}
        />
      )}
    </div>
  );
};
