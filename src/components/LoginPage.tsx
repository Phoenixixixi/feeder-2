import React, { useState } from 'react';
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
} from 'lucide-react';

interface LoginPageProps {
  onSuccess: () => void;
  onCancel: () => void;
}

// Master PIN petugas stasiun
const VALID_PIN = '121234';

export const LoginPage: React.FC<LoginPageProps> = ({ onSuccess, onCancel }) => {
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSuccess, setIsSuccess] = useState(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const cleanPin = pin.trim();

    if (!cleanPin) {
      setErrorMsg('Silakan masukkan PIN petugas.');
      return;
    }

    if (cleanPin === VALID_PIN) {
      setIsSuccess(true);
      const staffUser = {
        uid: `staff-${Date.now()}`,
        email: 'petugas@stasiunbandung.id',
        displayName: 'Petugas Stasiun (PIN: 121234)',
        role: 'staff' as const,
        isOwner: true,
        isAnonymous: false,
        isStaffPin: true,
      };
      localStorage.setItem('feeder_staff_auth', JSON.stringify(staffUser));

      setTimeout(() => {
        onSuccess();
      }, 400);
    } else {
      setErrorMsg('PIN salah. Masukkan PIN petugas yang benar.');
      setPin('');
    }
  };

  const handleQuickKey = (num: string) => {
    if (pin.length < 6) {
      setPin((prev) => prev + num);
      setErrorMsg('');
    }
  };

  const handleClear = () => {
    setPin('');
    setErrorMsg('');
  };

  const handleDelete = () => {
    setPin((prev) => prev.slice(0, -1));
    setErrorMsg('');
  };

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
        <div className="text-center mb-6">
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
            Masukkan PIN 6 digit untuk mengelola jadwal dan audio stasiun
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
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <span className="font-semibold">PIN terverifikasi! Membuka panel...</span>
          </div>
        )}

        {/* PIN Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-2 flex items-center justify-between">
              <span>Kode PIN Petugas</span>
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
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, '');
                  setPin(val);
                  setErrorMsg('');
                }}
                placeholder="Masukkan PIN (6 Digit)"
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
            disabled={pin.length === 0 || isSuccess}
            className="w-full py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm shadow-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <Lock className="w-4 h-4" />
            <span>Masuk Dashboard Admin</span>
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
