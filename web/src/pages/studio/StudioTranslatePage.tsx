import { useEffect, useRef, useState } from 'react';
import { Languages } from 'lucide-react';
import { StudioPageShell } from '@/components/studio/StudioPageShell';
import { FileSourcePicker } from '@/components/ui/FileSourcePicker';
import { LangGrid } from '@/components/ui/LangGrid';
import { Button } from '@/components/ui/Button';
import { JobResult } from '@/components/ui/JobResult';
import { LibPickerModal } from '../../components/library/LibPickerModal';
import { downloadViaApi } from '@/lib/api';
import {
  readJobProgress,
  resumeJob,
  runJob,
  subscribeJobProgress,
  type JobProgress,
} from '@/lib/jobs';
import { resolveAsFile, saveJobToLibrary } from '@/lib/studio';
import { uploadLibraryFile } from '@/lib/libraryUpload';
import type { FileSource } from '@/types';
import { useAuth } from '@/context/AuthContext';

export function StudioTranslatePage() {
  const { user } = useAuth();
  const [file, setFile] = useState<FileSource | null>(null);
  const [langs, setLangs] = useState<string[]>(['nl', 'en']);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [librarySaved, setLibrarySaved] = useState(false);
  const [librarySaveError, setLibrarySaveError] = useState<string | null>(null);
  const progressRef = useRef<JobProgress | null>(null);
  const persistenceKey = user ? `translation:${user.uid}` : null;

  function getCurrentProgress(): JobProgress | null {
    return progressRef.current;
  }

  useEffect(() => {
    if (!user || !persistenceKey) return;
    const handleProgress = (next: JobProgress | null) => {
      setProgress(next);
      setBusy(next?.phase === 'uploading' || next?.phase === 'running');
      setError(next?.phase === 'error' ? next.message : null);
    };
    handleProgress(readJobProgress(persistenceKey));
    const unsubscribe = subscribeJobProgress(persistenceKey, handleProgress);
    resumeJob(persistenceKey, user.uid, (next) => handleProgress(next));
    return unsubscribe;
  }, [persistenceKey, user]);

  async function handleTranslate() {
    if (busy) return;
    if (!file) {
      setError('Sélectionnez un fichier VTT ou TXT.');
      return;
    }
    if (!langs.length) {
      setError('Choisissez au moins une langue.');
      return;
    }
    setBusy(true);
    setError(null);
    setLibrarySaved(false);
    setLibrarySaveError(null);
    progressRef.current = null;
    setProgress(null);
    try {
      let source = file;
      if (source.kind === 'local') {
        setProgress({ phase: 'uploading', progress: 1, message: 'Enregistrement dans la bibliothèque…' });
        const uploaded = await uploadLibraryFile(
          source.file,
          '',
          '',
          (uploadProgress, message) => {
            setProgress({ phase: 'uploading', progress: uploadProgress, message });
          },
        );
        if (!uploaded.id) throw new Error('Le téléversement n’a pas retourné l’identifiant du fichier.');
        source = {
          kind: 'library',
          libraryId: uploaded.id,
          name: uploaded.name || source.file.name,
          linkedVideoId: uploaded.linked_video_id,
        };
      }
      const inputName = source.name;
      const isTxt = inputName.toLowerCase().endsWith('.txt');
      const fd = new FormData();
      fd.append('file', await resolveAsFile(source));
      fd.append('languages', langs.join(','));
      await runJob({
        endpoint: '/api/translate',
        formData: fd,
        downloadName: isTxt ? 'translated.txt' : 'translated.vtt',
        resultUrlSuffix: isTxt ? '.txt' : '.vtt',
        saveMeta: {
          inputFileName: inputName,
          librarySuffix: isTxt ? 'translated' : `sub_${langs.join('_')}`,
          linkedVideoId: source.kind === 'library' ? source.linkedVideoId : undefined,
        },
        persistenceKey: persistenceKey || undefined,
        ownerUid: user?.uid,
        onProgress: (next) => {
          progressRef.current = next;
          setProgress(next);
        },
      });
      const completed = getCurrentProgress();
      if (!isTxt && completed?.phase === 'done' && completed.jobId && completed.downloadName) {
        try {
          await saveJobToLibrary(completed.jobId, completed.downloadName, '.vtt', {
            videoId: completed.linkedVideoId,
            languages: langs,
          });
          setLibrarySaved(true);
        } catch (saveError) {
          setLibrarySaveError(
            saveError instanceof Error
              ? `La traduction est terminée, mais l’enregistrement dans la bibliothèque a échoué : ${saveError.message}`
              : 'La traduction est terminée, mais l’enregistrement dans la bibliothèque a échoué.',
          );
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erreur');
    } finally {
      setBusy(false);
    }
  }

  return (
    <StudioPageShell
      title="Traduire"
      description="Téléversez un VTT ou TXT et choisissez les langues cibles."
      icon={<Languages size={18} />}
    >
      <div className="field">
        <span>Fichier VTT ou TXT</span>
        <FileSourcePicker
          accept=".vtt,.txt"
          source={file}
          onLocalFile={(f) => setFile({ kind: 'local', file: f })}
          onOpenLibrary={() => setPickerOpen(true)}
        />
      </div>
      <fieldset>
        <legend>Langues cibles</legend>
        <LangGrid selected={langs} onChange={setLangs} />
      </fieldset>
      <div className="form-actions">
        <Button disabled={busy} onClick={() => void handleTranslate()}>
          Traduire
        </Button>
      </div>
      <JobResult
        progress={progress}
        error={error}
        onDownload={
          progress?.downloadUrl
            ? () =>
                void downloadViaApi(progress.downloadUrl!, progress.downloadName || 'translated.vtt')
            : undefined
        }
        onSaveToLibrary={
          progress?.resultSuffix === '.txt' && progress.jobId
            ? () =>
                void saveJobToLibrary(
                  progress.jobId!,
                  progress.downloadName || 'translated.txt',
                  '.txt',
                )
            : undefined
        }
      />
      {librarySaved ? <div className="message">Traduction enregistrée dans la Bibliothèque.</div> : null}
      {librarySaveError ? <div className="message error" role="alert">{librarySaveError}</div> : null}
      <LibPickerModal
        open={pickerOpen}
        filterTypes={['vtt', 'text']}
        onClose={() => setPickerOpen(false)}
        onSelect={(f) => setFile({
          kind: 'library',
          libraryId: f.id,
          name: f.name,
          linkedVideoId: f.linked_video_id,
        })}
      />
    </StudioPageShell>
  );
}
