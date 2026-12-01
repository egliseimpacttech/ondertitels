export type BackgroundUpload = {
  id: string;
  name: string;
  phase: 'uploading' | 'done' | 'error';
  progress: number;
  message: string;
};

type ProgressUpdate = (progress: number, message: string) => void;
type UploadTask = (report: ProgressUpdate) => Promise<void>;

const listeners = new Set<() => void>();
const uploads = new Map<string, BackgroundUpload>();
const runningTasks = new Map<string, Promise<void>>();
const emptySnapshot: BackgroundUpload[] = [];
let snapshot: BackgroundUpload[] = emptySnapshot;
let nextId = 0;

function publish() {
  snapshot = Array.from(uploads.values());
  listeners.forEach((listener) => listener());
}

export function subscribeBackgroundUploads(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBackgroundUploads() {
  return snapshot;
}

export function runBackgroundUpload(name: string, task: UploadTask): Promise<void> {
  const id = `${Date.now()}-${++nextId}`;
  uploads.set(id, {
    id,
    name,
    phase: 'uploading',
    progress: 0,
    message: 'Téléversement…',
  });
  publish();

  const report: ProgressUpdate = (progress, message) => {
    const current = uploads.get(id);
    if (!current) return;
    uploads.set(id, {
      ...current,
      phase: 'uploading',
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      message,
    });
    publish();
  };

  const promise = Promise.resolve()
    .then(() => task(report))
    .then(
      () => {
        const current = uploads.get(id);
        if (current) {
          uploads.set(id, {
            ...current,
            phase: 'done',
            progress: 100,
            message: 'Téléversement terminé.',
          });
          publish();
        }
        window.setTimeout(() => {
          uploads.delete(id);
          publish();
        }, 8000);
      },
      (error: unknown) => {
        const current = uploads.get(id);
        if (current) {
          uploads.set(id, {
            ...current,
            phase: 'error',
            message: error instanceof Error ? error.message : 'Échec du téléversement.',
          });
          publish();
        }
        window.setTimeout(() => {
          uploads.delete(id);
          publish();
        }, 30000);
        throw error;
      },
    )
    .finally(() => {
      runningTasks.delete(id);
    });

  runningTasks.set(id, promise);
  return promise;
}
