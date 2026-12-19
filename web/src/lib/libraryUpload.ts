import { apiBase, apiFetch, uploadMultipartWithProgress } from './api';
import { createResumableSession, uploadResumableWithRetry } from './gcs';

export type LibraryUploadResult = {
  id?: string;
  name?: string;
  linked_video_id?: string;
  storage_backend?: 'gcs' | 'local';
};

type UploadProgress = (progress: number, message: string) => void;

const MAX_DIRECT_UPLOAD_BYTES = 25 * 1024 * 1024;

function parseUploadResult(value: Record<string, unknown>): LibraryUploadResult {
  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    name: typeof value.name === 'string' ? value.name : undefined,
    linked_video_id:
      typeof value.linked_video_id === 'string' ? value.linked_video_id : undefined,
    storage_backend:
      value.storage_backend === 'gcs' || value.storage_backend === 'local'
        ? value.storage_backend
        : undefined,
  };
}

async function uploadMultipart(
  file: File,
  folder: string,
  filename: string,
  onProgress: UploadProgress,
  signal?: AbortSignal,
): Promise<LibraryUploadResult> {
  const formData = new FormData();
  formData.append('file', file, file.name);
  formData.append('folder', folder);
  if (filename) formData.append('filename', filename);

  const result = await uploadMultipartWithProgress(
    `${apiBase}/api/library/upload`,
    formData,
    (loaded, total) => {
      const progress = total ? Math.max(1, Math.min(99, Math.round((loaded / total) * 99))) : 1;
      onProgress(
        progress,
        loaded >= total
          ? 'Réception terminée. Enregistrement dans Google Cloud ou la sauvegarde locale…'
          : `Téléversement… ${progress}%`,
      );
    },
    signal,
  );
  return parseUploadResult(result);
}

export async function uploadLibraryFile(
  file: File,
  folder: string,
  filename: string,
  onProgress: UploadProgress,
  signal?: AbortSignal,
): Promise<LibraryUploadResult> {
  if (file.size <= MAX_DIRECT_UPLOAD_BYTES) {
    return uploadMultipart(file, folder, filename, onProgress, signal);
  }

  try {
    onProgress(1, 'Préparation de l’envoi direct vers Google Cloud…');
    const contentType = file.type || 'application/octet-stream';
    const initData = await createResumableSession(file.name, contentType, signal);
    await uploadResumableWithRetry(
      initData.session_url,
      file,
      contentType,
      (loaded, total) => {
        const progress = total ? Math.max(1, Math.min(95, Math.round((loaded / total) * 95))) : 1;
        onProgress(progress, `Téléversement vers Google Cloud… ${progress}%`);
      },
      (state) => {
        onProgress(
          1,
          state === 'paused'
            ? 'Connexion interrompue. Reprise de l’envoi vers Google Cloud…'
            : 'Connexion rétablie. Reprise de l’envoi vers Google Cloud…',
        );
      },
      signal,
    );

    onProgress(97, 'Enregistrement dans la bibliothèque Google Cloud…');
    const importForm = new FormData();
    importForm.append('object_name', initData.object_name);
    importForm.append('folder', folder);
    importForm.append('filename', filename || file.name);
    importForm.append('content_type', contentType);
    const importRes = await apiFetch(`${apiBase}/api/library/import-gcs`, {
      method: 'POST',
      body: importForm,
      signal,
    });
    const result = await importRes.json().catch(() => ({})) as Record<string, unknown>;
    if (!importRes.ok) {
      throw new Error(
        typeof result.detail === 'string' ? result.detail : `Import échoué : ${importRes.status}`,
      );
    }
    return parseUploadResult(result);
  } catch (directError) {
    if (signal?.aborted) throw directError;
    const directMessage =
      directError instanceof Error ? directError.message : 'Échec de l’envoi direct vers Google Cloud.';
    onProgress(1, 'Échec de l’envoi direct. Tentative de sauvegarde de secours via le serveur…');
    try {
      return await uploadMultipart(file, folder, filename, onProgress, signal);
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : 'Échec de la sauvegarde de secours.';
      throw new Error(
        `Échec de l’envoi vers Google Cloud : ${directMessage}. La sauvegarde de secours a aussi échoué : ${fallbackMessage}`,
      );
    }
  }
}
