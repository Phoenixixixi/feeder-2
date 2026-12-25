/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import { auth } from './firebase';
import { FeederSchedule, INITIAL_SCHEDULES } from './data/scheduleData';
import {
  subscribeSchedules,
  getOrFetchAudioUrl,
  subscribeAppSettings,
  updateAppSetting,
  ensureAppSettingsLoaded,
  hasLoadedAppSettingsFromDb,
  fetchAuthSession,
  logoutAuthSession,
  setActiveSoundAccountId,
  AppSettings,
} from './services/scheduleService';
import {
  evaluateTrainStatus,
  ComputedTrainInfo,
  getCustomAlertTriggerTime,
  getTrainGateTimes,
} from './utils/scheduleRules';
import {
  triggerGateOpeningSoonAlert,
  triggerGateOpenedAlert,
  triggerApproachingDeadlineAlert,
  triggerCustomMp3Alert,
  triggerManualScheduleAnnouncement,
  playCustomAudio,
  stopCurrentAlertAudio,
  cancelManualAnnouncement,
  unlockAudio,
  warmAudioUrl,
  isAudioUrlWarmed,
  setTailDuckingConfig,
  setChimeVolumePercent,
  setSegmentDuckingRules,
} from './utils/audioAlert';
import {
  updateBgmConfig,
  tickBgmSchedule,
  stopBgmCompletely,
} from './utils/bgmPlayer';
import {
  subscribeBroadcastStream,
  startPrecisionClockTicker,
  getSyncedNowDate,
  syncServerClock,
  BroadcastCommand,
  BroadcastPresenceSummary,
} from './services/broadcastService';
import { ScheduleTable } from './components/ScheduleTable';
import { GateAnimationPayload } from './components/GateRowAnimationOverlay';
import { AdminScheduleDashboard } from './components/AdminScheduleDashboard';
import { TrainSimulationView } from './components/TrainSimulationView';
import { LoginPage } from './components/LoginPage';
import { AudioNotificationToast, ActiveAlertInfo } from './components/AudioNotificationToast';
import {
  Monitor,
  UserCheck,
  LogOut,
  Shield,
  Train,
  Database,
  Volume2,
  Radio,
  Menu,
  X,
} from 'lucide-react';

export interface StationStaffUser {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  soundAccountId?: string;
  soundAccountHardware?: string;
  isAnonymous?: boolean;
  isStaffPin?: boolean;
}

// Check if current URL path is /admin or hash #admin
const checkIsAdminPath = (): boolean => {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  const hash = window.location.hash;
  return (
    path === '/admin' ||
    path.startsWith('/admin') ||
    hash === '#admin' ||
    hash === '#/admin' ||
    hash === '#simulate' ||
    hash === '#admin/simulate' ||
    hash === '#/admin/simulate'
  );
};

// Check if current URL path is /admin/simulate or hash #admin/simulate
const checkIsSimulatePath = (): boolean => {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  const hash = window.location.hash;
  return (
    path === '/admin/simulate' ||
    path.startsWith('/admin/simulate') ||
    hash === '#admin/simulate' ||
    hash === '#/admin/simulate' ||
    hash === '#simulate'
  );
};

