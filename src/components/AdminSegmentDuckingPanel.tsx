import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle,
  Clock,
  Edit2,
  Pause,
  Play,
  Plus,
  Scissors,
  Search,
  Sliders,
  Square,
  Trash2,
  Volume2,
} from 'lucide-react';
import { FeederSchedule } from '../data/scheduleData';
import {
  AppSettings,
  ensureAppSettingsLoaded,
  hasLoadedAppSettingsFromDb,
} from '../services/scheduleService';
import {
  AudioDuckingCategory,
  AudioSegmentDuckingRule,
  connectAudioElementToMeter,
  ensureAudioContextReady,
  extractAudioKeyFromUrl,
  resolvePlayableAudioSrc,
  setSegmentDuckingRules,
  setTailDuckingConfig,
} from '../utils/audioAlert';

interface CategorizedAudioFile {
  audioKey: string;
  category: AudioDuckingCategory;
  streamUrl: string;
  fileName: string;
  displayLabel: string;
  searchIndex: string;
}

interface AdminSegmentDuckingPanelProps {
  schedules: FeederSchedule[];
  appSettings: AppSettings | null;
  rules: AudioSegmentDuckingRule[];
  onSaveRules: (nextRules: AudioSegmentDuckingRule[]) => Promise<void> | void;
  testVolume: number;
  tailDuckingEnabled: boolean;
  tailDuckingPercent: number;
  tailDuckingSeconds: number;
  externalActivePlaying: boolean;
  onStopAllAudio: () => void;
  onPlayingStateChange?: (playing: boolean) => void;
}

const CATEGORY_META: Array<{
  id: AudioDuckingCategory;
  title: string;
  subtitle: string;
}> = [
  {
    id: 'pre_open',
    title: '2 Menit Sblm Gate Buka',
    subtitle: 'Audio Universal & slot pre-open',
  },
  {
    id: 'gate_open',
    title: 'Gate In Dibuka',
    subtitle: 'Audio saat gate masuk dibuka',
  },
  {
    id: 'closing',
    title: '2 Menit Sblm Gate Tutup',
    subtitle: 'Audio closing & pemicu kustom',
  },
];

function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0 dtk';
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  if (mins > 0) {
    return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
  }
  return `${rem.toFixed(1)} dtk`;
}

function percentToDb(percent: number): string {
  const db = 20 * Math.log10(Math.max(0.01, percent / 100));
  return `${db.toFixed(1)} dB`;
}

function getRuleTargetKeys(rule: AudioSegmentDuckingRule): string[] {
  if (Array.isArray(rule.audioKeys) && rule.audioKeys.length > 0) {
    return rule.audioKeys.filter((k) => typeof k === 'string' && k.trim() !== '');
  }
  if (rule.audioKey && rule.audioKey.trim() !== '') {
    return [rule.audioKey.trim()];
  }
  return [];
}

