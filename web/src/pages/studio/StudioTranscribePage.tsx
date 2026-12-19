import { useEffect, useRef, useState } from 'react';
import { Mic2 } from 'lucide-react';
import { StudioPageShell } from '@/components/studio/StudioPageShell';
import { FileSourcePicker } from '@/components/ui/FileSourcePicker';
import { Button } from '@/components/ui/Button';
import { JobResult } from '@/components/ui/JobResult';
import { LibPickerModal } from '../../components/library/LibPickerModal';
import { apiBase, downloadViaApi } from '@/lib/api';
import {
  clearJobProgress,
  publishJobProgress,
  registerJobController,
  readJobProgress,
  requestJobCancellation,
  resumeJob,
  runJob,
  subscribeJobProgress,
  unregisterJobController,
  type JobProgress,
} from '@/lib/jobs';
import { saveJobToLibrary } from '@/lib/studio';
import { uploadLibraryFile } from '@/lib/libraryUpload';
import { useAuth } from '@/context/AuthContext';
import type { FileSource } from '@/types';

export function StudioTranscribePage() {
  const { user } = useAuth();
  const [file, setFile] = useState<FileSource | null>(null);
  const [libraryFilename, setLibraryFilename] = useState('');
  const [output, setOutput] = useState<'vtt' | 'txt'>('vtt');
  const [isolateVoice, setIsolateVoice] = useState(false);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [librarySaved, setLibrarySaved] = useState(false);
  const [librarySaveError, setLibrarySaveError] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const progressRef = useRef<JobProgress | null>(null);
  const persistenceKey = user ? `transcription:${user.uid}` : null;

  useEffect(() => {
    if (!user || !persistenceKey) return;
    const handleProgress = (next: JobProgress | null) => {
      setProgress(next);
      setBusy(next?.phase === 'uploading' || next?.phase === 'running');
      setError(next?.phase === 'error' ? next.message : null);
    };
    handleProgress(readJobProgress(persistenceKey));
    const unsubscribe = subscribeJobProgress(persistenceKey, handleProgress);
    resumeJob(persistenceKey, user.uid, handleProgress);
    return unsubscribe;
  }, [persistenceKey, user]);

  function emitProgress(next: JobProgress) {
    publishJobProgress(persistenceKey || undefined, (value) => {
      progressRef.current = value;
      setProgress(value);
    }, next);
  }

  function getCurrentProgress(): JobProgress | null {
    return progressRef.current;
  }

  async function handleTranscribe() {
    if (busy) return;
    if (!file) {
      setError('Sélectionnez un fichier audio ou vidéo.');
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    registerJobController(persistenceKey || undefined, controller);
    if (persistenceKey) clearJobProgress(persistenceKey);
    setBusy(true);
    setError(null);
    setLibrarySaved(false);
    setLibrarySaveError(null);
    setProgress(null);
    progressRef.current = null;
    try {
      const isTxt = output === 'txt';
      let inputName = file.kind === 'local' ? file.file.name : file.name;
      let fileId = file.kind === 'library' ? file.libraryId : '';
      if (file.kind === 'local') {
        emitProgress({ phase: 'uploading', progress: 1, message: 'Enregistrement du fichier dans la bibliothèque…' });
        const uploaded = await uploadLibraryFile(
          file.file,
          '',
          libraryFilename.trim(),
          (uploadProgress, message) => {
            emitProgress({ phase: 'uploading', progress: uploadProgress, message });
          },
          controller.signal,
        );
        if (!uploaded.id) throw new Error('Le téléversement n’a pas retourné l’identifiant du fichier.');
        fileId = uploaded.id;
        inputName = uploaded.name || inputName;
      }
      const fd = new FormData();
      fd.append('file_id', fileId);
      fd.append('isolate_voice', isolateVoice ? '1' : 'false');
      const isVideo = /\.(mp4|webm|mkv)$/i.test(inputName);
      await runJob({
        endpoint: isTxt ? '/api/transcribe-text-library' : '/api/transcribe-library',
        formData: fd,
        downloadName: isTxt ? 'transcript.txt' : 'transcription.vtt',
        resultUrlSuffix: isTxt ? '.txt' : '.vtt',
        saveMeta: {
          inputFileName: inputName,
          librarySuffix: isTxt ? 'transcript' : 'sub_auto',
          linkedVideoId: !isTxt && isVideo ? fileId : undefined,
        },
        onProgress: emitProgress,
        persistenceKey: persistenceKey || undefined,
        ownerUid: user?.uid,
        signal: controller.signal,
      });

      const completed = getCurrentProgress();
      if (!isTxt && completed?.phase === 'done' && completed.jobId && completed.downloadName) {
        try {
          await saveJobToLibrary(completed.jobId, completed.downloadName, '.vtt', {
            videoId: completed.linkedVideoId,
            languages: completed.detectedLanguage ? [completed.detectedLanguage] : [],
          });
          setLibrarySaved(true);
        } catch (saveError) {
          setLibrarySaveError(
            saveError instanceof Error
              ? `La transcription est terminée, mais l’enregistrement dans la bibliothèque a échoué : ${saveError.message}`
              : 'La transcription est terminée, mais l’enregistrement dans la bibliothèque a échoué.',
          );
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        const previous = persistenceKey ? readJobProgress(persistenceKey) : null;
        if (!previous?.jobId) {
          emitProgress({
            phase: 'cancelled',
            progress: previous?.progress || 0,
            message: 'Téléversement annulé.',
          });
        }
      } else {
        const message = e instanceof Error ? e.message : 'Erreur';
        const previous = persistenceKey ? readJobProgress(persistenceKey) : progress;
        setError(message);
        emitProgress({
          ...previous,
          phase: 'error',
          progress: previous?.progress || 0,
          message,
        });
      }
    } finally {
      controllerRef.current = null;
      unregisterJobController(persistenceKey || undefined, controller);
      setBusy(false);
    }
  }

  async function cancelTranscription() {
    const latest = persistenceKey ? readJobProgress(persistenceKey) : progress;
    if (!latest) return;

    if (latest.jobId) {
      const status = await requestJobCancellation(latest.jobId);
      const phase = status.cancelled
        ? 'cancelled'
        : status.done
          ? status.error
            ? 'error'
            : 'done'
          : 'running';
      emitProgress({
        ...latest,
        phase,
        progress: status.progress ?? latest.progress,
        message: status.error || status.message || latest.message,
        downloadUrl:
          phase === 'done'
            ? `${apiBase}/api/result/${latest.jobId}${latest.resultSuffix || '.vtt'}`
            : latest.downloadUrl,
      });
      return;
    }

    const controller = controllerRef.current;
    if (!controller) return;
    controller.abort();
    emitProgress({
      ...latest,
      phase: 'cancelled',
      message: 'Téléversement annulé.',
    });
  }

  return (
    <StudioPageShell
      title="Transcription"
      description="Téléversez un fichier audio ou vidéo. Choisissez VTT (horodaté) ou TXT (texte continu)."
      icon={<Mic2 size={18} />}
    >
      <fieldset>
        <legend>Format de sortie</legend>
        <label className="check-row">
          <input type="radio" checked={output === 'vtt'} onChange={() => setOutput('vtt')} />
          Sous-titres (VTT)
        </label>
        <label className="check-row">
          <input type="radio" checked={output === 'txt'} onChange={() => setOutput('txt')} />
          Texte (TXT)
        </label>
      </fieldset>
      <div className="field">
        <span>Fichier audio ou vidéo</span>
        <FileSourcePicker
          accept=".mp4,.mp3,.wav,.m4a"
          source={file}
          onLocalFile={(f) => {
            setFile({ kind: 'local', file: f });
            setLibraryFilename('');
          }}
          onOpenLibrary={() => setPickerOpen(true)}
        />
      </div>
      {file?.kind === 'local' ? (
        <label className="field">
          <span>Nom du fichier dans la bibliothèque</span>
          <input
            value={libraryFilename}
            onChange={(event) => setLibraryFilename(event.target.value)}
            placeholder={file.file.name}
          />
        </label>
      ) : null}
      <label className="check-row" style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          checked={isolateVoice}
          onChange={(e) => setIsolateVoice(e.target.checked)}
        />
        Isolateur de voix (facultatif)
      </label>
      <div className="form-actions">
        <Button disabled={busy} onClick={() => void handleTranscribe()}>
          Lancer la transcription
        </Button>
      </div>
      <JobResult
        progress={progress}
        error={error}
        downloadLabel={progress?.resultSuffix === '.txt' || output === 'txt' ? 'Télécharger le TXT' : 'Télécharger le VTT'}
        onCancel={
          progress?.phase === 'uploading' || progress?.phase === 'running'
            ? cancelTranscription
            : undefined
        }
        onDownload={
          progress?.downloadUrl
            ? () => void downloadViaApi(progress.downloadUrl!, progress.downloadName || 'result')
            : undefined
        }
        onSaveToLibrary={
          output === 'txt' && progress?.jobId
            ? () =>
                void saveJobToLibrary(
                  progress.jobId!,
                  progress.downloadName || 'result.vtt',
                  progress.resultSuffix || '.vtt',
                )
            : undefined
        }
      />
      {librarySaved ? <div className="message">Sous-titres enregistrés dans la Bibliothèque.</div> : null}
      {librarySaveError ? <div className="message error" role="alert">{librarySaveError}</div> : null}
      <LibPickerModal
        open={pickerOpen}
        filterTypes={['audio', 'video']}
        onClose={() => setPickerOpen(false)}
        onSelect={(f) => setFile({ kind: 'library', libraryId: f.id, name: f.name })}
      />
    </StudioPageShell>
  );
}
