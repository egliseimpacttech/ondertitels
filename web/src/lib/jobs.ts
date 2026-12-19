import { apiBase, apiFetch } from './api';
import { auth } from './firebase';
import type { JobStatus } from '@/types';
import { buildProcessedOutputFilename, formatEta, yieldForPaint } from './filenames';

export type JobProgress = {
  phase: 'uploading' | 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  message: string;
  warning?: string;
  indeterminate?: boolean;
  indeterminateStartedAt?: number;
  jobId?: string;
  downloadUrl?: string;
  downloadName?: string;
  resultSuffix?: string;
  detectedLanguage?: string;
  linkedVideoId?: string;
};

export type RunJobOptions = {
  endpoint: string;
  formData: FormData;
  downloadName: string;
  startMessage?: string;
  resultUrlSuffix?: string;
  saveMeta?: {
    inputFileName: string;
    librarySuffix: string;
    linkedVideoId?: string;
  };
  onProgress: (p: JobProgress) => void;
  persistenceKey?: string;
  ownerUid?: string;
  signal?: AbortSignal;
};

const JOB_PROGRESS_EVENT = 'ondertitels:job-progress';
const JOB_PROGRESS_STORAGE_PREFIX = 'ondertitels:job:';
const activeMonitors = new Set<string>();
const activeJobControllers = new Map<string, AbortController>();

export function registerJobController(key: string | undefined, controller: AbortController) {
  if (key) activeJobControllers.set(key, controller);
}

export function unregisterJobController(key: string | undefined, controller: AbortController) {
  if (key && activeJobControllers.get(key) === controller) activeJobControllers.delete(key);
}

export function abortActiveJob(key: string): boolean {
  const controller = activeJobControllers.get(key);
  if (!controller) return false;
  controller.abort();
  return true;
}

type JobProgressEventDetail = {
  key: string;
  progress: JobProgress | null;
};

function storageKey(key: string) {
  return JOB_PROGRESS_STORAGE_PREFIX + key;
}

export function readJobProgress(key: string): JobProgress | null {
  try {
    const raw = sessionStorage.getItem(storageKey(key));
    if (!raw) return null;
    const progress = JSON.parse(raw) as JobProgress;
    return ['uploading', 'running', 'done', 'error', 'cancelled'].includes(progress.phase)
      ? progress
      : null;
  } catch {
    return null;
  }
}

export function subscribeJobProgress(
  key: string,
  onProgress: (progress: JobProgress | null) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<JobProgressEventDetail>).detail;
    if (detail?.key === key) onProgress(detail.progress);
  };
  window.addEventListener(JOB_PROGRESS_EVENT, listener);
  return () => window.removeEventListener(JOB_PROGRESS_EVENT, listener);
}

export function publishJobProgress(
  key: string | undefined,
  onProgress: (progress: JobProgress) => void,
  progress: JobProgress,
) {
  onProgress(progress);
  if (!key) return;
  try {
    sessionStorage.setItem(storageKey(key), JSON.stringify(progress));
  } catch (error) {
    console.warn('Could not persist background job progress.', error);
  }
  window.dispatchEvent(
    new CustomEvent<JobProgressEventDetail>(JOB_PROGRESS_EVENT, {
      detail: { key, progress },
    }),
  );
}

export function clearJobProgress(key: string) {
  try {
    sessionStorage.removeItem(storageKey(key));
  } catch (error) {
    console.warn('Could not clear previous background job progress.', error);
  }
  window.dispatchEvent(
    new CustomEvent<JobProgressEventDetail>(JOB_PROGRESS_EVENT, {
      detail: { key, progress: null },
    }),
  );
}

export function resumeJob(
  key: string,
  ownerUid: string,
  onProgress: (progress: JobProgress) => void,
) {
  const saved = readJobProgress(key);
  if (saved?.phase !== 'running' || !saved.jobId) return;

  void monitorJob({
    jobId: saved.jobId,
    resultUrlSuffix: saved.resultSuffix || '.vtt',
    downloadName: saved.downloadName || 'result.vtt',
    persistenceKey: key,
    ownerUid,
    onProgress,
  }).catch((error) => {
    console.error('Could not resume background job monitoring.', error);
  });
}

type MonitorJobOptions = {
  jobId: string;
  resultUrlSuffix: string;
  downloadName: string;
  persistenceKey?: string;
  ownerUid?: string;
  onProgress: (progress: JobProgress) => void;
  signal?: AbortSignal;
  saveMeta?: RunJobOptions['saveMeta'];
};

