import React from 'react';
import {
  Volume2,
  AlertTriangle,
  DoorOpen,
  Clock,
  X,
  Play,
} from 'lucide-react';
import { ComputedTrainInfo } from '../utils/scheduleRules';

export type AlertPhase = 'PRE_OPEN' | 'GATE_OPENED' | 'CLOSING_SOON' | 'CUSTOM_MP3';

export interface ActiveAlertInfo {
  train: ComputedTrainInfo;
  type: AlertPhase;
  customLabel?: string;
  customAudioUrl?: string;
  customAudioEnUrl?: string;
}

interface AudioNotificationToastProps {
  alert: ActiveAlertInfo | null;
  onDismiss: () => void;
  onReplayAudio: () => void;
}

export const AudioNotificationToast: React.FC<AudioNotificationToastProps> = ({
  alert,
  onDismiss,
  onReplayAudio,
}) => {
  if (!alert) return null;

  const { train, type, customLabel } = alert;

  // Configuration based on alert phase
  let badgeLabel = 'Peringatan Batas Akhir';
  let badgeColor = 'text-amber-700';
  let cardBorder = 'border-amber-300';
  let iconBg = 'bg-amber-50 text-amber-700 border-amber-200';
  let title = `Panggilan Terakhir: KA Feeder ${train.schedule.whooshTrainNo}`;
  let description = `Gate keberangkatan akan ditutup dalam ${Math.max(1, train.minutesUntilCloseGate)} menit (pukul ${train.closeGateTime} WIB). Silakan segera menuju gate keberangkatan.`;
  let btnColor = 'bg-amber-600 hover:bg-amber-700 text-white';
  let icon = <AlertTriangle className="w-5 h-5" />;

  if (type === 'PRE_OPEN') {
    badgeLabel = 'Persiapan Gate In (2 Menit)';
    badgeColor = 'text-blue-700';
    cardBorder = 'border-blue-300';
    iconBg = 'bg-blue-50 text-blue-700 border-blue-200';
    title = `Gate In Dibuka 2 Menit Lagi: KA Feeder ${train.schedule.whooshTrainNo}`;
    description = `Pemeriksaan tiket dibuka pukul ${train.checkingStartTime} WIB (keberangkatan ${train.departureTime} WIB). Mohon persiapkan tiket fisik atau e-ticket Anda.`;
    btnColor = 'bg-blue-600 hover:bg-blue-700 text-white';
    icon = <Clock className="w-5 h-5" />;
  } else if (type === 'GATE_OPENED') {
    badgeLabel = 'Gate In Resmi Dibuka';
    badgeColor = 'text-emerald-700';
    cardBorder = 'border-emerald-300';
    iconBg = 'bg-emerald-50 text-emerald-700 border-emerald-200';
    title = `Gate In Dibuka: KA Feeder ${train.schedule.whooshTrainNo}`;
    description = `Pemeriksaan tiket dan boarding gate in kini telah dibuka. Para penumpang dipersilakan masuk melalui pintu gate dan menuju peron.`;
    btnColor = 'bg-emerald-600 hover:bg-emerald-700 text-white';
    icon = <DoorOpen className="w-5 h-5" />;
  } else if (type === 'CUSTOM_MP3') {
    badgeLabel = 'Pengumuman MP3 Khusus';
    badgeColor = 'text-indigo-700';
    cardBorder = 'border-indigo-300';
    iconBg = 'bg-indigo-50 text-indigo-700 border-indigo-200';
    title = `${customLabel || 'Pengumuman MP3'}: KA Feeder ${train.schedule.whooshTrainNo}`;
    description = `Memutar rekaman audio MP3 khusus stasiun untuk jadwal keberangkatan ${train.departureTime} WIB.`;
    btnColor = 'bg-indigo-600 hover:bg-indigo-700 text-white';
    icon = <Volume2 className="w-5 h-5" />;
  }

  return (
    <aside
      aria-label="Notifikasi Pengumuman Suara Stasiun"
      className="fixed bottom-5 right-5 z-50 max-w-md w-full px-4 animate-slideUp"
    >
      <div className={`bg-white border ${cardBorder} rounded-xl p-4 shadow-xl text-slate-900 relative`}>
        <div className="flex items-start gap-3">
          <div className={`p-2.5 rounded-lg border ${iconBg} flex-shrink-0`}>
            {icon}
          </div>

          <div className="flex-1 pr-5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <span className={`font-bold ${badgeColor}`}>
                {badgeLabel}
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span className="flex items-center gap-1 text-slate-500">
                <Volume2 className="w-3.5 h-3.5 text-blue-600" />
                {Boolean(
                  alert.customAudioUrl ||
                  alert.customAudioEnUrl ||
                  train.schedule.audioUrl ||
                  train.schedule.audioPreOpenUrl ||
                  train.schedule.audioGateOpenUrl ||
                  train.schedule.audioClosingUrl
                )
                  ? (alert.customAudioEnUrl || train.schedule.audioPreOpenEnUrl || train.schedule.audioGateOpenEnUrl || train.schedule.audioClosingEnUrl || train.schedule.audioEnUrl)
                    ? 'MP3 Bilingual (ID + EN)'
                    : 'MP3 Rekaman Petugas'
                  : 'Suara Sistem'}
              </span>
            </div>

            <h4 className="text-sm font-bold text-slate-900 mt-1">
              {title}
            </h4>

            <p className="text-xs text-slate-600 mt-1 leading-relaxed">
              {description}
            </p>

            <div className="flex items-center gap-2 mt-3">
              <button
                onClick={onReplayAudio}
                className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg ${btnColor} transition-colors cursor-pointer`}
              >
                <Play className="w-3.5 h-3.5 fill-white" />
                Putar Ulang Pengumuman
              </button>
              <button
                onClick={onDismiss}
                className="text-xs text-slate-600 hover:text-slate-900 font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                Tutup
              </button>
            </div>
          </div>

          <button
            onClick={onDismiss}
            className="text-slate-400 hover:text-slate-700 p-1 rounded-lg hover:bg-slate-100 absolute top-3 right-3 cursor-pointer"
            title="Tutup Notifikasi"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
};
