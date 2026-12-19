import { apiBase, apiFetch, fetchLibraryFileBlob, readErrorDetail } from '@/lib/api';
import type { FileSource } from '@/types';

export async function resolveAsFile(source: FileSource, fieldHint = 'file'): Promise<File> {
  if (source.kind === 'local') return source.file;
  const blob = await fetchLibraryFileBlob(source.libraryId);
  return new File([blob], source.name || fieldHint, { type: blob.type || 'application/octet-stream' });
}

export async function saveJobToLibrary(
  jobId: string,
  filename: string,
  suffix: string,
  link?: { videoId?: string; languages?: string[] },
) {
  if (suffix === '_tts.zip') {
    const fd = new FormData();
    fd.append('job_id', jobId);
    const res = await apiFetch(`${apiBase}/api/tts-save-to-library`, { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Échec');
    alert('Audios enregistrés dans la bibliothèque.');
    return;
  }
  const res = await apiFetch(`${apiBase}/api/result/${jobId}${suffix}`);
  if (!res.ok) throw new Error(await readErrorDetail(res));
  const blob = await res.blob();
  const formData = new FormData();
  formData.append('file', blob, filename);
  formData.append('folder', '');
  if (link?.videoId && link.languages?.length) {
    formData.append('linked_video_id', link.videoId);
    formData.append('language_codes', link.languages.join(','));
  }
  const up = await apiFetch(`${apiBase}/api/library/upload`, { method: 'POST', body: formData });
  if (!up.ok) throw new Error(await readErrorDetail(up));
  alert('Enregistré dans la bibliothèque.');
}

export const STUDIO_TOOLS = [
  {
    id: 'upload',
    path: '/accueil/envoyer',
    title: 'Envoyer vers la bibliothèque',
    hint: 'Importer un fichier',
    desc: 'Choisissez un fichier et envoyez-le directement dans votre bibliothèque.',
  },
  {
    id: 'transcribe',
    path: '/accueil/transcription',
    title: 'Transcription',
    hint: 'Audio / vidéo → VTT ou TXT',
    desc: 'Transformez un sermon audio ou vidéo en sous-titres horodatés ou texte continu.',
  },
  {
    id: 'translate',
    path: '/accueil/traduire',
    title: 'Traduire',
    hint: 'VTT / TXT multilingue',
    desc: 'Traduisez un fichier VTT ou TXT vers une ou plusieurs langues cibles.',
  },
  {
    id: 'dubbing',
    path: '/accueil/audio-doublage',
    title: 'Audio doublage',
    hint: 'Enregistrer une voix sur une vidéo',
    desc: 'Enregistrez une piste audio au micro pendant la lecture de la vidéo.',
  },
  {
    id: 'burn',
    path: '/accueil/incrustation',
    title: 'Incrustation dans la vidéo',
    hint: 'Graver les sous-titres',
    desc: 'Intégrez vos sous-titres VTT dans la vidéo (MP4 gravé).',
  },
] as const;

export type StudioToolId = (typeof STUDIO_TOOLS)[number]['id'];