export async function requestJobCancellation(jobId: string): Promise<JobStatus> {
  const res = await apiFetch(`${apiBase}/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  const status = (await res.json().catch(() => ({}))) as JobStatus & { detail?: unknown };
  if (!res.ok) {
    throw new Error(
      typeof status.detail === 'string'
        ? status.detail
        : `Échec de l’annulation : ${res.status}`,
    );
  }
  return status;
}

async function completeCancellation(opts: MonitorJobOptions, emit: (progress: JobProgress) => void, jobMeta: {
  jobId: string;
  downloadName: string;
  resultSuffix: string;
}) {
  const status = await requestJobCancellation(opts.jobId);
  if (status.done && !status.cancelled && !status.error) {
    emit({
      phase: 'done',
      progress: status.progress || 100,
      message: `${status.progress || 100}% — ${status.message || ''}`,
      warning: status.warning,
      downloadUrl: `${apiBase}/api/result/${opts.jobId}${opts.resultUrlSuffix}`,
      ...jobMeta,
    });
    return;
  }
  if (status.done && status.error) {
    emit({ phase: 'error', progress: status.progress || 0, message: status.error, ...jobMeta });
    return;
  }
  emit({
    phase: 'cancelled',
    progress: status.progress || 0,
    message: status.message || 'Transcription annulée.',
    ...jobMeta,
  });
}

async function monitorJob(opts: MonitorJobOptions): Promise<void> {
  const monitorKey = opts.persistenceKey || opts.jobId;
  if (activeMonitors.has(monitorKey)) return;
  activeMonitors.add(monitorKey);

  const statusUrl = `${apiBase}/api/status/${opts.jobId}`;
  let consecutiveErrors = 0;
  let lastProgress = 0;
  let indeterminateStartedAt = opts.persistenceKey
    ? readJobProgress(opts.persistenceKey)?.indeterminateStartedAt
    : undefined;
  const emit = (progress: JobProgress) =>
    publishJobProgress(opts.persistenceKey, opts.onProgress, progress);
  const jobMeta = {
    jobId: opts.jobId,
    downloadName: opts.downloadName,
    resultSuffix: opts.resultUrlSuffix,
  };
  const waitBeforeRetry = (attempt: number) =>
    new Promise<void>((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      let timeout: ReturnType<typeof setTimeout>;
      const onAbort = () => {
        clearTimeout(timeout);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      timeout = setTimeout(() => {
        opts.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, Math.min(30000, 1000 * 2 ** Math.min(attempt - 1, 5)));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });

  const finishCancellation = () => completeCancellation(opts, emit, jobMeta);
  emit({
    phase: 'running',
    progress: lastProgress,
    message: 'Tâche démarrée — attente du statut…',
    indeterminateStartedAt,
    ...jobMeta,
  });

  try {
    while (true) {
      if (opts.signal?.aborted) {
        await finishCancellation();
        return;
      }
      if (opts.ownerUid && auth.currentUser?.uid !== opts.ownerUid) return;

      let statusRes: Response;
      try {
        statusRes = await apiFetch(statusUrl, { signal: opts.signal });
      } catch {
        if (opts.signal?.aborted) {
          await finishCancellation();
          return;
        }
        consecutiveErrors += 1;
        emit({
          phase: 'running',
          progress: lastProgress,
          message: `Connexion interrompue, nouvelle tentative (${consecutiveErrors})…`,
          ...jobMeta,
        });
        await waitBeforeRetry(consecutiveErrors);
        continue;
      }

      if (!statusRes.ok) {
        if (statusRes.status === 401) {
          consecutiveErrors += 1;
          emit({
            phase: 'running',
            progress: lastProgress,
            message: `Session à renouveler — reprise automatique (${consecutiveErrors})…`,
            ...jobMeta,
          });
          await waitBeforeRetry(Math.max(consecutiveErrors, 3));
          continue;
        }
        if (statusRes.status === 404) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            throw new Error('Tâche introuvable. Le serveur a peut-être redémarré. Veuillez réessayer.');
          }
          emit({
            phase: 'running',
            progress: lastProgress,
            message: `Tâche introuvable, nouvelle tentative (${consecutiveErrors})…`,
            ...jobMeta,
          });
          await new Promise((resolve) => setTimeout(resolve, 1000 * consecutiveErrors));
          continue;
        }
        if (statusRes.status !== 429 && statusRes.status < 500) {
          const errorData = (await statusRes.json().catch(() => ({}))) as { detail?: string };
          throw new Error(
            errorData.detail || `Échec du suivi de la tâche : ${statusRes.status}`,
          );
        }
        consecutiveErrors += 1;
        emit({
          phase: 'running',
          progress: lastProgress,
          message: `Serveur indisponible, nouvelle tentative (${consecutiveErrors})…`,
          ...jobMeta,
        });
        await waitBeforeRetry(consecutiveErrors);
        continue;
      }

      let status: JobStatus;
      try {
        status = (await statusRes.json()) as JobStatus;
      } catch {
        consecutiveErrors += 1;
        emit({
          phase: 'running',
          progress: lastProgress,
          message: `Statut illisible, nouvelle tentative (${consecutiveErrors})…`,
          ...jobMeta,
        });
        await waitBeforeRetry(consecutiveErrors);
        continue;
      }

      consecutiveErrors = 0;
      lastProgress = status.progress || 0;
      if (status.done) {
        if (status.cancelled) {
          emit({ phase: 'cancelled', progress: lastProgress, message: status.message || 'Transcription annulée.', ...jobMeta });
          return;
        }
        if (status.error) throw new Error(status.error || status.message || 'Erreur');
        const detectedLanguage = status.detected_language?.trim().toLowerCase();
        const downloadName =
          opts.saveMeta?.librarySuffix === 'sub_auto'
            ? buildProcessedOutputFilename(
                opts.saveMeta.inputFileName,
                `sub_${detectedLanguage || 'und'}`,
                opts.resultUrlSuffix,
              )
            : opts.downloadName;
        emit({
          phase: 'done',
          progress: lastProgress,
          message: `${lastProgress}% — ${status.message || ''}`,
          warning: status.warning,
          downloadUrl: `${apiBase}/api/result/${opts.jobId}${opts.resultUrlSuffix}`,
          ...jobMeta,
          downloadName,
          detectedLanguage,
          linkedVideoId: opts.saveMeta?.linkedVideoId,
        });
        return;
      }

      if (status.indeterminate) {
        indeterminateStartedAt = indeterminateStartedAt || Date.now();
        const elapsedSeconds = Math.floor((Date.now() - indeterminateStartedAt) / 1000);
        const elapsed =
          elapsedSeconds < 60
            ? `${elapsedSeconds} s`
            : `${Math.floor(elapsedSeconds / 60)} min ${elapsedSeconds % 60} s`;
        emit({
          phase: 'running',
          progress: lastProgress,
          indeterminate: true,
          indeterminateStartedAt,
          message: `${status.message || 'Traitement en cours'} — Temps écoulé : ${elapsed}`,
          warning: status.warning,
          ...jobMeta,
        });
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }

      indeterminateStartedAt = undefined;
      emit({
        phase: 'running',
        progress: lastProgress,
        indeterminate: false,
        message: `${lastProgress}% — ${status.message || ''}${formatEta(status.eta_seconds)}`,
        warning: status.warning,
        ...jobMeta,
      });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (error) {
    if (
      opts.signal?.aborted &&
      error instanceof DOMException &&
      error.name === 'AbortError'
    ) {
      await finishCancellation();
      return;
    }
    const message = error instanceof Error ? error.message : 'Erreur pendant le suivi de la tâche.';
    emit({
      phase: 'error',
      progress: lastProgress,
      message,
      ...jobMeta,
    });
    throw error;
  } finally {
    activeMonitors.delete(monitorKey);
  }
}

export async function runJob(opts: RunJobOptions): Promise<void> {
  const resultUrlSuffix = opts.resultUrlSuffix || '.vtt';
  let extForName = '.vtt';
  if (resultUrlSuffix === '.txt') extForName = '.txt';
  else if (resultUrlSuffix === '_burned.mp4') extForName = '.mp4';
  else if (resultUrlSuffix === '_tts.zip') extForName = '.zip';

  const finalDownloadName =
    opts.saveMeta?.inputFileName && opts.saveMeta.librarySuffix
      ? buildProcessedOutputFilename(opts.saveMeta.inputFileName, opts.saveMeta.librarySuffix, extForName)
      : opts.downloadName;

  if (opts.persistenceKey) clearJobProgress(opts.persistenceKey);
  opts.onProgress({
    phase: 'uploading',
    progress: 0,
    message: opts.startMessage || 'Connexion et envoi du fichier… (les gros fichiers peuvent prendre du temps)',
  });

  await yieldForPaint();

  const res = await apiFetch(`${apiBase}${opts.endpoint}`, {
    method: 'POST',
    body: opts.formData,
    signal: opts.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText || 'Échec du téléversement');

  const jobId = typeof data.job_id === 'string' ? data.job_id : '';
  if (!jobId) throw new Error('Le serveur n’a pas retourné l’identifiant de la tâche.');

  await monitorJob({
    jobId,
    resultUrlSuffix,
    downloadName: finalDownloadName,
    persistenceKey: opts.persistenceKey,
    ownerUid: opts.ownerUid,
    onProgress: opts.onProgress,
    signal: opts.signal,
    saveMeta: opts.saveMeta,
  });
}
