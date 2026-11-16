import React, { useState } from 'react';
import {
  X,
  Train,
  Clock,
  Save,
  AlertTriangle,
} from 'lucide-react';
import { FeederSchedule, addMinutesToTime, calculateDurationMinutes } from '../data/scheduleData';
import { createSchedule, updateSchedule } from '../services/scheduleService';

interface ScheduleFormModalProps {
  initialData?: FeederSchedule | null;
  onClose: () => void;
  onSaved: () => void;
}

export const ScheduleFormModal: React.FC<ScheduleFormModalProps> = ({
  initialData,
  onClose,
  onSaved,
}) => {
  const isEditing = Boolean(initialData);

  const [whooshTrainNo, setWhooshTrainNo] = useState(initialData?.whooshTrainNo || 'G1004');
  const [feederTrainNo, setFeederTrainNo] = useState(
    initialData?.feederTrainNo || (initialData?.whooshTrainNo ? `Feeder ${initialData.whooshTrainNo}` : 'Feeder G1004')
  );
  const [departureTime, setDepartureTime] = useState(initialData?.departureTime || '05:46');
  const [whooshDepartureTime, setWhooshDepartureTime] = useState(
    initialData?.whooshDepartureTime || '06:23'
  );
  const [isActive, setIsActive] = useState(initialData?.isActive !== false);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  // Auto calculate arrival time (departure + 18 mins)
  const computedArrivalTime = addMinutesToTime(departureTime, 18);
  const computedTransit = calculateDurationMinutes(computedArrivalTime, whooshDepartureTime);

  const handleWhooshNoChange = (val: string) => {
    setWhooshTrainNo(val);
    if (!isEditing) {
      setFeederTrainNo(`Feeder ${val}`);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whooshTrainNo || !departureTime || !whooshDepartureTime) {
      setErrorMessage('Harap isi semua kolom.');
      return;
    }

    setSaving(true);
    setErrorMessage('');

    try {
      if (isEditing && initialData) {
        await updateSchedule(initialData.id, {
          whooshTrainNo,
          feederTrainNo,
          departureTime,
          whooshDepartureTime,
          isActive,
        });
      } else {
        await createSchedule({
          whooshTrainNo,
          feederTrainNo,
          departureTime,
          whooshDepartureTime,
          origin: 'Bandung',
          destination: 'Padalarang',
          whooshDestination: 'Halim (Jakarta)',
          transitDurationMin: computedTransit,
          isActive,
        });
      }

      onSaved();
      onClose();
    } catch (err: any) {
      console.error('Error saving schedule:', err);
      setErrorMessage('Gagal menyimpan jadwal: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white border border-slate-200 rounded-2xl max-w-lg w-full p-6 shadow-xl relative text-slate-900">
        
        {/* Header */}
        <div className="flex items-start justify-between border-b border-slate-100 pb-4 mb-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center">
              <Train className="w-5 h-5 text-blue-600" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-slate-900">
                {isEditing ? 'Ubah Data Jadwal KA' : 'Tambah Jadwal KA Feeder Baru'}
              </h3>
              <p className="text-xs text-slate-500">
                Stasiun Bandung ➔ Stasiun Padalarang (Whoosh)
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 p-1.5 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {errorMessage && (
          <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 text-rose-600 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                No. Kereta Whoosh
              </label>
              <input
                type="text"
                required
                value={whooshTrainNo}
                onChange={(e) => handleWhooshNoChange(e.target.value.toUpperCase())}
                placeholder="G1004"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2 text-sm text-slate-900 font-mono-tabular uppercase focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Nama/No. KA Feeder
              </label>
              <input
                type="text"
                required
                value={feederTrainNo}
                onChange={(e) => setFeederTrainNo(e.target.value)}
                placeholder="Feeder G1004"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2 text-sm text-slate-900 font-mono-tabular focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Berangkat dari Bandung (WIB)
              </label>
              <div className="relative">
                <Clock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  pattern="[0-2][0-9]:[0-5][0-9]"
                  value={departureTime}
                  onChange={(e) => setDepartureTime(e.target.value)}
                  placeholder="05:46"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3.5 py-2 text-sm text-slate-900 font-mono-tabular focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                />
              </div>
              <span className="text-[11px] text-slate-500 mt-1 block">Format: HH:mm (cth: 05:46)</span>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Waktu Keberangkatan Whoosh (WIB)
              </label>
              <div className="relative">
                <Clock className="w-4 h-4 text-blue-600 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  pattern="[0-2][0-9]:[0-5][0-9]"
                  value={whooshDepartureTime}
                  onChange={(e) => setWhooshDepartureTime(e.target.value)}
                  placeholder="06:23"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3.5 py-2 text-sm text-blue-700 font-mono-tabular font-bold focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                />
              </div>
              <span className="text-[11px] text-slate-500 mt-1 block">Di Stasiun Padalarang ke Halim</span>
            </div>
          </div>

          {/* Auto-computed info preview */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 flex items-center justify-between text-xs">
            <div>
              <div className="text-slate-500">Tiba di Padalarang (+18 mnt):</div>
              <div className="font-mono-tabular text-slate-900 font-bold text-sm mt-0.5">
                {computedArrivalTime} WIB
              </div>
            </div>
            <div>
              <div className="text-slate-500">Waktu Transit:</div>
              <div className="font-mono-tabular text-blue-700 font-bold text-sm mt-0.5">
                {computedTransit} Menit
              </div>
            </div>
          </div>

          {/* Active Schedule Toggle */}
          <div className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-xl p-3.5">
            <div>
              <div className="text-xs font-bold text-slate-900">Status Jadwal Aktif</div>
              <div className="text-[11px] text-slate-500">
                Tampilkan jadwal ini di layar publik display stasiun
              </div>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={isActive}
                onChange={(e) => setIsActive(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600"></div>
            </label>
          </div>

          {/* Buttons */}
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 transition-colors cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition-colors disabled:opacity-50 flex items-center gap-2 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>{saving ? 'Menyimpan...' : isEditing ? 'Simpan Perubahan' : 'Tambahkan Jadwal'}</span>
            </button>
          </div>
        </form>

      </div>
    </div>
  );
};
