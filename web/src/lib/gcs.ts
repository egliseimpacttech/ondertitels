import { apiFetch, apiBase } from './api';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function createResumableSession(filename: string, contentType: string) {
  const form = new FormData();
  form.append('filename', filename || 'upload.bin');
  form.append('content_type', contentType || 'application/octet-stream');
  const res = await apiFetch(`${apiBase}/api/gcs/resumable-session`, { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Échec d’initialisation de l’envoi : ${res.status}`);
  if (!data.session_url || !data.object_name) throw new Error('Réponse d’initialisation invalide.');
  return data as { session_url: string; object_name: string };
}

async function probeResumableOffset(sessionUrl: string, totalSize: number): Promise<number> {
  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: {
      'Content-Range': `bytes */${totalSize}`,
    },
  });
  if (res.status === 308) {
    const range = res.headers.get('Range') || res.headers.get('range') || '';
    const m = /bytes=0-(\d+)/i.exec(range);
    if (m) return Number(m[1]) + 1;
    return 0;
  }
  if (res.ok) return totalSize;
  throw new Error(`Vérification de reprise échouée : ${res.status}`);
}

export async function uploadResumableWithRetry(
  sessionUrl: string,
  body: Blob,
  contentType: string,
  onProgress?: (loaded: number, total: number) => void,
  onState?: (state: 'paused' | 'resuming', retries: number) => void,
): Promise<void> {
  const total = body.size || 0;
  if (!total) throw new Error('La taille du fichier est 0');
  const chunkSize = 8 * 1024 * 1024;
  const maxRetries = 8;
  let offset = 0;
  let retries = 0;

  while (offset < total) {
    const end = Math.min(offset + chunkSize, total);
    const chunk = body.slice(offset, end);
    try {
      const res = await fetch(sessionUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': contentType || 'application/octet-stream',
          'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
        },
        body: chunk,
      });
      if (res.status === 308) {
        const range = res.headers.get('Range') || res.headers.get('range') || '';
        const m = /bytes=0-(\d+)/i.exec(range);
        if (m) {
          offset = Number(m[1]) + 1;
        } else {
          offset = await probeResumableOffset(sessionUrl, total);
        }
        if (offset < end && offset <= 0) {
          throw new Error('Le stockage n’a pas confirmé le bloc envoyé.');
        }
        retries = 0;
        onProgress?.(offset, total);
        continue;
      }
      if (res.ok) {
        offset = total;
        onProgress?.(total, total);
        return;
      }
      if (res.status === 400 || res.status === 401 || res.status === 403 ||
          res.status === 404 || res.status === 410 || res.status === 416) {
        throw new Error(`Échec du transfert d’un bloc : ${res.status}`);
      }
      throw new Error(`Échec temporaire du transfert d’un bloc : ${res.status}`);
    } catch (error) {
      if (error instanceof Error &&
          (error.message.startsWith('Échec du transfert') ||
           error.message.startsWith('Le stockage'))) {
        throw error;
      }
      retries += 1;
      if (retries > maxRetries) {
        throw new Error('Téléversement en pause trop longtemps. Vérifiez Internet et réessayez.');
      }
      onState?.('paused', retries);
      await sleep(Math.min(30000, 1000 * 2 ** retries));
      try {
        offset = await probeResumableOffset(sessionUrl, total);
        onProgress?.(offset, total);
      } catch {
        /* keep retrying */
      }
      onState?.('resuming', retries);
    }
  }
}