export default function App() {
  // Navigation & Authentication (Default is 'pids' TV display; '/admin' endpoint is protected)
  const [activeTab, setActiveTab] = useState<'pids' | 'admin'>(() => {
    return checkIsAdminPath() ? 'admin' : 'pids';
  });
  const [adminSubView, setAdminSubView] = useState<'schedules' | 'simulate'>(() => {
    return checkIsSimulatePath() ? 'simulate' : 'schedules';
  });
  const [adminSection, setAdminSection] = useState<'schedules' | 'audio'>('schedules');
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(false);
  const [simulateScheduleId, setSimulateScheduleId] = useState<string | undefined>(undefined);
  const [isTvCleanMode, setIsTvCleanMode] = useState<boolean>(true);
  const [currentUser, setCurrentUser] = useState<User | StationStaffUser | null>(() => {
    try {
      const saved = localStorage.getItem('feeder_staff_auth');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      // ignore
    }
    return null;
  });

  // Safe SPA Navigation between '/' (PIDS Display), '/admin' (Schedule & Audio), and '/admin/simulate' (Train Simulation)
  const navigateTo = (
    tab: 'pids' | 'admin',
    subView: 'schedules' | 'simulate' = 'schedules',
    scheduleId?: string
  ) => {
    setActiveTab(tab);
    if (scheduleId) {
      setSimulateScheduleId(scheduleId);
    }
    try {
      if (tab === 'admin') {
        setAdminSubView(subView);
        const targetPath = subView === 'simulate' ? '/admin/simulate' : '/admin';
        if (window.location.pathname !== targetPath) {
          window.history.pushState(null, '', targetPath);
        }
      } else {
        if (window.location.pathname !== '/') {
          window.history.pushState(null, '', '/');
        }
      }
    } catch (e) {
      if (tab === 'admin') {
        window.location.hash = subView === 'simulate' ? '#admin/simulate' : '#admin';
      } else {
        window.location.hash = '';
      }
    }
  };

  // Sync URL changes (back/forward button, manual address bar edit) with activeTab & adminSubView
  useEffect(() => {
    const handleLocationChange = () => {
      const isAdmin = checkIsAdminPath();
      setActiveTab(isAdmin ? 'admin' : 'pids');
      if (isAdmin) {
        setAdminSubView(checkIsSimulatePath() ? 'simulate' : 'schedules');
      }
    };
    window.addEventListener('popstate', handleLocationChange);
    window.addEventListener('hashchange', handleLocationChange);
    return () => {
      window.removeEventListener('popstate', handleLocationChange);
      window.removeEventListener('hashchange', handleLocationChange);
    };
  }, []);

  // Firestore schedules state
  const [schedules, setSchedules] = useState<FeederSchedule[]>(INITIAL_SCHEDULES);
  const [isDbConnected, setIsDbConnected] = useState<boolean>(false);

  // Theme state: 'dark' (Default navy) or 'light' (Merah & Putih)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('feeder_pids_theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch (e) {
      // ignore
    }
    return 'dark';
  });

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem('feeder_pids_theme', next);
      } catch (e) {
        // ignore
      }
      return next;
    });
  };

  // Sync body class for background and scrollbars
  useEffect(() => {
    if (typeof document !== 'undefined') {
      if (activeTab === 'admin') {
        document.body.classList.remove('theme-light', 'bg-[#0b1329]', 'bg-slate-100');
        document.body.classList.add('bg-slate-50');
      } else if (theme === 'light') {
        document.body.classList.add('theme-light');
        document.body.classList.remove('bg-[#0b1329]', 'bg-slate-50');
        document.body.classList.add('bg-slate-100');
      } else {
        document.body.classList.remove('theme-light', 'bg-slate-100', 'bg-slate-50');
        document.body.classList.add('bg-[#0b1329]');
      }
    }
  }, [theme, activeTab]);

  // Current time state (Real-time by default)
  const [currentTime, setCurrentTime] = useState<Date>(new Date());
  const [isSimulated, setIsSimulated] = useState<boolean>(false);

  // Audio configuration (conservative 0.35 fallback until MongoDB pids_config syncs)
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [volume, setVolume] = useState<number>(0.35);
  const [isSettingsLoaded, setIsSettingsLoaded] = useState<boolean>(() => hasLoadedAppSettingsFromDb());
  const [activeToastAlert, setActiveToastAlert] = useState<ActiveAlertInfo | null>(null);

  // Active gate animation (KAI train sweep, row color pulse & letter wave overlay, 8s)
  const [activeGateAnimation, setActiveGateAnimation] = useState<GateAnimationPayload | null>(null);

  // Gate animation toggle (Controlled centrally from /admin, synchronized via MongoDB across ALL PIDS screens. Default: OFF)
  const [gateAnimationEnabled, setGateAnimationEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('pids_gate_animation_enabled');
      return saved === 'true'; // Default is OFF (false)
    } catch (e) {
      return false;
    }
  });

  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [broadcastPresence, setBroadcastPresence] = useState<BroadcastPresenceSummary>({
    total: 1,
    pidsCount: 0,
    adminCount: 0,
    devices: [],
  });
  const [isBroadcastConnected, setIsBroadcastConnected] = useState<boolean>(false);
  const [activeBroadcastCommand, setActiveBroadcastCommand] = useState<BroadcastCommand | null>(null);

  // Listen to real-time MongoDB app settings so changes at /admin immediately affect ALL connected PIDS screens
  useEffect(() => {
    const unsub = subscribeAppSettings((settings) => {
      setAppSettings(settings);
      setGateAnimationEnabled(settings.gateAnimationEnabled);
      if (typeof settings.masterVolume === 'number' && Number.isFinite(settings.masterVolume)) {
        setVolume(Math.max(0.1, Math.min(1, settings.masterVolume)));
      }
      setTailDuckingConfig({
        enabled: settings.tailDuckingEnabled !== false,
        tailPercent: typeof settings.tailDuckingPercent === 'number' ? settings.tailDuckingPercent : 10,
        tailSeconds: typeof settings.tailDuckingSeconds === 'number' ? settings.tailDuckingSeconds : 6,
      });
      setChimeVolumePercent(typeof settings.chimeVolumePercent === 'number' ? settings.chimeVolumePercent : 20);
      setSegmentDuckingRules(Array.isArray(settings.segmentDuckingRules) ? settings.segmentDuckingRules : []);
      setIsSettingsLoaded(true);
      try {
        localStorage.setItem('pids_gate_animation_enabled', String(settings.gateAnimationEnabled));
      } catch (e) {
        // ignore
      }
      if (!settings.gateAnimationEnabled) {
        setActiveGateAnimation(null);
      }
    });
    return () => unsub();
  }, []);

  const handleToggleGateAnimation = async (enabled: boolean) => {
    // 1. Instant optimistic update
    setGateAnimationEnabled(enabled);
    try {
      localStorage.setItem('pids_gate_animation_enabled', String(enabled));
    } catch (e) {
      // ignore
    }
    if (!enabled) {
      setActiveGateAnimation(null);
    }

    // 2. Real-time Firestore sync: updates all connected PIDS displays
    try {
      await updateAppSetting({ gateAnimationEnabled: enabled });
    } catch (err) {
      console.error('Failed to sync gateAnimationEnabled setting to Firestore:', err);
    }
  };

  // Safety timer: Pastikan activeGateAnimation di App.tsx selalu bersih setelah 8.2 detik
  useEffect(() => {
    if (!activeGateAnimation) return;
    const timer = setTimeout(() => {
      setActiveGateAnimation(null);
    }, 8200);
    return () => clearTimeout(timer);
  }, [activeGateAnimation?.id]);

  // Set to keep track of announced trains to prevent duplicate audio triggers
  const announcedTrainsRef = useRef<Set<string>>(new Set());
  const handledBroadcastIdsRef = useRef<Set<string>>(new Set());
  const autoAnnounceDispatchIdRef = useRef<number>(0);
  const tabInstanceIdRef = useRef<string>(`tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  // Cross-tab deduplication lock so having both '/' and '/admin' open on the same laptop never plays double audio
  const PIDS_DISPLAY_HEARTBEAT_KEY = 'feeder_pids_display_tab_alive';

  useEffect(() => {
    if (activeTab !== 'pids') return;
    let lastBeatAt = 0;
    const beat = (force = false) => {
      const now = Date.now();
      if (!force && now - lastBeatAt < 2000) return;
      lastBeatAt = now;
      try {
        localStorage.setItem(
          PIDS_DISPLAY_HEARTBEAT_KEY,
          JSON.stringify({ tabId: tabInstanceIdRef.current, ts: now })
        );
      } catch {
        // ignore
      }
    };
    beat(true);
    // Use Web Worker precision ticker so Chrome/Edge background tab throttling never expires the '/' heartbeat
    const stopBeatTicker = startPrecisionClockTicker(() => beat(false));
    const onUnload = () => {
      try {
        const raw = localStorage.getItem(PIDS_DISPLAY_HEARTBEAT_KEY);
        if (raw && JSON.parse(raw)?.tabId === tabInstanceIdRef.current) {
          localStorage.removeItem(PIDS_DISPLAY_HEARTBEAT_KEY);
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      stopBeatTicker();
      window.removeEventListener('beforeunload', onUnload);
      onUnload();
    };
  }, [activeTab]);

  const isAnotherPidsTabAliveInBrowser = (): boolean => {
    if (activeTab === 'pids') return false;
    try {
      const raw = localStorage.getItem(PIDS_DISPLAY_HEARTBEAT_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { tabId?: string; ts?: number };
      return Boolean(parsed?.ts && Date.now() - parsed.ts < 10000 && parsed.tabId !== tabInstanceIdRef.current);
    } catch {
      return false;
    }
  };

  const claimCrossTabAutoAnnounceLock = (eventKey: string): boolean => {
    if (isSimulated) return true;
    // If a dedicated TV PIDS ('/') tab is alive in this same browser, let '/' own auto-announce so '/admin' never steals it
    if (isAnotherPidsTabAliveInBrowser()) {
      return false;
    }
    try {
      const storageKey = `feeder_pids_announce_lock_${eventKey}`;
      const now = Date.now();
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { tabId?: string; ts?: number };
        // Lock TTL (5 minutes) strictly exceeds the 120s PRE_OPEN / CLOSING_SOON windows
        // and blocks duplicates from BOTH other tabs and the same tab.
        if (parsed?.ts && now - parsed.ts < 5 * 60 * 1000) {
          return false;
        }
      }
      localStorage.setItem(storageKey, JSON.stringify({ tabId: tabInstanceIdRef.current, ts: now }));
      // Clean up stale cross-tab lock keys older than 2 hours so localStorage never fills up
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('feeder_pids_announce_lock_') && k !== storageKey) {
          try {
            const old = JSON.parse(localStorage.getItem(k) || '{}') as { ts?: number };
            if (!old?.ts || now - old.ts > 2 * 60 * 60 * 1000) {
              localStorage.removeItem(k);
            }
          } catch {
            localStorage.removeItem(k);
          }
        }
      }
      return true;
    } catch {
      return true;
    }
  };

  // Sync Background Music (BGM) configuration & independent volume to bgmPlayer
  const lastBgmCanOwnRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!isSettingsLoaded || !appSettings) return;
    const canOwn = activeTab === 'pids' || !isAnotherPidsTabAliveInBrowser();
    lastBgmCanOwnRef.current = canOwn;
    updateBgmConfig(
      {
        enabled: soundEnabled && appSettings.bgmEnabled === true,
        volume:
          typeof appSettings.bgmVolume === 'number' && Number.isFinite(appSettings.bgmVolume)
            ? appSettings.bgmVolume
            : 0.25,
        scheduleMode: appSettings.bgmScheduleMode === 'time_ranges' ? 'time_ranges' : 'all_day',
        timeRanges: Array.isArray(appSettings.bgmTimeRanges) ? appSettings.bgmTimeRanges : [],
        tracks: Array.isArray(appSettings.bgmTracks) ? appSettings.bgmTracks : [],
        fadeOutMs:
          typeof appSettings.bgmFadeOutMs === 'number' ? appSettings.bgmFadeOutMs : 1200,
        fadeInMs:
          typeof appSettings.bgmFadeInMs === 'number' ? appSettings.bgmFadeInMs : 1500,
        resumeDelayMs:
          typeof appSettings.bgmResumeDelayMs === 'number' ? appSettings.bgmResumeDelayMs : 500,
        shuffle: appSettings.bgmShuffle === true,
        canOwnPlayback: canOwn,
      },
      currentTime
    );
  }, [isSettingsLoaded, appSettings, soundEnabled, activeTab]);

  // Evaluate BGM time-range boundaries & cross-tab ownership on every server-synced 1s clock tick
  useEffect(() => {
    if (!isSettingsLoaded || !appSettings) return;
    const canOwn = activeTab === 'pids' || !isAnotherPidsTabAliveInBrowser();
    if (lastBgmCanOwnRef.current !== canOwn) {
      lastBgmCanOwnRef.current = canOwn;
      updateBgmConfig({ canOwnPlayback: canOwn }, currentTime);
    } else {
      tickBgmSchedule(currentTime);
    }
  }, [currentTime, isSettingsLoaded, appSettings, activeTab]);

  // Clean up BGM player on App unmount
  useEffect(() => {
    return () => {
      stopBgmCompletely();
    };
  }, []);

  // Listen to Auth State & verify 30-day Passport session with server
  useEffect(() => {
    let active = true;

    const syncServerSession = async () => {
      try {
        const sessionData = await fetchAuthSession();
        if (!active) return;
        if (sessionData.authenticated && sessionData.account) {
          const acc = sessionData.account;
          const staffUser: StationStaffUser = {
            uid: `staff-${acc.id}`,
            email: 'petugas@stasiunbandung.id',
            displayName: acc.name,
            soundAccountId: acc.id,
            soundAccountHardware: acc.hardwareLabel || '',
            isAnonymous: false,
            isStaffPin: true,
          };
          localStorage.setItem('feeder_staff_auth', JSON.stringify(staffUser));
          setActiveSoundAccountId(acc.id).catch(() => {});
          setCurrentUser(staffUser);
        } else {
          localStorage.removeItem('feeder_staff_auth');
          setCurrentUser(null);
        }
      } catch {
        // Keep existing state if server is temporarily unreachable
      }
    };

    void syncServerSession();

    const unsub = onAuthStateChanged(auth, (user) => {
      if (user) {
        setCurrentUser(user);
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  // Listen to MongoDB real-time schedule updates
  useEffect(() => {
    const unsub = subscribeSchedules(
      (data) => {
        if (data && data.length > 0) {
          setSchedules(data);
          setIsDbConnected(true);
        }
      },
      (err) => {
        console.warn('MongoDB schedules fetch error, continuing with cached/initial schedules:', err);
        setIsDbConnected((prev) => prev);
      }
    );
    return () => unsub();
  }, []);

  // Precision server-synced clock ticker (Web Worker backed so background tab throttling never delays announcements)
  useEffect(() => {
    if (isSimulated) {
      const timer = setInterval(() => {
        setCurrentTime((prev) => new Date(prev.getTime() + 1000));
      }, 1000);
      return () => clearInterval(timer);
    }

    void syncServerClock();
    const resyncTimer = setInterval(() => {
      void syncServerClock();
    }, 60000);

    let lastSecond = -1;
    const stopTicker = startPrecisionClockTicker(() => {
      const syncedNow = getSyncedNowDate();
      const sec = syncedNow.getSeconds();
      if (sec !== lastSecond) {
        lastSecond = sec;
        setCurrentTime(syncedNow);
      }
    });

    return () => {
      clearInterval(resyncTimer);
      stopTicker();
    };
  }, [isSimulated]);

  // Filter schedules that are active for the public display
  const activeDisplaySchedules = useMemo(() => {
    return schedules.filter((s) => s.isActive !== false);
  }, [schedules]);

  // Compute live status for active schedules based on current time
  const computedSchedules: ComputedTrainInfo[] = useMemo(() => {
    return activeDisplaySchedules.map((schedule) =>
      evaluateTrainStatus(schedule, currentTime)
    );
  }, [activeDisplaySchedules, currentTime]);

  // Helper to reliably resolve custom audio URL for any announcement phase
  // Strictly checks only the audio corresponding to each event phase & language
  const resolveScheduleAudioUrl = (
    schedule: FeederSchedule,
    phase: 'PRE_OPEN' | 'GATE_OPENED' | 'CLOSING_SOON',
    lang: 'id' | 'en' = 'id'
  ): string | undefined => {
    if (lang === 'en') {
      if (phase === 'PRE_OPEN') {
        return schedule.audioPreOpenEnUrl || undefined;
      }
      if (phase === 'GATE_OPENED') {
        return schedule.audioGateOpenEnUrl || undefined;
      }
      if (phase === 'CLOSING_SOON') {
        return schedule.audioClosingEnUrl || schedule.audioEnUrl || undefined;
      }
      return undefined;
    }
    if (phase === 'PRE_OPEN') {
      return schedule.audioPreOpenUrl || undefined;
    }
    if (phase === 'GATE_OPENED') {
      return schedule.audioGateOpenUrl || undefined;
    }
    if (phase === 'CLOSING_SOON') {
      return schedule.audioClosingUrl || schedule.audioUrl || undefined;
    }
    return undefined;
  };

  // Latest refs for stable SSE broadcast listener without reconnecting on every 1s clock tick
  const latestBroadcastStateRef = useRef({
    schedules,
    computedSchedules,
    volume,
    soundEnabled,
    gateAnimationEnabled,
    appSettings,
    activeTab,
  });
  latestBroadcastStateRef.current = {
    schedules,
    computedSchedules,
    volume,
    soundEnabled,
    gateAnimationEnabled,
    appSettings,
    activeTab,
  };

  // Real-time Server-Sent Events subscription so any broadcast trigger from Dashboard plays simultaneously on ALL open devices
  useEffect(() => {
    const accountName = appSettings?.soundAccountName || 'Akun Utama (Default)';

    const claimBroadcastTabLock = (commandId: string): boolean => {
      if (handledBroadcastIdsRef.current.has(commandId)) {
        return false;
      }
      // Prevent echo ONLY when '/' and '/admin' are both open in the SAME browser on the SAME laptop.
      // Separate laptops/TVs each have their own localStorage, so every device plays simultaneously.
      if (isAnotherPidsTabAliveInBrowser()) {
        return false;
      }
      try {
        const key = `feeder_pids_broadcast_lock_${commandId}`;
        const now = Date.now();
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw) as { tabId?: string; ts?: number };
          if (parsed?.ts && now - parsed.ts < 60000) {
            return false;
          }
        }
        localStorage.setItem(key, JSON.stringify({ tabId: tabInstanceIdRef.current, ts: now }));
        handledBroadcastIdsRef.current.add(commandId);
        if (handledBroadcastIdsRef.current.size > 150) {
          const oldest = handledBroadcastIdsRef.current.values().next().value;
          if (oldest) handledBroadcastIdsRef.current.delete(oldest);
        }
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && k.startsWith('feeder_pids_broadcast_lock_') && k !== key) {
            try {
              const old = JSON.parse(localStorage.getItem(k) || '{}') as { ts?: number };
              if (!old?.ts || now - old.ts > 10 * 60 * 1000) {
                localStorage.removeItem(k);
              }
            } catch {
              localStorage.removeItem(k);
            }
          }
        }
        return true;
      } catch {
        handledBroadcastIdsRef.current.add(commandId);
        return true;
      }
    };

    const unsub = subscribeBroadcastStream({
      clientId: tabInstanceIdRef.current,
      role: activeTab === 'admin' ? 'admin' : 'pids',
      accountName,
      onPresence: (summary) => setBroadcastPresence(summary),
      onConnectionChange: (connected) => setIsBroadcastConnected(connected),
      onCommand: (cmd) => {
        if (cmd.action === 'stop') {
          cancelManualAnnouncement();
          stopCurrentAlertAudio();
          setActiveBroadcastCommand(null);
          return;
        }

        if (cmd.action === 'play') {
          setActiveBroadcastCommand(cmd);
          const state = latestBroadcastStateRef.current;
          if (!state.soundEnabled) return;
          if (!claimBroadcastTabLock(cmd.commandId)) return;

          const effectiveVol = state.volume;
          const includeChime = cmd.includeChime !== false;
          const matchedSchedule = cmd.scheduleId
            ? state.schedules.find((s) => s.id === cmd.scheduleId)
            : undefined;
          const matchedComputed = cmd.scheduleId
            ? state.computedSchedules.find((c) => c.schedule.id === cmd.scheduleId)
            : undefined;

          if (matchedComputed) {
            const annType = cmd.announcementType || '';
            const toastType: ActiveAlertInfo['type'] =
              annType === 'slot_pre_open' || annType === 'gate_soon'
                ? 'PRE_OPEN'
                : annType === 'slot_gate_open' || annType === 'gate_opened'
                ? 'GATE_OPENED'
                : annType === 'slot_closing' || annType === 'last_call'
                ? 'CLOSING_SOON'
                : 'CUSTOM_MP3';

            setActiveToastAlert({
              train: matchedComputed,
              type: toastType,
              customLabel: cmd.label || 'Siaran Langsung Semua Perangkat',
              customAudioUrl: cmd.audioUrlId,
              customAudioEnUrl: cmd.audioUrlEn,
            });

            if (state.gateAnimationEnabled && state.activeTab === 'pids') {
              if (toastType === 'GATE_OPENED') {
                setActiveGateAnimation({
                  trainNo: matchedComputed.schedule.whooshTrainNo,
                  whooshTrainNo: matchedComputed.schedule.whooshTrainNo,
                  feederTrainNo: matchedComputed.schedule.feederTrainNo,
                  type: 'GATE_OPEN',
                  id: `bcast-open-${cmd.commandId}`,
                });
              } else if (toastType === 'CLOSING_SOON') {
                setActiveGateAnimation({
                  trainNo: matchedComputed.schedule.whooshTrainNo,
                  whooshTrainNo: matchedComputed.schedule.whooshTrainNo,
                  feederTrainNo: matchedComputed.schedule.feederTrainNo,
                  type: 'GATE_CLOSED',
                  id: `bcast-close-${cmd.commandId}`,
                });
              }
            }
          }

          void (async () => {
            try {
              if (matchedSchedule) {
                await triggerManualScheduleAnnouncement(matchedSchedule, {
                  volume: effectiveVol,
                  announcementType: cmd.announcementType || 'auto',
                  specificAudioUrl: cmd.audioUrlId,
                  specificAudioEnUrl: cmd.audioUrlEn,
                  includeChime,
                  preferUploadedAudio: true,
                });
              } else if (cmd.audioUrlId || cmd.audioUrlEn) {
                if (includeChime) {
                  await triggerCustomMp3Alert(cmd.audioUrlId || '', effectiveVol, cmd.audioUrlEn);
                } else {
                  if (cmd.audioUrlId) {
                    await playCustomAudio(cmd.audioUrlId, effectiveVol);
                  }
                  if (cmd.audioUrlEn) {
                    await playCustomAudio(cmd.audioUrlEn, effectiveVol);
                  }
                }
              }
            } catch (err) {
              console.warn('Broadcast playback error:', err);
            } finally {
              setActiveBroadcastCommand((prev) =>
                prev && prev.commandId === cmd.commandId ? null : prev
              );
            }
          })();
        }
      },
    });

    return () => unsub();
  }, [activeTab, appSettings?.soundAccountName]);

  // Lookahead pre-warm: keep universal MP3 pinned & upcoming alert MP3s within 15 minutes in RAM
  // Checks actual isAudioUrlWarmed() so evicted or failed Wi-Fi prefetches automatically retry!
  const lastWarmCheckMinRef = useRef<number>(-1);
  useEffect(() => {
    const queueWarm = (url?: string) => {
      if (!url || isAudioUrlWarmed(url)) return;
      void warmAudioUrl(url);
    };

    queueWarm(appSettings?.universalPreOpenUrl);
    queueWarm(appSettings?.universalPreOpenEnUrl);

    if (!soundEnabled || computedSchedules.length === 0) return;

    const currentTotalMin = currentTime.getHours() * 60 + currentTime.getMinutes();
    if (lastWarmCheckMinRef.current === currentTotalMin && isAudioUrlWarmed(appSettings?.universalPreOpenUrl)) {
      return;
    }
    lastWarmCheckMinRef.current = currentTotalMin;

    for (const item of computedSchedules) {
      if (item.hasDeparted) continue;

      if (item.minutesUntilGateOpen >= -1 && item.minutesUntilGateOpen <= 15) {
        queueWarm(item.schedule.audioPreOpenUrl);
        queueWarm(item.schedule.audioPreOpenEnUrl);
        queueWarm(item.schedule.audioGateOpenUrl);
        queueWarm(item.schedule.audioGateOpenEnUrl);
      }

      if (item.minutesUntilCloseGate >= -1 && item.minutesUntilCloseGate <= 12) {
        queueWarm(item.schedule.audioClosingUrl || item.schedule.audioUrl);
        queueWarm(item.schedule.audioClosingEnUrl || item.schedule.audioEnUrl);
      }

      if (item.schedule.customAudioAlerts && item.schedule.customAudioAlerts.length > 0) {
        for (const ca of item.schedule.customAudioAlerts) {
          if (ca.enabled === false) continue;
          const { triggerMinutes } = getCustomAlertTriggerTime(item.effectiveDepartureTime, ca);
          const diffMin = triggerMinutes - currentTotalMin;
          if (diffMin >= -1 && diffMin <= 12) {
            queueWarm(ca.audioUrl);
            queueWarm(ca.audioEnUrl);
          }
        }
      }
    }
  }, [computedSchedules, currentTime, soundEnabled, appSettings?.universalPreOpenUrl, appSettings?.universalPreOpenEnUrl]);

  // Check for multi-stage audio alerts (ZERO blocking MongoDB queries at trigger time!):
  // 1. 2 Menit Sebelum Gate In Dibuka (PRE_OPEN)
  // 2. Saat Gate In Resmi Dibuka (GATE_OPENED)
  // 3. Mendekati Batas Akhir Tutup Gate (CLOSING_SOON)
  // 4. Konfigurasi Waktu Pemicu MP3 Kustom (CUSTOM_MP3, misal 2 menit sebelum close gate)
  useEffect(() => {
    // Wait until BOTH schedules and pids_config (volume, chime, tail ducking) from MongoDB have loaded
    // so a newly opened laptop/TV can never blast audio with an unsynced fallback volume.
    if (!isDbConnected || !isSettingsLoaded) return;

    const dateKey = `${currentTime.getFullYear()}-${String(currentTime.getMonth() + 1).padStart(2, '0')}-${String(
      currentTime.getDate()
    ).padStart(2, '0')}`;

    computedSchedules.forEach((item) => {
      const { checkingMinutes, closeGateMinutes } = getTrainGateTimes(item.effectiveDepartureTime);

      // Phase 1: Voice announcement saat 2 menit akan dibuka
      if (item.isGateOpeningSoon && item.status === 'GATE_OPENING_SOON') {
        const preOpenKey = `${dateKey}-PRE_OPEN-${item.schedule.whooshTrainNo}-${item.checkingStartTime}`;

        if (!announcedTrainsRef.current.has(preOpenKey)) {
          announcedTrainsRef.current.add(preOpenKey);

          if (soundEnabled && claimCrossTabAutoAnnounceLock(preOpenKey)) {
            const dispatchId = ++autoAnnounceDispatchIdRef.current;
            const urlToPlayId =
              resolveScheduleAudioUrl(item.schedule, 'PRE_OPEN', 'id') ||
              appSettings?.universalPreOpenUrl ||
              undefined;
            const urlToPlayEn =
              resolveScheduleAudioUrl(item.schedule, 'PRE_OPEN', 'en') ||
              appSettings?.universalPreOpenEnUrl ||
              undefined;

            const startPreOpen = (finalId?: string, finalEn?: string) => {
              if (dispatchId !== autoAnnounceDispatchIdRef.current) return;
              triggerGateOpeningSoonAlert(
                item.schedule.feederTrainNo,
                item.checkingStartTime,
                item.departureTime,
                volume,
                finalId,
                finalEn
              );
              setActiveToastAlert({
                train: item,
                type: 'PRE_OPEN',
                customAudioUrl: finalId,
                customAudioEnUrl: finalEn,
              });
            };

            if (urlToPlayId || urlToPlayEn) {
              startPreOpen(urlToPlayId, urlToPlayEn);
            } else {
              void getOrFetchAudioUrl(item.schedule, 'pre_open', 'id').then((fetchedId) => {
                startPreOpen(fetchedId || undefined, undefined);
              });
            }
          }
        }
      }

      // Phase 2: Voice announcement saat gate in resmi dibuka
      if (item.isGateJustOpened && (item.status === 'CHECKING' || item.status === 'GATE_CLOSING_SOON')) {
        const gateOpenedKey = `${dateKey}-GATE_OPENED-${item.schedule.whooshTrainNo}-${item.checkingStartTime}`;

        if (!announcedTrainsRef.current.has(gateOpenedKey)) {
          announcedTrainsRef.current.add(gateOpenedKey);

          // Trigger visual gate open row animation (train running RTL, green row glow, wave text, 8s)
          if (gateAnimationEnabled) {
            setActiveGateAnimation({
              trainNo: item.schedule.whooshTrainNo,
              whooshTrainNo: item.schedule.whooshTrainNo,
              feederTrainNo: item.schedule.feederTrainNo,
              type: 'GATE_OPEN',
              id: `gate-open-${item.schedule.whooshTrainNo}-${Date.now()}`,
            });
          }

          if (soundEnabled && claimCrossTabAutoAnnounceLock(gateOpenedKey)) {
            const dispatchId = ++autoAnnounceDispatchIdRef.current;
            const urlToPlayId = resolveScheduleAudioUrl(item.schedule, 'GATE_OPENED', 'id');
            const urlToPlayEn = resolveScheduleAudioUrl(item.schedule, 'GATE_OPENED', 'en');

            const startGateOpen = (finalId?: string, finalEn?: string) => {
              if (dispatchId !== autoAnnounceDispatchIdRef.current) return;
              triggerGateOpenedAlert(
                item.schedule.feederTrainNo,
                item.departureTime,
                volume,
                finalId,
                finalEn
              );
              setActiveToastAlert({
                train: item,
                type: 'GATE_OPENED',
                customAudioUrl: finalId,
                customAudioEnUrl: finalEn,
              });
            };

            if (urlToPlayId || urlToPlayEn) {
              startGateOpen(urlToPlayId, urlToPlayEn);
            } else {
              void getOrFetchAudioUrl(item.schedule, 'gate_open', 'id').then((fetchedId) => {
                startGateOpen(fetchedId || undefined, undefined);
              });
            }
          }
        }
      }

      // Phase 3: Voice announcement saat mendekati batas akhir tutup gate (Panggilan terakhir)
      // Also covers equivalent custom triggers (e.g. close_gate - 2m OR departure - 7m) so both never double-fire
      const hasCustomCloseGate2mAudio = (item.schedule.customAudioAlerts || []).some((ca) => {
        if (ca.enabled === false) return false;
        if (!Boolean(ca.audioUrl || ca.audioFileName || ca.audioEnUrl || ca.audioEnFileName)) return false;
        const { triggerMinutes } = getCustomAlertTriggerTime(item.effectiveDepartureTime, ca);
        return triggerMinutes === closeGateMinutes - 2;
      });
      if (
        item.isApproachingDeadline &&
        (item.status === 'GATE_CLOSING_SOON' || item.status === 'DELAYED') &&
        !hasCustomCloseGate2mAudio
      ) {
        const closingKey = `${dateKey}-CLOSING-${item.schedule.whooshTrainNo}-${item.closeGateTime}`;

        if (!announcedTrainsRef.current.has(closingKey)) {
          announcedTrainsRef.current.add(closingKey);

          if (soundEnabled && claimCrossTabAutoAnnounceLock(closingKey)) {
            const dispatchId = ++autoAnnounceDispatchIdRef.current;
            const urlToPlayId = resolveScheduleAudioUrl(item.schedule, 'CLOSING_SOON', 'id');
            const urlToPlayEn = resolveScheduleAudioUrl(item.schedule, 'CLOSING_SOON', 'en');

            const startClosing = (finalId?: string, finalEn?: string) => {
              if (dispatchId !== autoAnnounceDispatchIdRef.current) return;
              triggerApproachingDeadlineAlert(
                item.schedule.feederTrainNo,
                item.departureTime,
                item.minutesUntilCloseGate,
                volume,
                finalId,
                finalEn
              );
              setActiveToastAlert({
                train: item,
                type: 'CLOSING_SOON',
                customAudioUrl: finalId,
                customAudioEnUrl: finalEn,
              });
            };

            if (urlToPlayId || urlToPlayEn) {
              startClosing(urlToPlayId, urlToPlayEn);
            } else {
              void getOrFetchAudioUrl(item.schedule, 'closing', 'id').then((fetchedId) => {
                startClosing(fetchedId || undefined, undefined);
              });
            }
          }
        }
      }

      // Phase 3b: Visual animation saat gate in resmi ditutup (5 menit sebelum berangkat, 8s)
      if (item.status === 'GATE_CLOSED') {
        const closedKey = `${dateKey}-GATE_CLOSED-${item.schedule.whooshTrainNo}-${item.closeGateTime}`;
        if (!announcedTrainsRef.current.has(closedKey)) {
          announcedTrainsRef.current.add(closedKey);
          if (gateAnimationEnabled) {
            setActiveGateAnimation({
              trainNo: item.schedule.whooshTrainNo,
              whooshTrainNo: item.schedule.whooshTrainNo,
              feederTrainNo: item.schedule.feederTrainNo,
              type: 'GATE_CLOSED',
              id: `gate-closed-${item.schedule.whooshTrainNo}-${Date.now()}`,
            });
          }
        }
      }

      // Phase 4: Konfigurasi Waktu MP3 Baru (Pemicu Kustom, misal: 2 Menit Sebelum Close Gate)
      if (item.schedule.customAudioAlerts && item.schedule.customAudioAlerts.length > 0) {
        item.schedule.customAudioAlerts.forEach((customAlert) => {
          if (customAlert.enabled === false) return;

          const { triggerMinutes, triggerTimeStr } = getCustomAlertTriggerTime(
            item.effectiveDepartureTime,
            customAlert
          );

          // Prevent conflict if custom alert triggers at the exact same minute as standard pre_open slot (2 min before gate open)
          if (triggerMinutes === checkingMinutes - 2 && item.isGateOpeningSoon) {
            return;
          }

          const currentTotalSec =
            currentTime.getHours() * 3600 +
            currentTime.getMinutes() * 60 +
            currentTime.getSeconds();
          const triggerTotalSec = triggerMinutes * 60;
          const diffSec = currentTotalSec - triggerTotalSec;

          // Pemicu aktif ketika jam sistem memasuki menit yang dikonfigurasi (selang 0-59 detik)
          if (diffSec >= 0 && diffSec < 60) {
            const customKey = `${dateKey}-CUSTOM-${customAlert.id}-${item.schedule.whooshTrainNo}-${triggerTimeStr}`;

            if (!announcedTrainsRef.current.has(customKey)) {
              announcedTrainsRef.current.add(customKey);

              if (soundEnabled && claimCrossTabAutoAnnounceLock(customKey)) {
                const dispatchId = ++autoAnnounceDispatchIdRef.current;
                const urlToPlayId = customAlert.audioUrl || undefined;
                const urlToPlayEn = customAlert.audioEnUrl || undefined;

                const startCustom = (finalId?: string, finalEn?: string) => {
                  if (dispatchId !== autoAnnounceDispatchIdRef.current) return;
                  if (finalId || finalEn) {
                    triggerCustomMp3Alert(finalId || '', volume, finalEn);
                    setActiveToastAlert({
                      train: item,
                      type: 'CUSTOM_MP3',
                      customLabel: customAlert.label,
                      customAudioUrl: finalId,
                      customAudioEnUrl: finalEn,
                    });
                  }
                };

                if (urlToPlayId || urlToPlayEn) {
                  startCustom(urlToPlayId, urlToPlayEn);
                } else {
                  void getOrFetchAudioUrl(item.schedule, `custom_${customAlert.id}` as any, 'id').then(
                    (fetchedId) => {
                      startCustom(fetchedId || undefined, undefined);
                    }
                  );
                }
              }
            }
          }
        });
      }
    });
  }, [computedSchedules, currentTime, soundEnabled, volume, isDbConnected, isSettingsLoaded, isSimulated, appSettings, gateAnimationEnabled]);

  const handleReplayToastAlert = async () => {
    if (!activeToastAlert) return;
    const synced = await ensureAppSettingsLoaded();
    const effectiveVolume =
      typeof synced.masterVolume === 'number' && Number.isFinite(synced.masterVolume)
        ? Math.max(0.1, Math.min(1, synced.masterVolume))
        : volume;
    setTailDuckingConfig({
      enabled: synced.tailDuckingEnabled !== false,
      tailPercent: typeof synced.tailDuckingPercent === 'number' ? synced.tailDuckingPercent : 10,
      tailSeconds: typeof synced.tailDuckingSeconds === 'number' ? synced.tailDuckingSeconds : 6,
    });
    setChimeVolumePercent(typeof synced.chimeVolumePercent === 'number' ? synced.chimeVolumePercent : 20);
    setSegmentDuckingRules(Array.isArray(synced.segmentDuckingRules) ? synced.segmentDuckingRules : []);

    const { train, type, customAudioUrl, customAudioEnUrl } = activeToastAlert;

    if (type === 'PRE_OPEN') {
      const urlId = customAudioUrl || resolveScheduleAudioUrl(train.schedule, 'PRE_OPEN', 'id');
      const urlEn = customAudioEnUrl || resolveScheduleAudioUrl(train.schedule, 'PRE_OPEN', 'en');
      triggerGateOpeningSoonAlert(
        train.schedule.feederTrainNo,
        train.checkingStartTime,
        train.departureTime,
        effectiveVolume,
        urlId,
        urlEn
      );
    } else if (type === 'GATE_OPENED') {
      setActiveGateAnimation({
        trainNo: train.schedule.whooshTrainNo,
        whooshTrainNo: train.schedule.whooshTrainNo,
        feederTrainNo: train.schedule.feederTrainNo,
        type: 'GATE_OPEN',
        id: `gate-open-replay-${train.schedule.whooshTrainNo}-${Date.now()}`,
      });
      const urlId = customAudioUrl || resolveScheduleAudioUrl(train.schedule, 'GATE_OPENED', 'id');
      const urlEn = customAudioEnUrl || resolveScheduleAudioUrl(train.schedule, 'GATE_OPENED', 'en');
      triggerGateOpenedAlert(
        train.schedule.feederTrainNo,
        train.departureTime,
        effectiveVolume,
        urlId,
        urlEn
      );
    } else if (type === 'CLOSING_SOON') {
      setActiveGateAnimation({
        trainNo: train.schedule.whooshTrainNo,
        whooshTrainNo: train.schedule.whooshTrainNo,
        feederTrainNo: train.schedule.feederTrainNo,
        type: 'GATE_CLOSED',
        id: `gate-closed-replay-${train.schedule.whooshTrainNo}-${Date.now()}`,
      });
      const urlId = customAudioUrl || resolveScheduleAudioUrl(train.schedule, 'CLOSING_SOON', 'id');
      const urlEn = customAudioEnUrl || resolveScheduleAudioUrl(train.schedule, 'CLOSING_SOON', 'en');
      triggerApproachingDeadlineAlert(
        train.schedule.feederTrainNo,
        train.departureTime,
        train.minutesUntilCloseGate,
        effectiveVolume,
        urlId,
        urlEn
      );
    } else if (type === 'CUSTOM_MP3' && (customAudioUrl || customAudioEnUrl)) {
      triggerCustomMp3Alert(customAudioUrl || '', effectiveVolume, customAudioEnUrl);
    }
  };

  // Handlers for Simulation
  const handleSetSimulatedTime = (hours: number, minutes: number, seconds = 0) => {
    unlockAudio();
    const simDate = new Date();
    simDate.setHours(hours, minutes, seconds, 0);
    setIsSimulated(true);
    setCurrentTime(simDate);
    announcedTrainsRef.current.clear();
  };

  const handleResetToRealTime = () => {
    unlockAudio();
    setIsSimulated(false);
    setCurrentTime(new Date());
    announcedTrainsRef.current.clear();
  };

  const handleLogout = async () => {
    localStorage.removeItem('feeder_staff_auth');
    await logoutAuthSession();
    try {
      await signOut(auth);
    } catch (e) {
      console.warn('Sign out error:', e);
    }
    setCurrentUser(null);
    navigateTo('pids');
  };

  const handleOpenAdminTab = () => {
    navigateTo('admin');
  };

  const activeTrainCount = computedSchedules.filter((s) => !s.hasDeparted).length;
  const formattedAdminTime = `${String(currentTime.getHours()).padStart(2, '0')}:${String(
    currentTime.getMinutes()
  ).padStart(2, '0')}:${String(currentTime.getSeconds()).padStart(2, '0')}`;

  const navItems = [
    {
      id: 'schedules' as const,
      label: 'Jadwal KA Feeder',
      icon: Train,
      isActive: adminSubView === 'schedules' && adminSection === 'schedules',
      onClick: () => {
        navigateTo('admin', 'schedules');
        setAdminSection('schedules');
        setIsSidebarOpen(false);
      },
    },
    {
      id: 'audio' as const,
      label: 'Audio & Mixer TOA',
      icon: Volume2,
      isActive: adminSubView === 'schedules' && adminSection === 'audio',
      onClick: () => {
        navigateTo('admin', 'schedules');
        setAdminSection('audio');
        setIsSidebarOpen(false);
      },
    },
    {
      id: 'simulate' as const,
      label: 'Live Tracking Kereta',
      icon: Radio,
      isActive: adminSubView === 'simulate',
      onClick: () => {
        navigateTo('admin', 'simulate');
        setIsSidebarOpen(false);
      },
    },
  ];

  const currentPageTitle =
    adminSubView === 'simulate'
      ? 'Live Tracking Kereta'
      : adminSection === 'audio'
      ? 'Audio & Mixer TOA'
      : 'Jadwal KA Feeder';

  const currentPageDescription =
    adminSubView === 'simulate'
      ? 'Monitoring live pergerakan kereta koridor Bandung – Cimahi – Padalarang.'
      : adminSection === 'audio'
      ? 'Pengaturan audio universal, master volume, peredam akhiran, animasi gate, dan meter dBFS.'
      : 'Atur jadwal KA Feeder & Whoosh, status delay, dan kelola file MP3 pengumuman.';

  const activeSoundAccountLabel =
    appSettings?.soundAccountName || 'Akun Utama (Default)';

  const staffName =
    appSettings?.soundAccountName ||
    currentUser?.displayName ||
    (currentUser?.isAnonymous ? 'Petugas Demo' : currentUser?.email) ||
    'Petugas Stasiun';

  return (
    <div
      className={`min-h-screen flex flex-col justify-start transition-colors duration-200 ${
        activeTab === 'admin'
          ? 'bg-slate-50 text-slate-900 selection:bg-blue-600 selection:text-white'
          : theme === 'light'
          ? 'bg-slate-100 text-slate-800 selection:bg-red-600 selection:text-white'
          : 'bg-[#070e1f] text-slate-100 selection:bg-blue-600 selection:text-white'
      }`}
    >
      {activeTab === 'pids' ? (
        <>
          {/* TAB 1: DISPLAY PIDS - full-bleed, untouched */}
          <main className="flex-1">
            <div className="w-full">
              <div className="text-2xl sm:text-3xl lg:text-4xl">
                <ScheduleTable
                  computedList={computedSchedules}
                  currentTime={currentTime}
                  onClockClick={handleOpenAdminTab}
                  isDbConnected={isDbConnected}
                  theme={theme}
                  onToggleTheme={toggleTheme}
                  externalGateAnimation={activeGateAnimation}
                  onExternalGateAnimationComplete={() => setActiveGateAnimation(null)}
                  gateAnimationEnabled={gateAnimationEnabled}
                  onToggleGateAnimation={handleToggleGateAnimation}
                />
              </div>
            </div>
          </main>

          {/* Discrete Corner Toggle Button for Admin Access (TV Display Mode) */}
          <div className="fixed bottom-3 right-3 z-30 opacity-40 hover:opacity-100 transition-opacity">
            <button
              onClick={handleOpenAdminTab}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold shadow-lg backdrop-blur-sm transition-all cursor-pointer ${
                theme === 'light'
                  ? 'bg-white/90 hover:bg-red-50 border-red-300 text-red-700 hover:text-red-900'
                  : 'bg-[#071329]/80 hover:bg-blue-900/90 border-blue-800/60 hover:border-cyan-400 text-blue-300 hover:text-white'
              }`}
              title={`Akses Konfigurasi Petugas · Profil Sound: ${activeSoundAccountLabel}`}
            >
              <Shield className={`w-3.5 h-3.5 ${theme === 'light' ? 'text-red-600' : 'text-cyan-400'}`} />
              <span className="hidden sm:inline">Akses Petugas</span>
              {currentUser && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Terotentikasi"></span>
              )}
            </button>
          </div>
        </>
      ) : !currentUser ? (
        <main className="flex-1 p-4 sm:p-6 flex items-center justify-center bg-slate-100">
          <div className="max-w-md w-full mx-auto">
            <LoginPage
              onSuccess={() => {
                try {
                  const saved = localStorage.getItem('feeder_staff_auth');
                  if (saved) setCurrentUser(JSON.parse(saved));
                } catch (e) {
                  // handled by auth listener
                }
              }}
              onCancel={() => navigateTo('pids')}
            />
          </div>
        </main>
      ) : (
        /* TAB 2: ADMIN DASHBOARD SHELL WITH WHITE SIDEBAR NAVIGATION */
        <div className="min-h-screen flex bg-slate-50 text-slate-900">
          {/* Desktop Fixed Left Sidebar (Pure White) */}
          <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-white border-r border-slate-200 z-30">
            {/* Sidebar Brand */}
            <div className="h-16 px-5 border-b border-slate-200 flex items-center gap-3 flex-shrink-0">
              <div className="w-9 h-9 rounded-xl bg-blue-600 flex items-center justify-center text-white shadow-xs flex-shrink-0">
                <Train className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="font-extrabold text-sm text-slate-900 tracking-tight truncate">
                  PIDS KA Feeder
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  Panel Operasional Stasiun
                </div>
              </div>
            </div>

            {/* Sidebar Navigation */}
            <nav className="flex-1 px-3 py-5 space-y-1.5 overflow-y-auto" aria-label="Menu Dashboard Admin">
              <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Navigasi Utama
              </div>
              {navItems.map((nav) => {
                const Icon = nav.icon;
                return (
                  <button
                    key={nav.id}
                    type="button"
                    onClick={nav.onClick}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      nav.isActive
                        ? 'bg-blue-50 text-blue-700 border border-blue-200/80 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100/80 border border-transparent'
                    }`}
                  >
                    <Icon className={`w-4 h-4 flex-shrink-0 ${nav.isActive ? 'text-blue-600' : 'text-slate-400'}`} />
                    <span className="truncate">{nav.label}</span>
                  </button>
                );
              })}

              <div className="pt-4 mt-4 border-t border-slate-200">
                <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Layar Publik
                </div>
                <button
                  type="button"
                  onClick={() => navigateTo('pids')}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-100/80 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Monitor className="w-4 h-4 flex-shrink-0 text-slate-400" />
                  <span className="truncate">Layar TV PIDS</span>
                </button>
              </div>
            </nav>

            {/* Sidebar Footer: Staff Info & DB Status */}
            <div className="p-4 border-t border-slate-200 space-y-3 bg-white flex-shrink-0">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 text-slate-600 font-medium">
                  <Database className={`w-3.5 h-3.5 ${isDbConnected ? 'text-emerald-600' : 'text-slate-400'}`} />
                  <span>{isDbConnected ? 'Database Terhubung' : 'Mode Offline'}</span>
                </span>
                <span className={`w-2 h-2 rounded-full ${isDbConnected ? 'bg-emerald-500' : 'bg-slate-300'}`} />
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-600 flex-shrink-0">
                    <UserCheck className="w-4 h-4 text-blue-600" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 truncate">{staffName}</div>
                    <div className="text-[10px] text-slate-500 truncate">
                      {appSettings?.soundAccountHardware || 'Profil Sound Aktif'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="p-2 rounded-lg text-slate-500 hover:text-rose-700 hover:bg-rose-50 border border-transparent hover:border-rose-200 transition-colors cursor-pointer"
                  title="Keluar dari akun petugas"
                  aria-label="Keluar"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            </div>
          </aside>

          {/* Mobile Drawer Sidebar */}
          {isSidebarOpen && (
            <div className="fixed inset-0 z-50 lg:hidden flex">
              <div
                className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs"
                onClick={() => setIsSidebarOpen(false)}
              />
              <aside className="relative w-72 max-w-[85vw] bg-white border-r border-slate-200 h-full flex flex-col z-10 shadow-2xl">
                <div className="h-16 px-4 border-b border-slate-200 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-xl bg-blue-600 flex items-center justify-center text-white">
                      <Train className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-extrabold text-sm text-slate-900 truncate">PIDS KA Feeder</div>
                      <div className="text-[11px] text-slate-500 truncate">Panel Operasional</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsSidebarOpen(false)}
                    className="p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                    aria-label="Tutup menu"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <nav className="flex-1 p-3 space-y-1.5 overflow-y-auto">
                  {navItems.map((nav) => {
                    const Icon = nav.icon;
                    return (
                      <button
                        key={nav.id}
                        type="button"
                        onClick={nav.onClick}
                        className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                          nav.isActive
                            ? 'bg-blue-50 text-blue-700 border border-blue-200'
                            : 'text-slate-700 hover:bg-slate-100 border border-transparent'
                        }`}
                      >
                        <Icon className={`w-4 h-4 ${nav.isActive ? 'text-blue-600' : 'text-slate-400'}`} />
                        <span>{nav.label}</span>
                      </button>
                    );
                  })}

                  <div className="pt-3 mt-3 border-t border-slate-200">
                    <button
                      type="button"
                      onClick={() => {
                        setIsSidebarOpen(false);
                        navigateTo('pids');
                      }}
                      className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      <Monitor className="w-4 h-4 text-slate-400" />
                      <span>Layar TV PIDS</span>
                    </button>
                  </div>
                </nav>

                <div className="p-4 border-t border-slate-200 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 truncate">{staffName}</div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {appSettings?.soundAccountHardware || (isDbConnected ? 'Database Terhubung' : 'Mode Offline')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="px-3 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Keluar</span>
                  </button>
                </div>
              </aside>
            </div>
          )}

          {/* Main Admin Workspace Column */}
          <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
            {/* Contextual White Top Bar */}
            <header className="h-16 bg-white/95 backdrop-blur-md border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setIsSidebarOpen(true)}
                  className="lg:hidden p-2 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-100 cursor-pointer flex-shrink-0"
                  aria-label="Buka menu navigasi"
                >
                  <Menu className="w-5 h-5" />
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-400 font-medium hidden sm:inline">Admin</span>
                    <span className="text-xs text-slate-300 hidden sm:inline">/</span>
                    <h1 className="text-base sm:text-lg font-extrabold text-slate-900 truncate">
                      {currentPageTitle}
                    </h1>
                  </div>
                  <p className="text-xs text-slate-500 truncate hidden md:block">
                    {currentPageDescription}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 sm:gap-3 flex-shrink-0">
                <div className="hidden sm:flex items-center gap-2 text-xs text-slate-600 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-xl font-mono-tabular">
                  <span className="font-bold text-slate-900">{formattedAdminTime} WIB</span>
                  <span className="text-slate-300">·</span>
                  <span>{activeTrainCount} KA Aktif</span>
                </div>

                <button
                  type="button"
                  onClick={() => navigateTo('pids')}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white shadow-2xs transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Monitor className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">TV Display</span>
                  <span className="sm:hidden">TV</span>
                </button>
              </div>
            </header>

            {/* Admin Content Area */}
            <main className="flex-1 p-4 sm:p-6 lg:p-8">
              <div className="max-w-[1440px] w-full mx-auto">
                {adminSubView === 'simulate' ? (
                  <TrainSimulationView
                    schedules={schedules}
                    initialScheduleId={simulateScheduleId}
                    onBackToDashboard={() => {
                      navigateTo('admin', 'schedules');
                      setAdminSection('schedules');
                    }}
                  />
                ) : (
                  <AdminScheduleDashboard
                    schedules={schedules}
                    onOpenSimulate={(scheduleId) => navigateTo('admin', 'simulate', scheduleId)}
                    gateAnimationEnabled={gateAnimationEnabled}
                    onToggleGateAnimation={handleToggleGateAnimation}
                    activeSection={adminSection}
                    onChangeSection={setAdminSection}
                    broadcastPresence={broadcastPresence}
                    isBroadcastConnected={isBroadcastConnected}
                    activeBroadcastCommand={activeBroadcastCommand}
                    onSoundAccountChanged={(account) => {
                      setCurrentUser((prev) => {
                        if (!prev) return prev;
                        return {
                          ...prev,
                          displayName: account.name,
                          soundAccountId: account.id,
                          soundAccountHardware: account.hardwareLabel || '',
                        } as StationStaffUser;
                      });
                    }}
                  />
                )}
              </div>
            </main>
          </div>
        </div>
      )}

      {/* Floating Audio Announcement Toast with Replay & Info - Hanya ditampilkan di halaman Admin saja, tidak di layar tabel PIDS */}
      {activeTab === 'admin' && (
        <AudioNotificationToast
          alert={activeToastAlert}
          onDismiss={() => setActiveToastAlert(null)}
          onReplayAudio={handleReplayToastAlert}
        />
      )}
    </div>
  );
}