export const AdminSegmentDuckingPanel: React.FC<AdminSegmentDuckingPanelProps> = ({
  schedules,
  appSettings,
  rules,
  onSaveRules,
  testVolume,
  tailDuckingEnabled,
  tailDuckingPercent,
  tailDuckingSeconds,
  externalActivePlaying,
  onStopAllAudio,
  onPlayingStateChange,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<AudioDuckingCategory>('gate_open');
  const [targetScope, setTargetScope] = useState<'files' | 'category'>('files');
  const [selectedTargetKeys, setSelectedTargetKeys] = useState<string[]>([]);
  const [pickerSearch, setPickerSearch] = useState('');
  const [fileSearch, setFileSearch] = useState('');
  const [selectedAudioKey, setSelectedAudioKey] = useState<string>('');
  const [listViewTab, setListViewTab] = useState<'current' | 'all'>('current');

  // Form states for adding / editing a segment rule
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [startSecInput, setStartSecInput] = useState<string>('50.5');
  const [endSecInput, setEndSecInput] = useState<string>('52.0');
  const [volumePercentInput, setVolumePercentInput] = useState<number>(35);
  const [noteInput, setNoteInput] = useState<string>('');
  const [formError, setFormError] = useState<string>('');
  const [saveFeedback, setSaveFeedback] = useState<'idle' | 'saving' | 'saved'>('idle');
  const prevAuditionKeyRef = useRef<string>('');

  // Audition player state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [playerError, setPlayerError] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const detachMeterRef = useRef<(() => void) | null>(null);
  const loadedKeyRef = useRef<string | null>(null);

  // Build deduplicated list of all audio files across the 3 announcement categories
  const allAudioFiles = useMemo<CategorizedAudioFile[]>(() => {
    const seen = new Set<string>();
    const items: CategorizedAudioFile[] = [];

    const pushItem = (
      category: AudioDuckingCategory,
      url: string | undefined,
      fileName: string | undefined,
      displayLabel: string,
      extraSearch = ''
    ) => {
      const key = extractAudioKeyFromUrl(url);
      if (!key || !url || seen.has(key)) return;
      seen.add(key);
      const safeName = fileName || key;
      items.push({
        audioKey: key,
        category,
        streamUrl: url,
        fileName: safeName,
        displayLabel,
        searchIndex: `${displayLabel} ${safeName} ${key} ${extraSearch}`.toLowerCase(),
      });
    };

    // Category 1: 2 Menit Sebelum Gate Buka (Universal + per-schedule pre_open)
    if (appSettings?.universalPreOpenUrl) {
      pushItem(
        'pre_open',
        appSettings.universalPreOpenUrl,
        appSettings.universalPreOpenFileName || 'universal_pre_open.mp3',
        `Universal (ID) — ${appSettings.universalPreOpenFileName || 'Audio Universal'}`,
        'universal 2 menit sebelum gate buka prioritas boarding'
      );
    }
    if (appSettings?.universalPreOpenEnUrl) {
      pushItem(
        'pre_open',
        appSettings.universalPreOpenEnUrl,
        appSettings.universalPreOpenEnFileName || 'universal_pre_open_en.mp3',
        `Universal (EN) — ${appSettings.universalPreOpenEnFileName || 'Audio Universal EN'}`,
        'universal english pre open'
      );
    }

    for (const s of schedules) {
      const trainMeta = `${s.whooshTrainNo} ${s.feederTrainNo} ${s.whooshDepartureTime} ${s.departureTime}`;

      if (s.audioPreOpenUrl) {
        pushItem(
          'pre_open',
          s.audioPreOpenUrl,
          s.audioPreOpenFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (BD ${s.departureTime}) — ${s.audioPreOpenFileName || 'Pre-Open ID'}`,
          trainMeta
        );
      }
      if (s.audioPreOpenEnUrl) {
        pushItem(
          'pre_open',
          s.audioPreOpenEnUrl,
          s.audioPreOpenEnFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (EN) — ${s.audioPreOpenEnFileName || 'Pre-Open EN'}`,
          trainMeta
        );
      }

      // Category 2: Gate In Dibuka
      if (s.audioGateOpenUrl) {
        pushItem(
          'gate_open',
          s.audioGateOpenUrl,
          s.audioGateOpenFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (BD ${s.departureTime}) — ${s.audioGateOpenFileName || 'Gate Open ID'}`,
          trainMeta
        );
      }
      if (s.audioGateOpenEnUrl) {
        pushItem(
          'gate_open',
          s.audioGateOpenEnUrl,
          s.audioGateOpenEnFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (EN) — ${s.audioGateOpenEnFileName || 'Gate Open EN'}`,
          trainMeta
        );
      }

      // Category 3: 2 Menit Sebelum Gate Ditutup (Closing + Custom Alerts)
      const closingUrl = s.audioClosingUrl || s.audioUrl;
      if (closingUrl) {
        pushItem(
          'closing',
          closingUrl,
          s.audioClosingFileName || s.audioFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (BD ${s.departureTime}) — ${s.audioClosingFileName || s.audioFileName || 'Closing ID'}`,
          trainMeta
        );
      }
      const closingEnUrl = s.audioClosingEnUrl || s.audioEnUrl;
      if (closingEnUrl) {
        pushItem(
          'closing',
          closingEnUrl,
          s.audioClosingEnFileName || s.audioEnFileName,
          `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (EN) — ${s.audioClosingEnFileName || s.audioEnFileName || 'Closing EN'}`,
          trainMeta
        );
      }
      if (s.customAudioAlerts) {
        for (const ca of s.customAudioAlerts) {
          if (ca.audioUrl) {
            pushItem(
              'closing',
              ca.audioUrl,
              ca.audioFileName,
              `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (BD ${s.departureTime}) — ${ca.audioFileName || ca.label}`,
              `${trainMeta} ${ca.label}`
            );
          }
          if (ca.audioEnUrl) {
            pushItem(
              'closing',
              ca.audioEnUrl,
              ca.audioEnFileName,
              `${s.whooshTrainNo} • Whoosh ${s.whooshDepartureTime} (EN) — ${ca.audioEnFileName || ca.label}`,
              `${trainMeta} ${ca.label}`
            );
          }
        }
      }
    }

    return items;
  }, [schedules, appSettings]);

  const filesByCategory = useMemo(() => {
    const map: Record<AudioDuckingCategory, CategorizedAudioFile[]> = {
      pre_open: [],
      gate_open: [],
      closing: [],
    };
    for (const f of allAudioFiles) {
      map[f.category].push(f);
    }
    return map;
  }, [allAudioFiles]);

  const filteredCategoryFiles = useMemo(() => {
    const base = filesByCategory[selectedCategory] || [];
    const q = fileSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((f) => f.searchIndex.includes(q));
  }, [filesByCategory, selectedCategory, fileSearch]);

  const ruleCountByAudioKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rules) {
      for (const k of getRuleTargetKeys(r)) {
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
    return counts;
  }, [rules]);

  const ruleCountByCategory = useMemo(() => {
    const counts: Record<AudioDuckingCategory, number> = {
      pre_open: 0,
      gate_open: 0,
      closing: 0,
    };
    for (const r of rules) {
      const cat =
        r.category === 'pre_open' || r.category === 'gate_open' || r.category === 'closing'
          ? r.category
          : 'closing';
      counts[cat]++;
    }
    return counts;
  }, [rules]);

  const currentCategoryFiles = useMemo(
    () => filesByCategory[selectedCategory] || [],
    [filesByCategory, selectedCategory]
  );

  const pickerFilteredFiles = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return currentCategoryFiles;
    return currentCategoryFiles.filter((f) => f.searchIndex.includes(q));
  }, [currentCategoryFiles, pickerSearch]);

  // Keep selectedAudioKey valid when switching category or search filter
  useEffect(() => {
    if (filteredCategoryFiles.length === 0) {
      setSelectedAudioKey('');
      return;
    }
    if (!filteredCategoryFiles.some((f) => f.audioKey === selectedAudioKey)) {
      setSelectedAudioKey(filteredCategoryFiles[0].audioKey);
    }
  }, [filteredCategoryFiles, selectedAudioKey]);

  // Keep selectedTargetKeys valid for current category & auto-follow audition file when single-selecting
  useEffect(() => {
    const validKeySet = new Set(currentCategoryFiles.map((f) => f.audioKey));
    const prevAudition = prevAuditionKeyRef.current;
    prevAuditionKeyRef.current = selectedAudioKey;

    setSelectedTargetKeys((prev) => {
      const kept = prev.filter((k) => validKeySet.has(k));
      if (!selectedAudioKey || !validKeySet.has(selectedAudioKey)) {
        return kept;
      }
      if (kept.length === 0) {
        return [selectedAudioKey];
      }
      if (kept.length === 1 && kept[0] === prevAudition && !editingRuleId) {
        return [selectedAudioKey];
      }
      return kept;
    });
  }, [currentCategoryFiles, selectedAudioKey, editingRuleId]);

  const selectedFile = useMemo(
    () => allAudioFiles.find((f) => f.audioKey === selectedAudioKey) || null,
    [allAudioFiles, selectedAudioKey]
  );

  const selectedCategoryMeta = useMemo(
    () => CATEGORY_META.find((c) => c.id === selectedCategory) || CATEGORY_META[1],
    [selectedCategory]
  );

  // Rules for the selected category (category-wide, multi-file, and single-file)
  const selectedCategoryRules = useMemo(
    () =>
      rules
        .filter((r) => r.category === selectedCategory)
        .sort((a, b) => {
          const aIsAll = getRuleTargetKeys(a).length === 0;
          const bIsAll = getRuleTargetKeys(b).length === 0;
          if (aIsAll !== bIsAll) return aIsAll ? -1 : 1;
          return a.startSec - b.startSec;
        }),
    [rules, selectedCategory]
  );

  // Rules that actively apply when auditing the currently selected sample file
  const activeTimelineRules = useMemo(
    () =>
      rules
        .filter((r) => {
          if (r.category !== selectedCategory) return false;
          const keys = getRuleTargetKeys(r);
          return keys.length === 0 || (Boolean(selectedAudioKey) && keys.includes(selectedAudioKey));
        })
        .sort((a, b) => a.startSec - b.startSec),
    [rules, selectedCategory, selectedAudioKey]
  );

  const allRulesSorted = useMemo(
    () =>
      [...rules].sort((a, b) => {
        if (a.category !== b.category) return a.category.localeCompare(b.category);
        const aKeys = getRuleTargetKeys(a);
        const bKeys = getRuleTargetKeys(b);
        if ((aKeys.length === 0) !== (bKeys.length === 0)) return aKeys.length === 0 ? -1 : 1;
        if (a.startSec !== b.startSec) return a.startSec - b.startSec;
        return (aKeys[0] || '').localeCompare(bKeys[0] || '');
      }),
    [rules]
  );

  const stopPlayer = () => {
    if (detachMeterRef.current) {
      detachMeterRef.current();
      detachMeterRef.current = null;
    }
    if (audioRef.current) {
      try {
        audioRef.current.onended = null;
        audioRef.current.onerror = null;
        audioRef.current.ontimeupdate = null;
        audioRef.current.onloadedmetadata = null;
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
      } catch {
        // ignore
      }
      audioRef.current = null;
    }
    loadedKeyRef.current = null;
    setIsPlaying(false);
    onPlayingStateChange?.(false);
  };

  // Stop audition player if external audio starts
  useEffect(() => {
    if (externalActivePlaying && isPlaying) {
      stopPlayer();
    }
  }, [externalActivePlaying]);

  // Reset player & edit state when changing selected audio file
  useEffect(() => {
    if (loadedKeyRef.current && loadedKeyRef.current !== selectedAudioKey) {
      stopPlayer();
      setCurrentTimeSec(0);
      setDurationSec(0);
      setPlayerError('');
    }
    if (editingRuleId) {
      const editingRule = rules.find((r) => r.id === editingRuleId);
      if (editingRule && editingRule.category !== selectedCategory) {
        setEditingRuleId(null);
      }
    }
  }, [selectedAudioKey, selectedCategory]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopPlayer();
    };
  }, []);

  const startPlaybackAt = async (file: CategorizedAudioFile, seekSec?: number) => {
    setPlayerError('');
    onStopAllAudio();

    // If same audio is already loaded & ready, just seek and play
    if (audioRef.current && loadedKeyRef.current === file.audioKey) {
      if (typeof seekSec === 'number' && Number.isFinite(seekSec)) {
        const clamped = Math.max(0, Math.min(audioRef.current.duration || seekSec, seekSec));
        audioRef.current.currentTime = clamped;
        setCurrentTimeSec(clamped);
      }
      try {
        await ensureAudioContextReady();
        await audioRef.current.play();
        setIsPlaying(true);
        onPlayingStateChange?.(true);
      } catch {
        setPlayerError('Gagal melanjutkan pemutaran audio.');
      }
      return;
    }

    stopPlayer();

    let effectiveVol = testVolume;
    if (!hasLoadedAppSettingsFromDb()) {
      const synced = await ensureAppSettingsLoaded();
      if (typeof synced.masterVolume === 'number' && Number.isFinite(synced.masterVolume)) {
        effectiveVol = Math.max(0.1, Math.min(1, synced.masterVolume));
      }
      setTailDuckingConfig({
        enabled: synced.tailDuckingEnabled !== false,
        tailPercent: typeof synced.tailDuckingPercent === 'number' ? synced.tailDuckingPercent : 10,
        tailSeconds: typeof synced.tailDuckingSeconds === 'number' ? synced.tailDuckingSeconds : 6,
      });
      setSegmentDuckingRules(Array.isArray(synced.segmentDuckingRules) ? synced.segmentDuckingRules : []);
    }

    const playableSrc = await resolvePlayableAudioSrc(file.streamUrl);
    await ensureAudioContextReady();

    const aud = new Audio();
    aud.preload = 'auto';
    const detach = connectAudioElementToMeter(
      aud,
      effectiveVol,
      file.fileName,
      playableSrc,
      file.audioKey
    );

    detachMeterRef.current = detach;
    audioRef.current = aud;
    loadedKeyRef.current = file.audioKey;

    aud.onloadedmetadata = () => {
      if (Number.isFinite(aud.duration)) {
        setDurationSec(aud.duration);
        if (typeof seekSec === 'number' && Number.isFinite(seekSec)) {
          const clamped = Math.max(0, Math.min(aud.duration, seekSec));
          aud.currentTime = clamped;
          setCurrentTimeSec(clamped);
        }
      }
    };
    aud.ontimeupdate = () => {
      setCurrentTimeSec(aud.currentTime);
      if (Number.isFinite(aud.duration) && aud.duration > 0) {
        setDurationSec(aud.duration);
      }
    };
    aud.onended = () => {
      setIsPlaying(false);
      onPlayingStateChange?.(false);
    };
    aud.onerror = () => {
      stopPlayer();
      setPlayerError('Gagal memutar file audio ini.');
    };

    aud.src = playableSrc;
    aud.playbackRate = 1;
    aud.defaultPlaybackRate = 1;

    try {
      await aud.play();
      if (typeof seekSec === 'number' && Number.isFinite(seekSec) && aud.readyState >= 1) {
        const clamped = Math.max(0, Math.min(aud.duration || seekSec, seekSec));
        aud.currentTime = clamped;
        setCurrentTimeSec(clamped);
      }
      setIsPlaying(true);
      onPlayingStateChange?.(true);
    } catch {
      stopPlayer();
      setPlayerError('Browser memblokir pemutaran otomatis. Klik Putar kembali.');
    }
  };

  const handleTogglePlayPause = async () => {
    if (!selectedFile) return;
    if (isPlaying && audioRef.current) {
      audioRef.current.pause();
      setIsPlaying(false);
      onPlayingStateChange?.(false);
      return;
    }
    await startPlaybackAt(selectedFile);
  };

  const handleSeekBar = (nextTime: number) => {
    setCurrentTimeSec(nextTime);
    if (audioRef.current && Number.isFinite(audioRef.current.duration)) {
      audioRef.current.currentTime = Math.max(0, Math.min(audioRef.current.duration, nextTime));
    }
  };

  const commitRules = async (nextRules: AudioSegmentDuckingRule[]) => {
    setSaveFeedback('saving');
    setSegmentDuckingRules(nextRules);
    try {
      await onSaveRules(nextRules);
      setSaveFeedback('saved');
      setTimeout(() => {
        setSaveFeedback((curr) => (curr === 'saved' ? 'idle' : curr));
      }, 2200);
    } catch {
      setSaveFeedback('idle');
      setFormError('Gagal menyimpan aturan redaman ke MongoDB. Coba lagi.');
    }
  };

  const toggleTargetKey = (audioKey: string) => {
    setSelectedTargetKeys((prev) =>
      prev.includes(audioKey) ? prev.filter((k) => k !== audioKey) : [...prev, audioKey]
    );
  };

  const handleSubmitRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');

    const validCategoryKeySet = new Set(currentCategoryFiles.map((f) => f.audioKey));
    const chosenKeys = selectedTargetKeys.filter((k) => validCategoryKeySet.has(k));

    if (targetScope === 'files' && chosenKeys.length === 0) {
      setFormError('Centang minimal 1 file audio, atau pilih target Semua File Kategori.');
      return;
    }

    const parsedStart = Number(startSecInput.replace(',', '.'));
    const parsedEnd = Number(endSecInput.replace(',', '.'));
    if (!Number.isFinite(parsedStart) || parsedStart < 0) {
      setFormError('Detik mulai harus berupa angka >= 0.');
      return;
    }
    if (!Number.isFinite(parsedEnd) || parsedEnd <= parsedStart) {
      setFormError('Detik selesai harus lebih besar daripada detik mulai.');
      return;
    }
    if (
      targetScope === 'files' &&
      chosenKeys.length === 1 &&
      chosenKeys[0] === selectedAudioKey &&
      durationSec > 0 &&
      parsedStart >= durationSec
    ) {
      setFormError(`Detik mulai (${parsedStart}s) melebihi durasi file (${durationSec.toFixed(1)}s).`);
      return;
    }

    const cleanStart = Number(parsedStart.toFixed(2));
    const cleanEnd = Number(parsedEnd.toFixed(2));
    const cleanPct = Math.max(5, Math.min(100, Math.round(volumePercentInput)));
    const cleanLabel = noteInput.trim() || undefined;

    let scopeFields: Pick<AudioSegmentDuckingRule, 'audioKey' | 'audioKeys' | 'fileName'> = {};
    if (targetScope === 'files') {
      if (chosenKeys.length === 1) {
        const singleFile = allAudioFiles.find((f) => f.audioKey === chosenKeys[0]);
        scopeFields = {
          audioKey: chosenKeys[0],
          ...(singleFile?.fileName ? { fileName: singleFile.fileName } : {}),
        };
      } else {
        scopeFields = {
          audioKeys: chosenKeys,
        };
      }
    }

    if (editingRuleId) {
      const nextRules = rules.map((r) =>
        r.id === editingRuleId
          ? {
              id: r.id,
              category: selectedCategory,
              ...scopeFields,
              label: cleanLabel,
              startSec: cleanStart,
              endSec: cleanEnd,
              volumePercent: cleanPct,
              enabled: r.enabled,
            }
          : r
      );
      setEditingRuleId(null);
      setNoteInput('');
      await commitRules(nextRules);
    } else {
      const newRule: AudioSegmentDuckingRule = {
        id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        category: selectedCategory,
        ...scopeFields,
        label: cleanLabel,
        startSec: cleanStart,
        endSec: cleanEnd,
        volumePercent: cleanPct,
        enabled: true,
      };
      setNoteInput('');
      await commitRules([...rules, newRule]);
    }
  };

  const handleToggleRuleEnabled = async (ruleId: string) => {
    const nextRules = rules.map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : r
    );
    await commitRules(nextRules);
  };

  const handlePromoteRuleToCategory = async (ruleId: string) => {
    const nextRules = rules.map((r) => {
      if (r.id !== ruleId) return r;
      const { audioKey: _ak, audioKeys: _aks, fileName: _fn, ...rest } = r;
      return rest;
    });
    await commitRules(nextRules);
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (editingRuleId === ruleId) {
      setEditingRuleId(null);
    }
    const nextRules = rules.filter((r) => r.id !== ruleId);
    await commitRules(nextRules);
  };

  const handleStartEditRule = (rule: AudioSegmentDuckingRule) => {
    setSelectedCategory(rule.category);
    setFileSearch('');
    setPickerSearch('');
    const keys = getRuleTargetKeys(rule);
    if (keys.length > 0) {
      setTargetScope('files');
      setSelectedTargetKeys(keys);
      const firstMatched = allAudioFiles.find((f) => f.audioKey === keys[0]);
      if (firstMatched) {
        setSelectedAudioKey(firstMatched.audioKey);
      }
    } else {
      setTargetScope('category');
    }
    setEditingRuleId(rule.id);
    setStartSecInput(String(rule.startSec));
    setEndSecInput(String(rule.endSec));
    setVolumePercentInput(rule.volumePercent);
    setNoteInput(rule.label || '');
    setFormError('');
  };

  const handleAuditionRule = async (rule: AudioSegmentDuckingRule) => {
    const keys = getRuleTargetKeys(rule);
    let targetFile: CategorizedAudioFile | undefined;
    if (keys.length > 0) {
      if (selectedAudioKey && keys.includes(selectedAudioKey)) {
        targetFile = allAudioFiles.find((f) => f.audioKey === selectedAudioKey);
      }
      if (!targetFile) {
        targetFile = allAudioFiles.find((f) => f.audioKey === keys[0]);
      }
    } else if (selectedFile && selectedFile.category === rule.category) {
      targetFile = selectedFile;
    } else {
      targetFile = (filesByCategory[rule.category] || [])[0];
    }
    if (!targetFile) return;

    if (selectedCategory !== targetFile.category) {
      setSelectedCategory(targetFile.category);
      setFileSearch('');
    }
    if (selectedAudioKey !== targetFile.audioKey) {
      setSelectedAudioKey(targetFile.audioKey);
    }
    const jumpTo = Math.max(0, rule.startSec - 2.0);
    await startPlaybackAt(targetFile, jumpTo);
  };

  // Highlight whether playhead is currently inside any segment ducking or universal tail window
  const activePlayheadRule = useMemo(() => {
    if (!selectedFile || !isPlaying) return null;
    const hits = activeTimelineRules.filter(
      (r) => r.enabled && currentTimeSec >= r.startSec - 0.06 && currentTimeSec <= r.endSec
    );
    if (hits.length > 0) {
      const strongest = hits.reduce((min, curr) =>
        curr.volumePercent < min.volumePercent ? curr : min
      );
      return {
        label: strongest.label || `${strongest.startSec}s–${strongest.endSec}s`,
        percent: strongest.volumePercent,
        kind: 'segment' as const,
      };
    }
    if (
      tailDuckingEnabled &&
      durationSec >= Math.max(8, tailDuckingSeconds + 3) &&
      currentTimeSec >= durationSec - tailDuckingSeconds
    ) {
      return {
        label: `Universal ${tailDuckingSeconds.toFixed(1)}s akhir`,
        percent: tailDuckingPercent,
        kind: 'tail' as const,
      };
    }
    return null;
  }, [
    selectedFile,
    isPlaying,
    activeTimelineRules,
    currentTimeSec,
    tailDuckingEnabled,
    tailDuckingSeconds,
    tailDuckingPercent,
    durationSec,
  ]);

  const effectiveTimelineDur =
    durationSec > 0
      ? durationSec
      : Math.max(70, ...activeTimelineRules.map((r) => r.endSec + 5));

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center flex-shrink-0">
            <Scissors className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
                Eksekusi Redaman Segmen per Kategori Audio
              </h3>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="text-xs font-mono-tabular font-semibold text-slate-600">
                {rules.length} aturan tersimpan
              </span>
            </div>
            <p className="text-xs text-slate-600 mt-0.5">
              Pilih kategori announce (misal <strong className="text-slate-900">Gate In Dibuka</strong>) lalu tambah redaman detik tertentu — otomatis berlaku untuk <strong className="text-slate-900">semua file</strong> di kategori tersebut (atau pilih 1 file khusus bila perlu). Redaman{' '}
              <strong className="text-slate-900">{tailDuckingSeconds.toFixed(1)} detik terakhir</strong> tetap universal untuk semua file.
            </p>
          </div>
        </div>

        <div className="text-xs font-mono-tabular text-slate-500 flex items-center gap-2 self-end sm:self-center flex-shrink-0">
          {saveFeedback === 'saving' ? (
            <span className="text-amber-700 font-semibold">
              Menyimpan ke {appSettings?.soundAccountName || 'Akun Utama'}...
            </span>
          ) : saveFeedback === 'saved' ? (
            <span className="text-emerald-700 font-semibold flex items-center gap-1">
              <CheckCircle className="w-3.5 h-3.5" />
              Tersimpan · {appSettings?.soundAccountName || 'Akun Utama'}
            </span>
          ) : (
            <span>
              Akun: <strong className="text-slate-800 font-sans">{appSettings?.soundAccountName || 'Akun Utama (Default)'}</strong>
            </span>
          )}
        </div>
      </div>

      {/* Step 1: Pilih 1 dari 3 Kategori File Announce */}
      <div className="space-y-2">
        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
          1. Pilih Kategori File Announce
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {CATEGORY_META.map((cat) => {
            const isSelected = selectedCategory === cat.id;
            const fileCount = filesByCategory[cat.id]?.length || 0;
            const ruleCount = ruleCountByCategory[cat.id] || 0;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  setSelectedCategory(cat.id);
                  setFileSearch('');
                }}
                className={`text-left rounded-xl p-3 border transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-blue-50/70 border-blue-500 ring-2 ring-blue-100'
                    : 'bg-slate-50/60 hover:bg-slate-50 border-slate-200'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-xs font-extrabold ${isSelected ? 'text-blue-900' : 'text-slate-900'}`}>
                    {cat.title}
                  </span>
                  <span className="text-[11px] font-mono-tabular font-bold text-slate-600">
                    {fileCount} file
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 mt-1">
                  <span className="text-[11px] text-slate-500 truncate">{cat.subtitle}</span>
                  {ruleCount > 0 && (
                    <span className="text-[10px] font-mono-tabular font-bold text-amber-800 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded">
                      {ruleCount} redaman
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Step 2: Pilih File MP3 & Audition Player */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 sm:p-4 space-y-3.5">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5 items-end">
          <div className="lg:col-span-4">
            <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
              Cari Jadwal / Jam / File
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={fileSearch}
                onChange={(e) => setFileSearch(e.target.value)}
                placeholder="Contoh: G1034 atau 13:53..."
                className="w-full bg-white border border-slate-200 rounded-lg pl-8 pr-3 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>

          <div className="lg:col-span-8">
            <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
              2. Pilih Sampel Audio MP3 untuk Uji Dengar ({filteredCategoryFiles.length} file di kategori {selectedCategoryMeta.title})
            </label>
            <select
              value={selectedAudioKey}
              onChange={(e) => setSelectedAudioKey(e.target.value)}
              className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-900 font-semibold focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            >
              {filteredCategoryFiles.length === 0 ? (
                <option value="">Tidak ada file audio di kategori ini</option>
              ) : (
                filteredCategoryFiles.map((f) => {
                  const cnt = ruleCountByAudioKey.get(f.audioKey) || 0;
                  return (
                    <option key={f.audioKey} value={f.audioKey}>
                      {f.displayLabel}
                      {cnt > 0 ? ` [${cnt} khusus file]` : ''}
                    </option>
                  );
                })
              )}
            </select>
          </div>
        </div>

        {/* Interactive Player + Visual Timeline */}
        {selectedFile && (
          <div className="bg-white border border-slate-200 rounded-xl p-3 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleTogglePlayPause}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                    isPlaying
                      ? 'bg-amber-600 hover:bg-amber-700 text-white'
                      : 'bg-blue-600 hover:bg-blue-700 text-white'
                  }`}
                >
                  {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-white" />}
                  <span>{isPlaying ? 'Jeda' : 'Putar & Uji Redaman'}</span>
                </button>

                {isPlaying && (
                  <button
                    type="button"
                    onClick={() => {
                      stopPlayer();
                      setCurrentTimeSec(0);
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Square className="w-3 h-3 fill-rose-600" />
                    <span>Stop</span>
                  </button>
                )}

                <span className="text-xs font-mono-tabular font-bold text-slate-800 px-2 py-1 bg-slate-100 rounded-md border border-slate-200">
                  {formatSeconds(currentTimeSec)} / {durationSec > 0 ? formatSeconds(durationSec) : '--.- dtk'}
                </span>

                {activePlayheadRule && (
                  <span
                    className={`text-[11px] font-mono-tabular font-bold px-2 py-1 rounded-md border ${
                      activePlayheadRule.kind === 'segment'
                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                        : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    }`}
                  >
                    Redaman Aktif: {activePlayheadRule.percent}% ({activePlayheadRule.label})
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => setStartSecInput(currentTimeSec.toFixed(1))}
                  className="px-2.5 py-1 rounded-lg bg-slate-50 hover:bg-blue-50 border border-slate-200 hover:border-blue-300 text-slate-700 hover:text-blue-700 text-[11px] font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                  title="Isi kolom Mulai Detik dengan posisi waktu putar saat ini"
                >
                  Tandai Mulai ({currentTimeSec.toFixed(1)}s)
                </button>
                <button
                  type="button"
                  onClick={() => setEndSecInput(currentTimeSec.toFixed(1))}
                  className="px-2.5 py-1 rounded-lg bg-slate-50 hover:bg-blue-50 border border-slate-200 hover:border-blue-300 text-slate-700 hover:text-blue-700 text-[11px] font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                  title="Isi kolom Sampai Detik dengan posisi waktu putar saat ini"
                >
                  Tandai Selesai ({currentTimeSec.toFixed(1)}s)
                </button>
              </div>
            </div>

            {/* Visual Timeline Bar with Segment & Universal Tail Overlays */}
            <div className="space-y-1">
              <div className="relative h-5 bg-slate-100 rounded-lg border border-slate-200 overflow-hidden">
                {/* Universal tail ducking zone (right side) */}
                {tailDuckingEnabled && effectiveTimelineDur >= Math.max(8, tailDuckingSeconds + 3) && (
                  <div
                    className="absolute top-0 bottom-0 right-0 bg-emerald-200/75 border-l border-emerald-500"
                    style={{
                      width: `${Math.min(100, (tailDuckingSeconds / effectiveTimelineDur) * 100)}%`,
                    }}
                    title={`Universal: ${tailDuckingSeconds.toFixed(1)} detik terakhir (${tailDuckingPercent}%)`}
                  />
                )}

                {/* Category-wide & selected-file segment ducking zones */}
                {activeTimelineRules.map((r) => {
                  const leftPct = Math.max(0, Math.min(100, (r.startSec / effectiveTimelineDur) * 100));
                  const widthPct = Math.max(
                    1.2,
                    Math.min(100 - leftPct, ((r.endSec - r.startSec) / effectiveTimelineDur) * 100)
                  );
                  const targetKeys = getRuleTargetKeys(r);
                  const isCategoryWide = targetKeys.length === 0;
                  return (
                    <div
                      key={r.id}
                      className={`absolute top-0 bottom-0 border-x ${
                        !r.enabled
                          ? 'bg-slate-300/60 border-slate-400'
                          : isCategoryWide
                          ? 'bg-amber-400/75 border-amber-600'
                          : 'bg-blue-400/75 border-blue-600'
                      }`}
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      title={`${isCategoryWide ? 'Semua File Kategori' : `${targetKeys.length} File Dipilih`}${r.label ? ` · ${r.label}` : ''}: ${r.startSec}s–${r.endSec}s (${r.volumePercent}%)`}
                    />
                  );
                })}

                {/* Current Playhead */}
                {durationSec > 0 && (
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-blue-700 pointer-events-none"
                    style={{ left: `${Math.min(100, (currentTimeSec / durationSec) * 100)}%` }}
                  />
                )}

                {/* Invisible interactive seek range on top */}
                <input
                  type="range"
                  min={0}
                  max={durationSec > 0 ? durationSec : 100}
                  step={0.1}
                  value={durationSec > 0 ? currentTimeSec : 0}
                  disabled={durationSec <= 0}
                  onChange={(e) => handleSeekBar(Number(e.target.value))}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-default"
                  aria-label="Geser posisi waktu audio"
                />
              </div>

              <div className="flex items-center justify-between text-[10px] text-slate-500">
                <div className="flex items-center gap-3 flex-wrap">
                  {activeTimelineRules.some((r) => r.enabled && getRuleTargetKeys(r).length > 0) && (
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded-xs bg-blue-400 border border-blue-600 inline-block" />
                      File Dipilih ({activeTimelineRules.filter((r) => r.enabled && getRuleTargetKeys(r).length > 0).length})
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-amber-400 border border-amber-600 inline-block" />
                    Semua Kategori ({activeTimelineRules.filter((r) => r.enabled && getRuleTargetKeys(r).length === 0).length})
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-emerald-200 border border-emerald-500 inline-block" />
                    Universal {tailDuckingSeconds.toFixed(1)} dtk Akhir ({tailDuckingPercent}%)
                  </span>
                </div>
                <span className="font-mono-tabular">Klik bar untuk lompat detik</span>
              </div>
            </div>

            {playerError && (
              <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-1.5">
                {playerError}
              </div>
            )}
          </div>
        )}

        {/* Step 3: Form Tambah / Edit Eksekusi Redaman */}
        <form onSubmit={handleSubmitRule} className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-900">
              <Sliders className="w-3.5 h-3.5 text-blue-600" />
              <span>
                {editingRuleId ? 'Edit Eksekusi Redaman Segmen' : '3. Tambah Eksekusi Redaman Baru'}
              </span>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200">
                <button
                  type="button"
                  onClick={() => setTargetScope('files')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                    targetScope === 'files'
                      ? 'bg-blue-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Pilih 1 / Beberapa File ({selectedTargetKeys.length})
                </button>
                <button
                  type="button"
                  onClick={() => setTargetScope('category')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                    targetScope === 'category'
                      ? 'bg-amber-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Semua File {selectedCategoryMeta.title} ({currentCategoryFiles.length})
                </button>
              </div>

              {editingRuleId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingRuleId(null);
                    setTargetScope('files');
                    setSelectedTargetKeys(selectedAudioKey ? [selectedAudioKey] : []);
                    setNoteInput('');
                    setFormError('');
                  }}
                  className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  Batal Edit
                </button>
              )}
            </div>
          </div>

          {/* Multi-file Checkbox Picker when targetScope === 'files' */}
          {targetScope === 'files' ? (
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2.5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="relative flex-1 max-w-xs">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                  <input
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder="Filter file (misal G1034, 13:53)..."
                    className="w-full bg-white border border-slate-200 rounded-lg pl-8 pr-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                  <span className="font-mono-tabular font-bold text-blue-700 mr-1">
                    {selectedTargetKeys.length} / {currentCategoryFiles.length} dipilih
                  </span>
                  {selectedAudioKey && (
                    <button
                      type="button"
                      onClick={() => setSelectedTargetKeys([selectedAudioKey])}
                      className="px-2 py-1 rounded-md bg-white hover:bg-blue-50 border border-slate-200 hover:border-blue-300 text-slate-700 hover:text-blue-700 font-semibold cursor-pointer"
                    >
                      Hanya Sampel Aktif
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSelectedTargetKeys(pickerFilteredFiles.map((f) => f.audioKey))}
                    className="px-2 py-1 rounded-md bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 font-semibold cursor-pointer"
                  >
                    Centang Semua{pickerSearch.trim() ? ' Hasil' : ''}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedTargetKeys([])}
                    className="px-2 py-1 rounded-md bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-slate-600 hover:text-rose-700 font-semibold cursor-pointer"
                  >
                    Kosongkan
                  </button>
                </div>
              </div>

              {pickerFilteredFiles.length === 0 ? (
                <div className="text-xs text-slate-500 py-3 text-center">
                  Tidak ada file yang cocok dengan pencarian.
                </div>
              ) : (
                <div className="max-h-48 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-1.5 pr-1">
                  {pickerFilteredFiles.map((f) => {
                    const checked = selectedTargetKeys.includes(f.audioKey);
                    const isCurrentSample = f.audioKey === selectedAudioKey;
                    return (
                      <div
                        key={f.audioKey}
                        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs transition-colors ${
                          checked
                            ? 'bg-blue-50/80 border-blue-300 text-slate-900'
                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleTargetKey(f.audioKey)}
                            className="w-3.5 h-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 flex-shrink-0"
                          />
                          <span className="truncate font-medium" title={f.displayLabel}>
                            {f.displayLabel}
                          </span>
                        </label>
                        {!isCurrentSample && (
                          <button
                            type="button"
                            onClick={() => setSelectedAudioKey(f.audioKey)}
                            className="p-1 rounded text-slate-400 hover:text-blue-600 hover:bg-blue-50 flex-shrink-0 cursor-pointer"
                            title="Pilih sebagai sampel pemutar di atas"
                            aria-label={`Uji file ${f.fileName}`}
                          >
                            <Play className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="text-[11px] text-slate-600">
              Target aktif:{' '}
              <strong className="text-amber-800">
                Seluruh {currentCategoryFiles.length} file di kategori {selectedCategoryMeta.title}
              </strong>{' '}
              akan otomatis menjalankan redaman ini.
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Mulai (detik)
              </label>
              <input
                type="number"
                min={0}
                step={0.1}
                value={startSecInput}
                onChange={(e) => setStartSecInput(e.target.value)}
                placeholder="50.5"
                className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 text-xs font-mono-tabular font-bold text-slate-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                required
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Sampai (detik)
              </label>
              <input
                type="number"
                min={0.1}
                step={0.1}
                value={endSecInput}
                onChange={(e) => setEndSecInput(e.target.value)}
                placeholder="52.0"
                className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 text-xs font-mono-tabular font-bold text-slate-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                required
              />
            </div>

            <div className="lg:col-span-4">
              <div className="flex items-center justify-between text-[11px] mb-1">
                <span className="font-semibold text-slate-600">Volume Segmen (%)</span>
                <span className="font-mono-tabular font-bold text-amber-700">
                  {volumePercentInput}% ({percentToDb(volumePercentInput)})
                </span>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={1}
                  value={volumePercentInput}
                  onChange={(e) => setVolumePercentInput(Number(e.target.value))}
                  className="flex-1 accent-amber-600 cursor-pointer"
                />
                <input
                  type="number"
                  min={5}
                  max={100}
                  value={volumePercentInput}
                  onChange={(e) =>
                    setVolumePercentInput(Math.max(5, Math.min(100, Number(e.target.value) || 5)))
                  }
                  className="w-16 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 text-xs font-mono-tabular font-bold text-slate-900 text-center"
                />
              </div>
            </div>

            <div className="lg:col-span-4">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Catatan Segmen (opsional)
              </label>
              <input
                type="text"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="Misal: Penyebutan 13:53"
                className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500 focus:bg-white"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] text-slate-500 font-semibold mr-1">Preset:</span>
              {[
                { pct: 10, label: '10% (-20 dB)' },
                { pct: 25, label: '25% (-12 dB)' },
                { pct: 40, label: '40% (-8 dB)' },
                { pct: 60, label: '60% (-4,4 dB)' },
              ].map((p) => (
                <button
                  key={p.pct}
                  type="button"
                  onClick={() => setVolumePercentInput(p.pct)}
                  className={`px-2 py-1 rounded-md text-[11px] font-mono-tabular font-bold border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    volumePercentInput === p.pct
                      ? 'bg-amber-600 text-white border-amber-600'
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <span className="text-[11px] font-mono-tabular text-slate-500 ml-1">
                Output: <strong className="text-slate-900">{Math.round(testVolume * volumePercentInput)}%</strong>
              </span>
            </div>

            <button
              type="submit"
              disabled={(targetScope === 'files' && selectedTargetKeys.length === 0) || saveFeedback === 'saving'}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap shrink-0 shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{editingRuleId ? 'Simpan Perubahan' : 'Tambah Eksekusi Redaman'}</span>
            </button>
          </div>

          {formError && (
            <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 font-medium">
              {formError}
            </div>
          )}
        </form>
      </div>

      {/* Daftar Eksekusi Redaman */}
      <div className="space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200 self-start">
            <button
              type="button"
              onClick={() => setListViewTab('current')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                listViewTab === 'current'
                  ? 'bg-white text-slate-900 shadow-2xs border border-slate-200/80'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Kategori {selectedCategoryMeta.title} ({selectedCategoryRules.length})
            </button>
            <button
              type="button"
              onClick={() => setListViewTab('all')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                listViewTab === 'all'
                  ? 'bg-white text-slate-900 shadow-2xs border border-slate-200/80'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Semua Kategori ({rules.length})
            </button>
          </div>

          <div className="text-[11px] text-slate-500">
            Jika dua segmen bertumpuk, sistem otomatis memakai persentase redaman terkecil (paling aman).
          </div>
        </div>

        {(listViewTab === 'current' ? selectedCategoryRules : allRulesSorted).length === 0 ? (
          <div className="bg-slate-50 border border-dashed border-slate-300 rounded-xl p-5 text-center text-xs text-slate-500">
            {listViewTab === 'current'
              ? `Belum ada eksekusi redaman tambahan di kategori ${selectedCategoryMeta.title}. Hanya redaman akhiran universal yang aktif.`
              : 'Belum ada eksekusi redaman segmen di kategori mana pun. Tambahkan di form atas.'}
          </div>
        ) : (
          <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden bg-white">
            {(listViewTab === 'current' ? selectedCategoryRules : allRulesSorted).map((rule) => {
              const catLabel =
                CATEGORY_META.find((c) => c.id === rule.category)?.title || 'Gate Tutup / Kustom';
              const catFileCount = filesByCategory[rule.category]?.length || 0;
              const targetKeys = getRuleTargetKeys(rule);
              const isCategoryWide = targetKeys.length === 0;
              const matchedFiles = targetKeys
                .map((k) => allAudioFiles.find((f) => f.audioKey === k))
                .filter((f): f is CategorizedAudioFile => Boolean(f));
              const shortTargetNames = matchedFiles.map((f) => f.fileName);
              const multiSummary =
                shortTargetNames.length > 0
                  ? `${shortTargetNames.slice(0, 3).join(', ')}${
                      shortTargetNames.length > 3 ? ` +${shortTargetNames.length - 3} lainnya` : ''
                    }`
                  : `${targetKeys.length} file`;
              return (
                <div
                  key={rule.id}
                  className={`px-3.5 py-2.5 flex flex-col md:flex-row md:items-center justify-between gap-2.5 transition-colors ${
                    rule.enabled ? 'bg-white' : 'bg-slate-50/80 opacity-65'
                  }`}
                >
                  <div className="flex items-start sm:items-center gap-3 min-w-0">
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border font-mono-tabular text-xs font-extrabold whitespace-nowrap flex items-center gap-1 ${
                        isCategoryWide
                          ? 'bg-amber-50 border-amber-200 text-amber-900'
                          : 'bg-blue-50 border-blue-200 text-blue-900'
                      }`}
                    >
                      <Clock className={`w-3 h-3 ${isCategoryWide ? 'text-amber-700' : 'text-blue-700'}`} />
                      <span>
                        {rule.startSec.toFixed(1)}s – {rule.endSec.toFixed(1)}s
                      </span>
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono-tabular font-extrabold text-blue-700">
                          Volume {rule.volumePercent}% ({percentToDb(rule.volumePercent)})
                        </span>
                        {rule.label && (
                          <>
                            <span className="text-slate-300">·</span>
                            <span className="text-xs font-semibold text-slate-800 truncate">
                              {rule.label}
                            </span>
                          </>
                        )}
                      </div>
                      <div
                        className="text-[11px] text-slate-500 truncate mt-0.5"
                        title={
                          targetKeys.length > 1 ? shortTargetNames.join('\n') : undefined
                        }
                      >
                        {isCategoryWide ? (
                          <span>
                            <strong className="text-amber-800">Semua file {catLabel}</strong> ({catFileCount} file)
                          </span>
                        ) : targetKeys.length === 1 ? (
                          <span>
                            <strong className="text-slate-700">1 file ({catLabel})</strong> ·{' '}
                            {matchedFiles[0]?.displayLabel || rule.fileName || targetKeys[0]}
                          </span>
                        ) : (
                          <span>
                            <strong className="text-blue-800">{targetKeys.length} file dipilih ({catLabel})</strong> ·{' '}
                            {multiSummary}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap self-end md:self-center flex-shrink-0">
                    {!isCategoryWide && (
                      <button
                        type="button"
                        onClick={() => handlePromoteRuleToCategory(rule.id)}
                        className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 text-[11px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                        title={`Terapkan redaman ini ke seluruh ${catFileCount} file kategori ${catLabel}`}
                      >
                        Terapkan Semua
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleAuditionRule(rule)}
                      className="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-700 text-[11px] font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      title="Putar mulai 2 detik sebelum segmen ini untuk mengecek hasil redaman"
                    >
                      <Volume2 className="w-3 h-3" />
                      <span>Uji (-2s)</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggleRuleEnabled(rule.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer whitespace-nowrap shrink-0 ${
                        rule.enabled
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                      }`}
                    >
                      {rule.enabled ? 'Aktif' : 'Nonaktif'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleStartEditRule(rule)}
                      className="p-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 hover:text-slate-900 cursor-pointer"
                      title="Edit segmen ini"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteRule(rule.id)}
                      className="p-1.5 rounded-lg bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-slate-500 hover:text-rose-700 cursor-pointer"
                      title="Hapus segmen ini"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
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
