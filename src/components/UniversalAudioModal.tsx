import React, { useState, useRef, useEffect } from 'react';
import {
  Upload,
  Mic,
  Square,
  Play,
  Pause,
  Trash2,
  CheckCircle,
  AlertTriangle,
  X,
  Volume2,
  FileAudio,
  Sparkles,
  Globe,
  Radio,
  Loader2,
} from 'lucide-react';
import {
  AppSettings,
  saveUniversalPreOpenAudio,
  deleteUniversalPreOpenAudio,
} from '../services/scheduleService';
import {
  attachTailVolumeDucking,
  enforceExactPlaybackSpeed,
  resolvePlayableAudioSrc,
} from '../utils/audioAlert';

interface UniversalAudioModalProps {
  appSettings: AppSettings | null;
  onClose: () => void;
  onSaved?: () => void;
}

export const UniversalAudioModal: React.FC<UniversalAudioModalProps> = ({
  appSettings,
  onClose,
  onSaved,
}) => {
  const [selectedLang, setSelectedLang] = useState<'id' | 'en'>('id');
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string>('');
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [recording, setRecording] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploadStepText, setUploadStepText] = useState<string>('');
  const [isReadingFile, setIsReadingFile] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [successMessage, setSuccessMessage] = useState<string>('');

  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const tailDuckingCleanupRef = useRef<(() => void) | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<any>(null);

  // Sync preview audio URL when language changes
  useEffect(() => {
    setIsPlaying(false);
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
    }

    const currentUrl =
      selectedLang === 'id'
        ? appSettings?.universalPreOpenUrl || ''
        : appSettings?.universalPreOpenEnUrl || '';

    setPreviewAudioUrl(currentUrl);
    setErrorMessage('');
    setSuccessMessage('');
  }, [selectedLang, appSettings]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (tailDuckingCleanupRef.current) {
        tailDuckingCleanupRef.current();
        tailDuckingCleanupRef.current = null;
      }
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
        audioPlayerRef.current.removeAttribute('src');
        audioPlayerRef.current.load();
      }
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
      }
    };
  }, []);

  const currentFileName =
    selectedLang === 'id'
      ? appSettings?.universalPreOpenFileName || (appSettings?.universalPreOpenUrl ? 'universal_2min_sebelum_buka_id.mp3' : '')
      : appSettings?.universalPreOpenEnFileName || (appSettings?.universalPreOpenEnUrl ? 'universal_2min_sebelum_buka_en.mp3' : '');

  const handleFileSelect = (file: File) => {
    setErrorMessage('');
    setSuccessMessage('');
    if (!file.type.startsWith('audio/') && !file.name.endsWith('.mp3')) {
      setErrorMessage('Harap unggah file berformat audio MP3 (.mp3, .wav, .m4a).');
      return;
    }

    if (file.size > 8 * 1024 * 1024) {
      setErrorMessage('Ukuran file maksimal 8MB.');
      return;
    }

    setIsReadingFile(true);
    setUploadProgress(10);
    setUploadStepText(`Membaca ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`);

    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
        setUploadProgress(pct);
        setUploadStepText(`Membaca file audio: ${pct}%`);
      }
    };
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      setPreviewAudioUrl(dataUrl);
      setIsReadingFile(false);
      setUploadProgress(0);
      setUploadStepText('');
    };
    reader.onerror = () => {
      setIsReadingFile(false);
      setUploadProgress(0);
      setUploadStepText('');
      setErrorMessage('Gagal membaca file audio.');
    };
    reader.readAsDataURL(file);
  };

  const startRecording = async () => {
    try {
      setErrorMessage('');
      setSuccessMessage('');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordedChunksRef.current = [];

      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          recordedChunksRef.current.push(e.data);
        }
      };

      mediaRecorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, { type: 'audio/mp3' });
        const reader = new FileReader();
        reader.onload = () => {
          setPreviewAudioUrl(reader.result as string);
        };
        reader.readAsDataURL(blob);

        stream.getTracks().forEach((track) => track.stop());
      };

      mediaRecorder.start();
      setRecording(true);
      setRecordingSeconds(0);

      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err: any) {
      console.error('Microphone access denied:', err);
      setErrorMessage('Izin mikrofon diperlukan untuk merekam suara langsung.');
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && recording) {
      mediaRecorderRef.current.stop();
      setRecording(false);
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
      }
    }
  };

  const togglePlayPreview = async () => {
    if (!previewAudioUrl) return;

    if (isPlaying && audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      setIsPlaying(false);
      return;
    }

    const playableSrc = await resolvePlayableAudioSrc(previewAudioUrl);

    if (!audioPlayerRef.current) {
      const audio = new Audio(playableSrc);
      audio.onended = () => setIsPlaying(false);
      audio.onerror = () => {
        setIsPlaying(false);
        setErrorMessage('Gagal memutar audio preview.');
      };
      enforceExactPlaybackSpeed(audio);
      tailDuckingCleanupRef.current = attachTailVolumeDucking(audio, 1);
      audioPlayerRef.current = audio;
    } else {
      audioPlayerRef.current.src = playableSrc;
    }
    audioPlayerRef.current.playbackRate = 1;
    audioPlayerRef.current.defaultPlaybackRate = 1;

    audioPlayerRef.current
      .play()
      .then(() => setIsPlaying(true))
      .catch(() => {
        setIsPlaying(false);
        setErrorMessage('Peramban memblokir pemutaran otomatis.');
      });
  };

  const handleSaveAudio = async () => {
    if (!previewAudioUrl) {
      setErrorMessage('Pilih atau rekam file audio terlebih dahulu.');
      return;
    }

    setSaving(true);
    setUploadProgress(10);
    setUploadStepText('Menyiapkan file audio...');
    setErrorMessage('');
    setSuccessMessage('');

    const langSuffix = selectedLang === 'en' ? '_en' : '_id';
    const targetFileName = `universal_2min_sebelum_buka${langSuffix}.mp3`;
    const langLabel = selectedLang === 'en' ? 'Bahasa Inggris (EN)' : 'Bahasa Indonesia (ID)';

    try {
      await saveUniversalPreOpenAudio(
        previewAudioUrl,
        targetFileName,
        selectedLang,
        (percent, stepText) => {
          setUploadProgress(percent);
          setUploadStepText(stepText);
        }
      );
      setUploadProgress(100);
      setUploadStepText('Selesai disimpan!');
      setSuccessMessage(`Berhasil menyimpan Audio Universal ${langLabel}! File ini otomatis aktif di SELURUH 31 jadwal KA Feeder.`);
      onSaved?.();
    } catch (err: any) {
      console.error('Error saving universal audio:', err);
      setErrorMessage('Gagal menyimpan audio ke database: ' + err.message);
    } finally {
      setTimeout(() => {
        setSaving(false);
        setUploadProgress(0);
        setUploadStepText('');
      }, 300);
    }
  };

  const handleDeleteAudio = async () => {
    const langLabel = selectedLang === 'en' ? 'Bahasa Inggris (EN)' : 'Bahasa Indonesia (ID)';
    if (!confirm(`Hapus Audio Universal ${langLabel} (2 Menit Sebelum Dibuka)? File akan terhapus dari seluruh 31 jadwal KA Feeder.`)) return;

    setSaving(true);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      await deleteUniversalPreOpenAudio(selectedLang);
      setPreviewAudioUrl('');
      setSuccessMessage(`Audio Universal ${langLabel} berhasil dihapus.`);
      onSaved?.();
    } catch (err: any) {
      setErrorMessage('Gagal menghapus audio universal: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-in fade-in">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden text-slate-900">
        {/* Header */}
        <div className="bg-white border-b border-slate-200 p-4 sm:p-5 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center flex-shrink-0">
              <Radio className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-bold text-slate-900">
                  Audio Universal: 2 Menit Sebelum Gate In Dibuka
                </h3>
                <span className="text-slate-300" aria-hidden="true">·</span>
                <span className="text-xs font-semibold text-blue-700">
                  Universal 31 KA
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Pengumuman Prioritas Boarding yang berlaku sama untuk <strong>seluruh jadwal kereta</strong>.
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 bg-slate-50 hover:bg-slate-100 p-2 rounded-xl border border-slate-200 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          {/* Universal Banner Notice */}
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 flex items-start gap-2.5">
            <Sparkles className="w-4 h-4 text-blue-600 mt-0.5 flex-shrink-0" />
            <div className="text-xs text-slate-700 leading-relaxed">
              <strong>Satu File Untuk Semua Kereta:</strong> File MP3 yang Anda simpan di sini otomatis dipakai oleh <strong>seluruh 31 jadwal KA Feeder</strong> tepat 2 menit sebelum pemeriksaan tiket dibuka.
            </div>
          </div>

          {/* Language Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-blue-600" />
              <span>Pilih bahasa pengumuman universal</span>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setSelectedLang('id')}
                className={`px-3 py-2.5 rounded-xl border text-xs font-semibold transition-all flex items-center justify-center gap-2 cursor-pointer ${
                  selectedLang === 'id'
                    ? 'bg-blue-600 border-blue-600 text-white shadow-xs'
                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span>🇮🇩 Bahasa Indonesia (ID)</span>
                {appSettings?.universalPreOpenFileName && (
                  <span className={`w-2 h-2 rounded-full ${selectedLang === 'id' ? 'bg-emerald-300' : 'bg-emerald-500'}`}></span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setSelectedLang('en')}
                className={`px-3 py-2.5 rounded-xl border text-xs font-semibold transition-all flex items-center justify-center gap-2 cursor-pointer ${
                  selectedLang === 'en'
                    ? 'bg-blue-600 border-blue-600 text-white shadow-xs'
                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span>🇬🇧 English (EN - Opsional)</span>
                {appSettings?.universalPreOpenEnFileName && (
                  <span className={`w-2 h-2 rounded-full ${selectedLang === 'en' ? 'bg-emerald-300' : 'bg-emerald-500'}`}></span>
                )}
              </button>
            </div>
          </div>

          {/* Status Current File */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-white border border-slate-200 flex items-center justify-center text-blue-600 flex-shrink-0">
                <FileAudio className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-[11px] text-slate-500 font-semibold">
                  File audio aktif saat ini ({selectedLang.toUpperCase()})
                </div>
                <div className="text-xs font-bold text-slate-900 truncate font-mono-tabular">
                  {currentFileName || 'Belum diunggah (Memakai Suara Sistem Stasiun)'}
                </div>
              </div>
            </div>

            {currentFileName && (
              <span className="text-xs font-semibold text-emerald-700 flex items-center gap-1 flex-shrink-0">
                <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
                <span>Aktif Universal</span>
              </span>
            )}
          </div>

          {/* Upload & Record Area */}
          <div className="space-y-3">
            <label className="block text-xs font-semibold text-slate-700">
              Unggah file MP3 / rekam suara universal ({selectedLang.toUpperCase()})
            </label>

            {/* Drag & Drop File */}
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                  handleFileSelect(e.dataTransfer.files[0]);
                }
              }}
              className="border-2 border-dashed border-slate-300 hover:border-blue-500 rounded-2xl p-6 text-center bg-slate-50 hover:bg-blue-50/40 transition-all cursor-pointer relative group"
            >
              <input
                type="file"
                accept="audio/mp3,audio/wav,audio/m4a,audio/*"
                onChange={(e) => {
                  if (e.target.files && e.target.files[0]) {
                    handleFileSelect(e.target.files[0]);
                  }
                }}
                className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
              />
              <div className="flex flex-col items-center gap-2">
                <div className="w-12 h-12 rounded-xl bg-white text-blue-600 flex items-center justify-center border border-slate-200 group-hover:scale-105 transition-transform shadow-xs">
                  <Upload className="w-5 h-5" />
                </div>
                <div className="text-xs sm:text-sm font-bold text-slate-900">
                  Klik untuk memilih file MP3 atau seret ke sini
                </div>
                <div className="text-[11px] text-slate-500">
                  Format audio .mp3, .wav, .m4a (Maksimal 8MB)
                </div>
              </div>
            </div>

            {/* Microphone Record Alternative */}
            <div className="flex items-center gap-2">
              {!recording ? (
                <button
                  type="button"
                  onClick={startRecording}
                  className="w-full text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 p-2.5 rounded-xl transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Mic className="w-4 h-4 text-amber-600" />
                  <span>Rekam Suara Langsung Melalui Mikrofon</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopRecording}
                  className="w-full text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 p-2.5 rounded-xl transition-colors flex items-center justify-center gap-2 cursor-pointer animate-pulse"
                >
                  <Square className="w-4 h-4 fill-white" />
                  <span>Hentikan Rekaman ({recordingSeconds} detik)</span>
                </button>
              )}
            </div>
          </div>

          {/* Audio Preview Player */}
          {previewAudioUrl && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-emerald-700">
                  Audio Siap Disimpan
                </span>
                <button
                  type="button"
                  onClick={() => setPreviewAudioUrl('')}
                  className="text-slate-500 hover:text-rose-700 text-xs font-semibold cursor-pointer"
                >
                  Batal / Ganti
                </button>
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={togglePlayPreview}
                  className="w-10 h-10 rounded-xl bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center font-bold cursor-pointer transition-colors flex-shrink-0"
                >
                  {isPlaying ? <Pause className="w-5 h-5 fill-white" /> : <Play className="w-5 h-5 fill-white ml-0.5" />}
                </button>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-mono-tabular font-bold text-slate-900 truncate">
                    {currentFileName || `universal_2min_sebelum_buka_${selectedLang}.mp3`}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {isPlaying ? 'Sedang diputar...' : 'Klik tombol play untuk mendengarkan pratinjau suara'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Upload & Processing Progress Bar Card */}
          {(saving || isReadingFile) && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
              <div className="flex items-center justify-between gap-3 mb-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Loader2 className="w-5 h-5 text-blue-600 animate-spin flex-shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900">
                      {isReadingFile ? 'Membaca File Audio...' : 'Mengunggah & Menyinkronkan Audio...'}
                    </div>
                    <p className="text-[11px] text-blue-700 font-medium truncate mt-0.5">
                      {uploadStepText || 'Memproses chunk data audio ke cloud...'}
                    </p>
                  </div>
                </div>
                <div className="font-mono-tabular text-sm font-bold text-blue-700 bg-white border border-blue-200 px-2.5 py-1 rounded-lg flex-shrink-0">
                  {uploadProgress}%
                </div>
              </div>

              <div className="w-full h-2.5 bg-white rounded-full overflow-hidden border border-blue-200">
                <div
                  className="h-full bg-blue-600 rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(6, Math.min(100, uploadProgress))}%` }}
                />
              </div>

              <div className="flex items-center justify-between mt-2 text-[11px] text-slate-600">
                <span>Otomatis aktif di seluruh 31 KA Feeder</span>
                <span className="font-semibold text-blue-700">Mohon tunggu sebentar...</span>
              </div>
            </div>
          )}

          {/* Feedback Messages */}
          {errorMessage && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs p-3 rounded-xl flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 flex-shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {successMessage && (
            <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs p-3 rounded-xl flex items-center gap-2">
              <CheckCircle className="w-4 h-4 text-emerald-600 flex-shrink-0" />
              <span>{successMessage}</span>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="bg-slate-50 border-t border-slate-200 p-3.5 sm:p-4 flex flex-col sm:flex-row items-center justify-between gap-2.5">
          <div>
            {(currentFileName || previewAudioUrl) && (
              <button
                type="button"
                onClick={handleDeleteAudio}
                disabled={saving || isReadingFile}
                className="w-full sm:w-auto text-xs font-semibold text-rose-700 hover:bg-rose-100 bg-rose-50 border border-rose-200 px-3.5 py-2 rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus Audio Universal ({selectedLang.toUpperCase()})</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
            <button
              type="button"
              onClick={onClose}
              disabled={saving || isReadingFile}
              className="w-full sm:w-auto text-xs font-semibold text-slate-700 hover:bg-slate-100 bg-white px-4 py-2 rounded-xl border border-slate-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              Tutup
            </button>
            <button
              type="button"
              onClick={handleSaveAudio}
              disabled={saving || isReadingFile || !previewAudioUrl}
              className="w-full sm:w-auto text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 px-5 py-2 rounded-xl shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-white" />
                  <span>Mengunggah ({uploadProgress}%)...</span>
                </>
              ) : (
                <>
                  <CheckCircle className="w-4 h-4" />
                  <span>Simpan Sebagai Audio Universal</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
