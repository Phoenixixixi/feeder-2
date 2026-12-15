import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Edit2,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  Loader2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  AppSettings,
  SoundConfigAccount,
  createSoundAccount,
  deleteSoundAccount,
  fetchSoundAccounts,
  getActiveSoundAccountId,
  setActiveSoundAccountId,
  updateSoundAccount,
} from '../services/scheduleService';

interface AdminSoundAccountsPanelProps {
  appSettings: AppSettings | null;
  onAccountSwitched?: (account: SoundConfigAccount) => void;
}

type FormMode = 'closed' | 'create' | 'edit';

export const AdminSoundAccountsPanel: React.FC<AdminSoundAccountsPanelProps> = ({
  appSettings,
  onAccountSwitched,
}) => {
  const [accounts, setAccounts] = useState<SoundConfigAccount[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [feedbackMsg, setFeedbackMsg] = useState<string>('');

  // Form state
  const [formMode, setFormMode] = useState<FormMode>('closed');
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState<string>('');
  const [hardwareInput, setHardwareInput] = useState<string>('');
  const [pinInput, setPinInput] = useState<string>('');
  const [showPin, setShowPin] = useState<boolean>(false);
  const [copyFromAccountId, setCopyFromAccountId] = useState<string>('');
  const [activateOnCreate, setActivateOnCreate] = useState<boolean>(true);

  const activeAccountId = appSettings?.soundAccountId || getActiveSoundAccountId();

  const loadAccounts = useCallback(async () => {
    try {
      const list = await fetchSoundAccounts();
      setAccounts(list);
      setErrorMsg('');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal memuat daftar akun konfigurasi sound.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts, appSettings?.updatedAt, appSettings?.soundAccountId]);

  const activeAccount =
    accounts.find((a) => a.id === activeAccountId) || accounts[0] || null;

  const openCreateForm = (sourceAccount?: SoundConfigAccount) => {
    setErrorMsg('');
    setFeedbackMsg('');
    setConfirmDeleteId(null);
    setFormMode('create');
    setEditingAccountId(null);
    setNameInput(sourceAccount ? `${sourceAccount.name} (Salinan)` : '');
    setHardwareInput(sourceAccount ? sourceAccount.hardwareLabel : '');
    setPinInput('');
    setShowPin(false);
    setCopyFromAccountId(sourceAccount ? sourceAccount.id : activeAccountId || 'default');
    setActivateOnCreate(true);
  };

  const openEditForm = (acc: SoundConfigAccount) => {
    setErrorMsg('');
    setFeedbackMsg('');
    setConfirmDeleteId(null);
    setFormMode('edit');
    setEditingAccountId(acc.id);
    setNameInput(acc.name);
    setHardwareInput(acc.hardwareLabel || '');
    setPinInput('');
    setShowPin(false);
    setCopyFromAccountId('');
  };

  const closeForm = () => {
    setFormMode('closed');
    setEditingAccountId(null);
    setPinInput('');
    setErrorMsg('');
  };

  const syncStaffAuthAccountMeta = (acc: SoundConfigAccount) => {
    try {
      const raw = localStorage.getItem('feeder_staff_auth');
      if (raw) {
        const parsed = JSON.parse(raw);
        localStorage.setItem(
          'feeder_staff_auth',
          JSON.stringify({
            ...parsed,
            displayName: acc.name,
            soundAccountId: acc.id,
            soundAccountHardware: acc.hardwareLabel || '',
          })
        );
      }
    } catch {
      // ignore
    }
  };

  const handleSwitchAccount = async (acc: SoundConfigAccount) => {
    if (acc.id === activeAccountId) return;
    setSwitchingId(acc.id);
    setErrorMsg('');
    setFeedbackMsg('');
    setConfirmDeleteId(null);
    try {
      await setActiveSoundAccountId(acc.id);
      syncStaffAuthAccountMeta(acc);
      onAccountSwitched?.(acc);
      setFeedbackMsg(`Perangkat ini sekarang memakai konfigurasi sound "${acc.name}".`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengganti akun konfigurasi sound.');
    } finally {
      setSwitchingId(null);
    }
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setFeedbackMsg('');

    const cleanName = nameInput.trim();
    const cleanHardware = hardwareInput.trim();
    const cleanPin = pinInput.replace(/\D/g, '');

    if (!cleanName) {
      setErrorMsg('Nama akun wajib diisi.');
      return;
    }

    if (formMode === 'create' && (cleanPin.length < 4 || cleanPin.length > 6)) {
      setErrorMsg('PIN login wajib 4 hingga 6 digit angka.');
      return;
    }

    if (formMode === 'edit' && cleanPin.length > 0 && (cleanPin.length < 4 || cleanPin.length > 6)) {
      setErrorMsg('PIN baru harus 4 hingga 6 digit angka (atau kosongkan jika tidak diubah).');
      return;
    }

    setSaving(true);
    try {
      if (formMode === 'create') {
        const created = await createSoundAccount({
          name: cleanName,
          hardwareLabel: cleanHardware,
          pin: cleanPin,
          ...(copyFromAccountId ? { copyFromAccountId } : {}),
        });
        await loadAccounts();
        if (activateOnCreate) {
          await setActiveSoundAccountId(created.id);
          syncStaffAuthAccountMeta(created);
          onAccountSwitched?.(created);
          setFeedbackMsg(`Akun "${created.name}" berhasil dibuat dan langsung diaktifkan di perangkat ini.`);
        } else {
          setFeedbackMsg(`Akun "${created.name}" berhasil ditambahkan.`);
        }
        closeForm();
      } else if (formMode === 'edit' && editingAccountId) {
        const updated = await updateSoundAccount(editingAccountId, {
          name: cleanName,
          hardwareLabel: cleanHardware,
          ...(cleanPin ? { pin: cleanPin } : {}),
        });
        if (updated.id === activeAccountId) {
          syncStaffAuthAccountMeta(updated);
          onAccountSwitched?.(updated);
        }
        await loadAccounts();
        setFeedbackMsg(`Perubahan akun "${updated.name}" berhasil disimpan.`);
        closeForm();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal menyimpan akun konfigurasi sound.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAccount = async (acc: SoundConfigAccount) => {
    if (acc.isDefault) return;
    setDeletingId(acc.id);
    setErrorMsg('');
    setFeedbackMsg('');
    try {
      const wasActive = acc.id === activeAccountId;
      await deleteSoundAccount(acc.id);
      const list = await fetchSoundAccounts();
      setAccounts(list);
      if (wasActive) {
        const fallback = list.find((a) => a.isDefault) || list[0];
        if (fallback) {
          syncStaffAuthAccountMeta(fallback);
          onAccountSwitched?.(fallback);
        }
      }
      setConfirmDeleteId(null);
      setFeedbackMsg(`Akun "${acc.name}" telah dihapus.`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal menghapus akun.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section
      aria-label="Akun Konfigurasi Sound per Perangkat"
      className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-11 h-11 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center flex-shrink-0">
            <Laptop className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
              Akun Konfigurasi Sound (Per Perangkat)
            </h3>
            <div className="text-xs text-slate-600 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>
                Aktif di perangkat ini:{' '}
                <strong className="text-slate-900">
                  {activeAccount?.name || appSettings?.soundAccountName || 'Akun Utama (Default)'}
                </strong>
              </span>
              {(activeAccount?.hardwareLabel || appSettings?.soundAccountHardware) && (
                <>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span className="text-slate-500">
                    {activeAccount?.hardwareLabel || appSettings?.soundAccountHardware}
                  </span>
                </>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-1 leading-relaxed max-w-3xl">
              Setiap akun memiliki PIN login sendiri serta menyimpan <strong className="text-slate-700">Master Volume, Chime, Redaman Akhiran, dan Redaman Segmen</strong> secara terpisah. Jadwal kereta dan file MP3 tetap sama untuk seluruh perangkat.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => (formMode === 'create' ? closeForm() : openCreateForm())}
          className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors inline-flex items-center gap-2 cursor-pointer shadow-xs whitespace-nowrap self-start shrink-0"
        >
          {formMode === 'create' ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          <span>{formMode === 'create' ? 'Tutup Form' : 'Tambah Akun Perangkat'}</span>
        </button>
      </div>

      {/* Inline Feedback / Error */}
      {errorMsg && (
        <div className="px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-center justify-between gap-2">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg('')}
            className="text-rose-500 hover:text-rose-800 cursor-pointer"
            aria-label="Tutup pesan error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {feedbackMsg && (
        <div className="px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium flex items-center justify-between gap-2">
          <span>{feedbackMsg}</span>
          <button
            type="button"
            onClick={() => setFeedbackMsg('')}
            className="text-emerald-600 hover:text-emerald-900 cursor-pointer"
            aria-label="Tutup notifikasi"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Inline Create / Edit Form */}
      {formMode !== 'closed' && (
        <form
          onSubmit={handleSubmitForm}
          className="pt-4 border-t border-slate-200 space-y-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-bold text-slate-900">
              {formMode === 'create'
                ? 'Buat Akun Konfigurasi Sound Baru'
                : 'Ubah Informasi & PIN Akun'}
            </h4>
            <button
              type="button"
              onClick={closeForm}
              className="text-xs font-semibold text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              Batal
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Nama Akun / Laptop
              </label>
              <input
                type="text"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="Misal: Lenovo Seri 2 (Cadangan)"
                maxLength={80}
                className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-300 text-xs text-slate-900 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Keterangan Hardware / Soundcard (Opsional)
              </label>
              <input
                type="text"
                value={hardwareInput}
                onChange={(e) => setHardwareInput(e.target.value)}
                placeholder="Misal: Lenovo IdeaPad · Realtek Jack 3.5mm"
                maxLength={120}
                className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-300 text-xs text-slate-900 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                {formMode === 'create' ? 'PIN Login (4–6 Digit)' : 'PIN Baru (Kosongkan jika tetap)'}
              </label>
              <div className="relative">
                <input
                  type={showPin ? 'text' : 'password'}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value.replace(/\D/g, ''))}
                  placeholder={formMode === 'create' ? 'Contoh: 222234' : 'Kosongkan jika tidak diubah'}
                  className="w-full pl-3 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono-tabular text-slate-900 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100"
                  required={formMode === 'create'}
                />
                <button
                  type="button"
                  onClick={() => setShowPin((v) => !v)}
                  className="absolute inset-y-0 right-0 pr-2.5 flex items-center text-slate-400 hover:text-slate-700 cursor-pointer"
                  aria-label={showPin ? 'Sembunyikan PIN' : 'Tampilkan PIN'}
                >
                  {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
          </div>

          {formMode === 'create' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <span className="font-semibold text-slate-600">Salin setting awal dari:</span>
                  <select
                    value={copyFromAccountId}
                    onChange={(e) => setCopyFromAccountId(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-medium text-slate-900 focus:outline-none focus:border-blue-600"
                  >
                    <option value="">Default bersih (80%)</option>
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({Math.round(acc.soundConfig.masterVolume * 100)}%)
                      </option>
                    ))}
                  </select>
                </label>

                <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={activateOnCreate}
                    onChange={(e) => setActivateOnCreate(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span>Langsung aktifkan di laptop ini</span>
                </label>
              </div>

              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Simpan Akun Baru</span>
              </button>
            </div>
          )}

          {formMode === 'edit' && (
            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Simpan Perubahan</span>
              </button>
            </div>
          )}
        </form>
      )}

      {/* Account List */}
      <div className="border-t border-slate-200 divide-y divide-slate-200">
        {loading ? (
          <div className="py-5 text-xs text-slate-500 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
            <span>Memuat daftar akun konfigurasi sound...</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="py-5 text-xs text-slate-500">Belum ada akun konfigurasi sound.</div>
        ) : (
          accounts.map((acc) => {
            const isActive = acc.id === activeAccountId;
            const cfg = acc.soundConfig;
            const enabledSegments = (cfg.segmentDuckingRules || []).filter((r) => r.enabled).length;
            const isConfirmingDelete = confirmDeleteId === acc.id;

            return (
              <div
                key={acc.id}
                className={`py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                  isActive ? 'bg-blue-50/40 -mx-4 sm:-mx-5 px-4 sm:px-5' : ''
                }`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-bold text-slate-900 truncate">{acc.name}</span>
                    {isActive && (
                      <>
                        <span aria-hidden="true" className="text-slate-300">
                          ·
                        </span>
                        <span className="text-xs font-bold text-blue-700">
                          Aktif di perangkat ini
                        </span>
                      </>
                    )}
                    {acc.isDefault && (
                      <>
                        <span aria-hidden="true" className="text-slate-300">
                          ·
                        </span>
                        <span className="text-xs text-slate-500">Bawaan</span>
                      </>
                    )}
                  </div>

                  <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-tabular">
                    {acc.hardwareLabel && (
                      <>
                        <span className="font-sans text-slate-600">{acc.hardwareLabel}</span>
                        <span aria-hidden="true" className="text-slate-300">
                          ·
                        </span>
                      </>
                    )}
                    <span>Master {Math.round(cfg.masterVolume * 100)}%</span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span>Chime {cfg.chimeVolumePercent}%</span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span>
                      Akhir{' '}
                      {cfg.tailDuckingEnabled
                        ? `${cfg.tailDuckingPercent}% (${cfg.tailDuckingSeconds} dtk)`
                        : 'Nonaktif'}
                    </span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span>{enabledSegments} segmen</span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span className="inline-flex items-center gap-1 font-sans">
                      <KeyRound className="w-3 h-3 text-slate-400" />
                      PIN {acc.pinLength} digit
                    </span>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-2 flex-wrap self-start lg:self-center shrink-0">
                  {isActive ? (
                    <span className="px-3 py-1.5 text-xs font-bold text-blue-700 inline-flex items-center gap-1.5">
                      <Check className="w-3.5 h-3.5" />
                      <span>Sedang Dipakai</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={switchingId === acc.id}
                      onClick={() => handleSwitchAccount(acc)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-blue-50 border border-blue-300 text-blue-700 text-xs font-bold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                    >
                      {switchingId === acc.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Check className="w-3.5 h-3.5" />
                      )}
                      <span>Aktifkan di Laptop Ini</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => openCreateForm(acc)}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    title="Buat akun baru dengan menyalin seluruh pengaturan sound akun ini"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Duplikat</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => openEditForm(acc)}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    title="Ubah nama, label hardware, atau PIN akun ini"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                    <span>Edit</span>
                  </button>

                  {!acc.isDefault &&
                    (isConfirmingDelete ? (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deletingId === acc.id}
                          onClick={() => handleDeleteAccount(acc)}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          {deletingId === acc.id ? 'Menghapus...' : 'Ya, Hapus'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold cursor-pointer"
                        >
                          Batal
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(acc.id)}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-rose-700 hover:bg-rose-50 border border-transparent hover:border-rose-200 transition-colors cursor-pointer"
                        title="Hapus akun konfigurasi sound ini"
                        aria-label={`Hapus akun ${acc.name}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    ))}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};
