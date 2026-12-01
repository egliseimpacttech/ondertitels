import { useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { StudioPageShell } from '@/components/studio/StudioPageShell';
import { Button } from '@/components/ui/Button';
import { JobResult } from '@/components/ui/JobResult';
import { yieldForPaint } from '@/lib/filenames';
import type { JobProgress } from '@/lib/jobs';
import { runBackgroundUpload } from '@/lib/backgroundUploads';
import { uploadLibraryFile } from '@/lib/libraryUpload';

export function StudioUploadPage() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleUpload() {
    if (!file) {
      setError('Veuillez d’abord choisir un fichier.');
      return;
    }
    setBusy(true);
    setError(null);
    setProgress({ phase: 'uploading', progress: 0, message: 'Démarrage de l’envoi…' });
    try {
      let savedBackend: 'gcs' | 'local' | undefined;
      await runBackgroundUpload(file.name, async (report) => {
        await yieldForPaint();
        const result = await uploadLibraryFile(file, '', name.trim(), (pct, message) => {
          setProgress({ phase: 'uploading', progress: pct, message });
          report(pct, message);
        });
        savedBackend = result.storage_backend;
      });
      setProgress({
        phase: 'done',
        progress: 100,
        message: savedBackend === 'local'
          ? 'Google Cloud indisponible : une sauvegarde locale a été utilisée.'
          : savedBackend === 'gcs'
            ? 'Fichier enregistré dans Google Cloud.'
            : 'Fichier envoyé vers la bibliothèque.',
      });
      setFile(null);
      setName('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erreur');
      setProgress(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <StudioPageShell
      title="Envoyer vers la bibliothèque"
      description="Choisissez un fichier, puis envoyez-le directement dans votre bibliothèque."
      icon={<Upload size={18} />}
    >
      <label className="field">
        <span>Nom de fichier facultatif</span>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="ex. sermon_01.mp4"
        />
      </label>
      <div className="file-source">
        <input
          ref={inputRef}
          type="file"
          accept=".vtt,.txt,.mp3,.mp4,.wav,.m4a"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) setFile(f);
            e.target.value = '';
          }}
        />
        <Button variant="secondary" size="sm" onClick={() => inputRef.current?.click()}>
          Choisir un fichier
        </Button>
        <Button disabled={busy} onClick={() => void handleUpload()}>
          Envoyer vers la bibliothèque
        </Button>
        <div className={`file-info ${file ? 'selected' : ''}`}>
          {file ? file.name : 'Aucun fichier sélectionné'}
        </div>
      </div>
      <JobResult progress={progress} error={error} />
    </StudioPageShell>
  );
}
