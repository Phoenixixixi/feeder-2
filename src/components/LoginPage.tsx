import React, { useEffect, useState } from 'react';
import {
  Lock,
  Train,
  ArrowLeft,
  AlertCircle,
  Key,
  ShieldCheck,
  Eye,
  EyeOff,
  CheckCircle2,
  Laptop,
  Loader2,
} from 'lucide-react';
import {
  SoundConfigAccount,
  fetchSoundAccounts,
  getActiveSoundAccountId,
  loginSoundAccount,
  setActiveSoundAccountId,
} from '../services/scheduleService';

interface LoginPageProps {
  onSuccess: () => void;
  onCancel: () => void;
}

// Fallback PIN jika server sementara tidak terjangkau
const FALLBACK_DEFAULT_PIN = '121234';

export const LoginPage: React.FC<LoginPageProps> = ({ onSuccess, onCancel }) => {
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [matchedAccountName, setMatchedAccountName] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<SoundConfigAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');

  useEffect(() => {
    let active = true;
    fetchSoundAccounts()
      .then((list) => {
        if (!active) return;
        setAccounts(list);
        const currentStored = getActiveSoundAccountId();
        if (list.length > 1 && list.some((a) => a.id === currentStored)) {
          setSelectedAccountId(currentStored);
        }
      })
      .catch(() => {
        // Keep PIN login functional even if account list couldn't load
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const cleanPin = pin.trim();

    if (!cleanPin) {
      setErrorMsg('Silakan masukkan PIN akun konfigurasi.');
      return;
    }

    setIsSubmitting(true);
    try {
      let account: SoundConfigAccount;
      try {
        account = await loginSoundAccount(cleanPin, selectedAccountId || undefined);
      } catch (err: any) {
        const msg = String(err?.message || '');
        const isNetworkError =
          msg.includes('Failed to fetch') || msg.includes('NetworkError');
        if (isNetworkError && cleanPin === FALLBACK_DEFAULT_PIN) {
          account = {
            id: 'default',
            name: 'Akun Utama (Default)',
            hardwareLabel: 'Perangkat Utama / Default TOA',
            isDefault: true,
            pinLength: 6,
            soundConfig: {
              masterVolume: 0.35,
              chimeVolumePercent: 20,
              tailDuckingEnabled: true,
              tailDuckingPercent: 10,
              tailDuckingSeconds: 6,
              segmentDuckingRules: [],
            },
          };
        } else {
          throw err;
        }
      }

      await setActiveSoundAccountId(account.id).catch(() => {});

      setMatchedAccountName(account.name);
      const staffUser = {
        uid: `staff-${account.id}-${Date.now()}`,
        email: 'petugas@stasiunbandung.id',
        displayName: account.name,
        soundAccountId: account.id,
        soundAccountHardware: account.hardwareLabel || '',
        role: 'staff' as const,
        isOwner: true,
        isAnonymous: false,
        isStaffPin: true,
      };
      localStorage.setItem('feeder_staff_auth', JSON.stringify(staffUser));

      setTimeout(() => {
        onSuccess();
      }, 350);
    } catch (err: any) {
      setErrorMsg(err?.message || 'PIN salah. Masukkan PIN petugas yang benar.');
      setPin('');
      setIsSubmitting(false);
    }
  };

  const handleQuickKey = (num: string) => {
    if (pin.length < 6 && !isSubmitting) {
      setPin((prev) => prev + num);
      setErrorMsg('');
    }
  };

  const handleClear = () => {
    if (isSubmitting) return;
    setPin('');
    setErrorMsg('');
  };

  const handleDelete = () => {
    if (isSubmitting) return;
    setPin((prev) => prev.slice(0, -1));
    setErrorMsg('');
  };

  const isSuccess = Boolean(matchedAccountName);

  return (
    <div className="fixed inset-0 z-50 bg-slate-100/95 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-6 sm:p-7 shadow-xl relative text-slate-900 my-6">
        {/* Close/Back Button */}
        <button
          onClick={onCancel}
          className="absolute top-4 right-4 p-2 text-slate-500 hover:text-slate-900 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 transition-colors cursor-pointer"
          title="Kembali ke Layar Display PIDS"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>

        {/* Brand Header */}
        <div className="text-center mb-5">
          <div className="w-12 h-12 mx-auto rounded-xl bg-blue-600 flex items-center justify-center shadow-sm mb-3">
            <Train className="w-6 h-6 text-white" />
          </div>
          <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-blue-700 mb-1">
            <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
            <span>Portal Petugas Operasional</span>
          </div>
          <h2 className="text-xl font-bold text-slate-900">
            Akses Masuk PIN Petugas
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Masukkan PIN akun perangkat untuk menerapkan konfigurasi sound yang sesuai
          </p>
        </div>

        {/* Error Notification */}
        {errorMsg && (
          <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0 text-rose-600" />
            <span className="font-semibold">{errorMsg}</span>
          </div>
        )}

        {/* Success Notification */}
        {isSuccess && (
          <div className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
            <span className="font-semibold">
              Terverifikasi ({matchedAccountName})! Memuat konfigurasi sound...
            </span>
          </div>
        )}

        {/* PIN Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Optional Account Selector when multiple sound config accounts exist */}
          {accounts.length > 1 && (
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5 flex items-center gap-1.5">
                <Laptop className="w-3.5 h-3.5 text-slate-500" />
                <span>Akun Konfigurasi Sound / Hardware</span>
              </label>
              <select
                value={selectedAccountId}
                onChange={(e) => {
                  setSelectedAccountId(e.target.value);
                  setErrorMsg('');
                }}
                disabled={isSubmitting}
                className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3 py-2.5 text-xs font-semibold text-slate-900 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
              >
                <option value="">Otomatis deteksi dari PIN</option>
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name}
                    {acc.hardwareLabel ? ` — ${acc.hardwareLabel}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-2 flex items-center justify-between">
              <span>Kode PIN Akun</span>
              <span className="text-xs text-slate-500 font-mono-tabular">
                {pin.length}/6 Digit
              </span>
            </label>

            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                <Key className="w-4 h-4" />
              </div>
              <input
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={pin}
                autoFocus
                disabled={isSubmitting}
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, '');
                  setPin(val);
                  setErrorMsg('');
                }}
                placeholder="Masukkan PIN (4–6 Digit)"
                className="w-full bg-slate-50 border border-slate-300 rounded-xl pl-10 pr-11 py-3 text-center text-xl font-mono-tabular tracking-[0.35em] text-slate-900 placeholder:text-slate-400 placeholder:text-sm placeholder:tracking-normal focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPin(!showPin)}
                className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-slate-400 hover:text-slate-700 cursor-pointer"
                title={showPin ? 'Sembunyikan PIN' : 'Tampilkan PIN'}
              >
                {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Quick On-Screen Number Keypad for Touchscreens */}
          <div className="grid grid-cols-3 gap-2 pt-1">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => handleQuickKey(digit)}
                className="py-2.5 rounded-xl bg-slate-50 hover:bg-blue-50 border border-slate-200 hover:border-blue-300 active:scale-95 text-lg font-bold font-mono-tabular text-slate-900 transition-all cursor-pointer"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              onClick={handleClear}
              className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 active:scale-95 text-xs font-semibold text-slate-700 transition-all cursor-pointer"
            >
              Hapus
            </button>
            <button
              type="button"
              onClick={() => handleQuickKey('0')}
              className="py-2.5 rounded-xl bg-slate-50 hover:bg-blue-50 border border-slate-200 hover:border-blue-300 active:scale-95 text-lg font-bold font-mono-tabular text-slate-900 transition-all cursor-pointer"
            >
              0
            </button>
            <button
              type="button"
              onClick={handleDelete}
              className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 active:scale-95 text-xs font-semibold text-slate-700 transition-all cursor-pointer"
            >
              ⌫
            </button>
          </div>

          {/* Submit Button */}
          <button
            type="submit"
            disabled={pin.length < 4 || isSubmitting || isSuccess}
            className="w-full py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm shadow-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Lock className="w-4 h-4" />}
            <span>{isSubmitting ? 'Memverifikasi PIN...' : 'Masuk Dashboard Admin'}</span>
          </button>
        </form>

        {/* Footer Actions */}
        <div className="mt-5 pt-3.5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <span>PIDS Stasiun Bandung · KA Feeder</span>

          <button
            type="button"
            onClick={onCancel}
            className="hover:text-slate-900 font-semibold transition-colors cursor-pointer"
          >
            Batal / Kembali
          </button>
        </div>
      </div>
    </div>
  );
};

