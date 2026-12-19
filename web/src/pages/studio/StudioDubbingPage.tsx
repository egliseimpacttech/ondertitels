import { useEffect, useMemo, useRef, useState } from 'react';
import { Clipboard, ClipboardPaste, Mic2, Scissors, Trash2, Volume2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { FileSourcePicker } from '@/components/ui/FileSourcePicker';
import { LibPickerModal } from '@/components/library/LibPickerModal';
import { StudioPageShell } from '@/components/studio/StudioPageShell';
import { apiBase, fetchLibraryFileBlob } from '@/lib/api';
import { encodeDubbingTimeline, pickAudioRecordingMime, type DubbingSegment } from '@/lib/audioRecording';
import { ensureIdToken } from '@/lib/firebase';
import { libraryNameStemFromInput } from '@/lib/filenames';
import { uploadLibraryFile } from '@/lib/libraryUpload';
import { TARGET_LANGUAGES } from '@/lib/languages';
import type { FileSource, LibraryFile } from '@/types';

type PickerTarget = 'video' | 'subtitle' | null;
type AudioClip = DubbingSegment & { id: string; gain: number };
type SubtitleCue = { start: number; end: number; text: string };

function parseTimestamp(value: string) {
  const parts = value.replace(',', '.').split(':').map(Number);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return Number.NaN;
}

function parseSubtitleCues(contents: string): SubtitleCue[] {
  const timestamp = String.raw`(?:\d{2,}:)?\d{2}:\d{2}[,.]\d{3}`;
  const timing = new RegExp(String.raw`^\s*(${timestamp})\s+-->\s+(${timestamp})(?:\s+.*)?$`);
  return contents
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .flatMap((block) => {
      const lines = block.split('\n');
      const timingIndex = lines.findIndex((line) => timing.test(line));
      if (timingIndex < 0) return [];
      const match = timing.exec(lines[timingIndex]);
      if (!match) return [];
      const start = parseTimestamp(match[1]);
      const end = parseTimestamp(match[2]);
      const text = lines.slice(timingIndex + 1).join('\n').trim();
      return Number.isFinite(start) && Number.isFinite(end) && end > start && text
        ? [{ start, end, text }]
        : [];
    });
}

function inferDubbingLanguage(filename: string) {
  const stem = libraryNameStemFromInput(filename);
  const match = /(?:_sub_|_dub_|_)([a-z]{2,3})$/i.exec(stem);
  const code = match?.[1].toLowerCase();
  return code && TARGET_LANGUAGES.some((item) => item.code === code) ? code : '';
}

function formatTime(seconds: number) {
  const safeSeconds = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remaining = safeSeconds % 60;
  return [hours, minutes, remaining].map((part) => String(part).padStart(2, '0')).join(':');
}

function formatPreciseTime(seconds: number) {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  return `${formatTime(safeSeconds)}.${String(Math.floor((safeSeconds % 1) * 100)).padStart(2, '0')}`;
}

function clipId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function sourceFile(source: FileSource): Promise<File> {
  if (source.kind === 'local') return source.file;
  const blob = await fetchLibraryFileBlob(source.libraryId);
  return new File([blob], source.name, { type: blob.type || 'application/octet-stream' });
}

async function getAudioDuration(blob: Blob): Promise<number> {
  const url = URL.createObjectURL(blob);
  const audio = new Audio();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    };
    audio.onloadedmetadata = () => {
      const duration = audio.duration;
      cleanup();
      if (Number.isFinite(duration) && duration > 0) resolve(duration);
      else reject(new Error('La durée de ce fichier audio est invalide.'));
    };
    audio.onerror = () => {
      cleanup();
      reject(new Error('Le navigateur ne peut pas lire ce fichier audio. Essayez un fichier WAV ou MP3.'));
    };
    audio.preload = 'metadata';
    audio.src = url;
  });
}

async function captureOriginalAudioRange(source: string, start: number, end: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const chunks: Blob[] = [];
    let context: AudioContext | null = null;
    let video: HTMLVideoElement | null = null;
    let sourceNode: MediaElementAudioSourceNode | null = null;
    let destination: MediaStreamAudioDestinationNode | null = null;
    let recorder: MediaRecorder | null = null;
    let settled = false;
    let started = false;

    const cleanup = () => {
      if (video) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      sourceNode?.disconnect();
      destination?.stream.getTracks().forEach((track) => track.stop());
      if (context && context.state !== 'closed') void context.close();
    };
    const finish = (cause?: Error, blob?: Blob) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (cause) reject(cause);
      else if (blob) resolve(blob);
      else reject(new Error('Aucun audio n’a pu être extrait de la vidéo.'));
    };
    const stopCapture = () => {
      video?.pause();
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    };
    const beginCapture = async () => {
      if (started || !video || !recorder || !context) return;
      started = true;
      try {
        await context.resume();
        recorder.start(100);
        await video.play();
      } catch (cause) {
        finish(cause instanceof Error ? cause : new Error('La lecture de la vidéo a échoué.'));
      }
    };

    try {
      context = new AudioContext();
      video = document.createElement('video');
      video.preload = 'auto';
      video.playsInline = true;
      video.muted = true;
      video.src = source;
      sourceNode = context.createMediaElementSource(video);
      destination = context.createMediaStreamDestination();
      sourceNode.connect(destination);
      void context.resume().catch(() => undefined);
      const mimeType = pickAudioRecordingMime();
      recorder = mimeType
        ? new MediaRecorder(destination.stream, { mimeType })
        : new MediaRecorder(destination.stream);
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => finish(new Error('L’extraction de l’audio original a échoué.'));
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: recorder?.mimeType || chunks[0]?.type || 'audio/webm' });
        finish(blob.size ? undefined : new Error('Aucun audio n’a pu être extrait de la vidéo.'), blob);
      };
      video.onerror = () => finish(new Error('Le navigateur ne peut pas lire l’audio de cette vidéo.'));
      video.ontimeupdate = () => {
        if (video && video.currentTime >= end) stopCapture();
      };
      video.onended = stopCapture;
      video.onloadedmetadata = () => {
        if (!video || !Number.isFinite(video.duration) || start >= video.duration || end > video.duration) {
          finish(new Error('La sélection dépasse la durée de la vidéo.'));
          return;
        }
        video.onseeked = () => { void beginCapture(); };
        video.currentTime = start;
        if (start === 0) void beginCapture();
      };
    } catch (cause) {
      finish(cause instanceof Error ? cause : new Error('Impossible de préparer l’extraction audio.'));
    }
  });
}

function AudioClipPreview({ clip }: { clip: AudioClip }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(clip.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [clip.blob]);

  return (
    <audio
      controls
      preload="metadata"
      src={url || undefined}
      onLoadedMetadata={(event) => {
        const audio = event.currentTarget;
        if (clip.sourceOffset > 0 && clip.sourceOffset < audio.duration) {
          audio.currentTime = clip.sourceOffset;
        }
      }}
      onTimeUpdate={(event) => {
        const audio = event.currentTarget;
        if (audio.currentTime >= clip.sourceOffset + clip.end - clip.start) {
          audio.pause();
          audio.currentTime = clip.sourceOffset;
        }
      }}
    />
  );
}

export function StudioDubbingPage() {
  const [videoSource, setVideoSource] = useState<FileSource | null>(null);
  const [subtitleSource, setSubtitleSource] = useState<FileSource | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [subtitleUrl, setSubtitleUrl] = useState<string | null>(null);
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const [picker, setPicker] = useState<PickerTarget>(null);
  const [language, setLanguage] = useState('nl');
  const [zoom, setZoom] = useState(1);
  const [clips, setClips] = useState<AudioClip[]>([]);
  const [clipboard, setClipboard] = useState<AudioClip[]>([]);
  const [playhead, setPlayhead] = useState(0);
  const [selectionStart, setSelectionStart] = useState<number | null>(null);
  const [selectionEnd, setSelectionEnd] = useState<number | null>(null);
  const [videoDuration, setVideoDuration] = useState(0);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exportBlob, setExportBlob] = useState<Blob | null>(null);
  const [exportUrl, setExportUrl] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartRef = useRef(0);
  const clipsRef = useRef<AudioClip[]>([]);

  const timelineDuration = Math.max(
    videoDuration,
    ...clips.map((clip) => clip.end),
    1,
  );
  const sortedClips = useMemo(() => [...clips].sort((a, b) => a.start - b.start), [clips]);
  const visibleDuration = timelineDuration / zoom;
  const timelineStart = Math.max(0, Math.min(
    timelineDuration - visibleDuration,
    playhead - visibleDuration / 2,
  ));
  const currentCue = subtitleCues.find((cue) => playhead >= cue.start && playhead < cue.end);
  const nextCue = subtitleCues.find((cue) => cue.start > playhead);

  function updateClips(next: AudioClip[]) {
    clipsRef.current = next;
    setClips(next);
    setExportBlob(null);
    setExportUrl(null);
  }

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    void (async () => {
      if (!videoSource) {
        setVideoUrl(null);
        setVideoDuration(0);
        return;
      }
      setVideoUrl(null);
      setVideoDuration(0);
      setPlayhead(0);
      if (videoSource.kind === 'local') {
        objectUrl = URL.createObjectURL(videoSource.file);
        if (active) setVideoUrl(objectUrl);
        return;
      }
      const token = await ensureIdToken();
      if (!token) throw new Error('Connexion requise pour lire la vidéo.');
      if (active) {
        setVideoUrl(
          `${apiBase}/api/library/file/${encodeURIComponent(videoSource.libraryId)}?token=${encodeURIComponent(token)}`,
        );
      }
    })().catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'Impossible de charger la vidéo.');
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [videoSource]);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    void (async () => {
      if (!subtitleSource) {
        setSubtitleUrl(null);
        setSubtitleCues([]);
        return;
      }
      const file = await sourceFile(subtitleSource);
      const contents = await file.text();
      objectUrl = URL.createObjectURL(new Blob([contents], { type: 'text/vtt' }));
      if (active) {
        setSubtitleCues(parseSubtitleCues(contents));
        const detectedLanguage = inferDubbingLanguage(file.name);
        if (detectedLanguage) setLanguage(detectedLanguage);
      }
      if (active) setSubtitleUrl(objectUrl);
    })().catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'Impossible de charger les sous-titres.');
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [subtitleSource]);

  useEffect(() => {
    if (!exportBlob) {
      setExportUrl(null);
      return;
    }
    const url = URL.createObjectURL(exportBlob);
    setExportUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [exportBlob]);

  useEffect(() => () => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  function stopRecording() {
    const video = videoRef.current;
    if (video && !video.paused) video.pause();
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }

  async function startRecording() {
    setError('');
    setMessage('');
    if (!videoSource || !videoUrl || !videoRef.current) {
      setError('Choisissez une vidéo avant de commencer l’enregistrement.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('L’enregistrement du microphone n’est pas pris en charge dans ce navigateur.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      streamRef.current = stream;
      chunksRef.current = [];
      recordStartRef.current = videoRef.current.currentTime;
      const mimeType = pickAudioRecordingMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        setError('Une erreur est survenue pendant l’enregistrement audio.');
        stopRecording();
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || chunksRef.current[0]?.type || 'audio/webm',
        });
        chunksRef.current = [];
        recorderRef.current = null;
        stream.getTracks().forEach((track) => track.stop());
        if (streamRef.current === stream) streamRef.current = null;
        setRecording(false);
        const start = recordStartRef.current;
        const end = videoRef.current?.currentTime ?? start;
        if (blob.size && end > start) {
          updateClips([
            ...clipsRef.current,
            { id: clipId(), blob, start, end, sourceOffset: 0, gain: 1 },
          ]);
          setMessage(`Enregistrement ajouté de ${formatTime(start)} à ${formatTime(end)}.`);
        } else if (blob.size) {
          void getAudioDuration(blob)
            .then((duration) => updateClips([
              ...clipsRef.current,
              {
                id: clipId(),
                blob,
                start,
                end: start + duration,
                sourceOffset: 0,
                gain: 1,
              },
            ]))
            .catch((cause: unknown) => {
              setError(cause instanceof Error ? cause.message : 'L’enregistrement n’a pas pu être traité.');
            });
        }
      };
      recorder.start(250);
      setRecording(true);
      await videoRef.current.play();
    } catch (cause) {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorderRef.current = null;
      setRecording(false);
      setError(cause instanceof Error ? cause.message : 'L’enregistrement n’a pas pu démarrer.');
    }
  }

  async function importAudio(file: File) {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const duration = await getAudioDuration(file);
      const start = videoRef.current?.currentTime ?? playhead;
      updateClips([
        ...clipsRef.current,
        { id: clipId(), blob: file, start, end: start + duration, sourceOffset: 0, gain: 1 },
      ]);
      setPlayhead(start);
      const detectedLanguage = inferDubbingLanguage(file.name);
      if (detectedLanguage) setLanguage(detectedLanguage);
      setMessage(`Extrait audio ajouté à partir de ${formatTime(start)}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Le fichier audio n’a pas pu être chargé.');
    } finally {
      setBusy(false);
    }
  }

  async function addOriginalAudioSelection() {
    const selection = getSelection();
    if (!selection || !videoUrl) {
      setError('Choisissez une vidéo et définissez le début et la fin de l’extrait.');
      return;
    }
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const blob = await captureOriginalAudioRange(videoUrl, selection.start, selection.end);
      updateClips([
        ...clipsRef.current,
        {
          id: clipId(),
          blob,
          start: selection.start,
          end: selection.end,
          sourceOffset: 0,
          gain: 1,
        },
      ]);
      setMessage(`Audio original ajouté de ${formatTime(selection.start)} à ${formatTime(selection.end)}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'L’audio original n’a pas pu être ajouté.');
    } finally {
      setBusy(false);
    }
  }

  function getSelection() {
    if (selectionStart === null || selectionEnd === null || selectionStart === selectionEnd) return null;
    return {
      start: Math.min(selectionStart, selectionEnd),
      end: Math.max(selectionStart, selectionEnd),
    };
  }

  function copySelection(remove: boolean) {
    const selection = getSelection();
    if (!selection) {
      setError('Définissez d’abord le début et la fin de l’extrait.');
      return;
    }
    const copied: AudioClip[] = [];
    const remaining: AudioClip[] = [];
    for (const clip of clipsRef.current) {
      const start = Math.max(clip.start, selection.start);
      const end = Math.min(clip.end, selection.end);
      if (end > start) {
        copied.push({
          ...clip,
          id: clipId(),
          start: start - selection.start,
          end: end - selection.start,
          sourceOffset: clip.sourceOffset + start - clip.start,
        });
      }
      if (!remove || clip.end <= selection.start || clip.start >= selection.end) {
        remaining.push(clip);
      } else {
        if (clip.start < selection.start) remaining.push({ ...clip, end: selection.start });
        if (clip.end > selection.end) {
          remaining.push({
            ...clip,
            id: clipId(),
            start: selection.end,
            sourceOffset: clip.sourceOffset + selection.end - clip.start,
          });
        }
      }
    }
    if (!copied.length) {
      setError('Aucun audio ne se trouve dans la période sélectionnée.');
      return;
    }
    setClipboard(copied);
    if (remove) updateClips(remaining);
    setError('');
    setMessage(remove ? 'Extrait coupé. Collez-le à la position de lecture souhaitée.' : 'Extrait copié.');
  }

  function pasteSelection() {
    if (!clipboard.length) {
      setError('Coupez ou copiez d’abord un extrait audio.');
      return;
    }
    const start = videoRef.current?.currentTime ?? playhead;
    updateClips([
      ...clipsRef.current,
      ...clipboard.map((clip) => ({
        ...clip,
        id: clipId(),
        start: start + clip.start,
        end: start + clip.end,
      })),
    ]);
    setError('');
    setMessage(`Extrait collé à ${formatTime(start)}.`);
  }

  async function exportTimeline() {
    if (!clips.length) {
      setError('Enregistrez ou importez d’abord un extrait audio.');
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const blob = await encodeDubbingTimeline(clips);
      setExportBlob(blob);
      setMessage('Le mixage est prêt. Écoutez-le ou enregistrez-le.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Le mixage audio n’a pas pu être créé.');
    } finally {
      setBusy(false);
    }
  }

  async function saveToLibrary() {
    if (!exportBlob) return;
    setBusy(true);
    setError('');
    try {
      const base = videoSource
        ? libraryNameStemFromInput(videoSource.kind === 'local' ? videoSource.file.name : videoSource.name)
        : 'audio';
      const name = `${base || 'audio'}_dub_${language}.wav`;
      const file = new File([exportBlob], name, { type: 'audio/wav' });
      const folder = videoSource?.kind === 'library' ? videoSource.folder || '' : '';
      const result = await uploadLibraryFile(file, folder, name, (_progress, status) => setMessage(status));
      setMessage(result.name ? `Audio enregistré dans la bibliothèque : ${result.name}` : 'Audio enregistré dans la bibliothèque.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'L’enregistrement dans la bibliothèque a échoué.');
    } finally {
      setBusy(false);
    }
  }

  function moveClip(id: string, start: number) {
    const safeStart = Math.max(0, Number.isFinite(start) ? start : 0);
    updateClips(clipsRef.current.map((clip) => {
      if (clip.id !== id) return clip;
      const duration = clip.end - clip.start;
      return { ...clip, start: safeStart, end: safeStart + duration };
    }));
  }

  const selection = getSelection();
  const pickerTypes = picker === 'video' ? ['video'] : ['vtt'];

  return (
    <StudioPageShell
      title="Audio doublage"
      description="Enregistrez et synchronisez une voix avec votre vidéo. Importez des extraits audio, puis coupez, copiez et déplacez vos pistes."
      icon={<Mic2 size={18} />}
      wide
    >
      <div className="dubbing-studio-layout">
        <section className="dubbing-studio-source">
          <div className="panel-title">1. Choisir les sources</div>
          <div className="field">
            <span>Vidéo à doubler</span>
            <FileSourcePicker
              accept=".mp4,.webm,.mkv"
              source={videoSource}
              onLocalFile={(file) => {
                setError('');
                setVideoSource({ kind: 'local', file });
              }}
              onOpenLibrary={() => setPicker('video')}
            />
          </div>
          <div className="field">
            <span>Sous-titres de référence (facultatif)</span>
            <FileSourcePicker
              accept=".vtt"
              source={subtitleSource}
              onLocalFile={(file) => setSubtitleSource({ kind: 'local', file })}
              onOpenLibrary={() => setPicker('subtitle')}
            />
          </div>
          <label className="field">
            <span>Langue de la voix doublée</span>
            <select value={language} onChange={(event) => setLanguage(event.target.value)}>
              {TARGET_LANGUAGES.map((item) => (
                <option key={item.code} value={item.code}>{item.label}</option>
              ))}
            </select>
            <span className="cinema-subtitle-help">
              Détectée depuis le nom du fichier s’il contient un code, par exemple « _fr » ; modifiable ici.
            </span>
          </label>
        </section>

        <section className="dubbing-studio-video">
          <div className="panel-title">2. Lire la vidéo et enregistrer la voix</div>
          {videoUrl ? (
            <video
              ref={videoRef}
              key={videoUrl}
              controls
              playsInline
              preload="metadata"
              src={videoUrl}
              onLoadedMetadata={(event) => setVideoDuration(event.currentTarget.duration || 0)}
              onTimeUpdate={(event) => setPlayhead(event.currentTarget.currentTime)}
              onPause={() => {
                const recorder = recorderRef.current;
                if (recorder && recorder.state !== 'inactive') recorder.stop();
              }}
              onEnded={stopRecording}
            >
              {subtitleUrl ? <track kind="subtitles" src={subtitleUrl} srcLang="und" label="Sous-titres" default /> : null}
            </video>
          ) : (
            <div className="dubbing-studio-placeholder">Choisissez une vidéo pour synchroniser l’enregistrement.</div>
          )}
          <p className="cinema-subtitle-help">
            Portez un casque pendant l’enregistrement pour éviter que le son de la vidéo ne soit capté par le microphone.
          </p>
          {subtitleSource ? (
            <div className="dubbing-studio-cues" aria-live="polite">
              <div>
                <span>Texte à dire maintenant</span>
                <p>{currentCue?.text || 'Aucun sous-titre à cet instant.'}</p>
              </div>
              <div>
                <span>Texte suivant</span>
                <p>{nextCue?.text || 'Aucun autre sous-titre.'}</p>
              </div>
            </div>
          ) : null}
          <div className="form-actions">
            {!recording ? (
              <Button disabled={!videoUrl || busy} onClick={() => void startRecording()}>
                <Mic2 size={16} /> Enregistrer
              </Button>
            ) : (
              <Button variant="danger" onClick={stopRecording}>
                Arrêter l’enregistrement
              </Button>
            )}
          </div>
          {recording ? <div className="message" role="status">Enregistrement en cours. Mettez la vidéo en pause ou arrêtez-la pour terminer.</div> : null}
        </section>
      </div>

      <section className="dubbing-studio-editor">
        <div className="panel-title">3. Monter et synchroniser l’audio</div>
        <div className="dubbing-studio-timeline">
          <div className="dubbing-studio-ruler">
            <span>{formatPreciseTime(timelineStart)}</span>
            <span>{formatPreciseTime(timelineStart + visibleDuration / 2)}</span>
            <span>{formatPreciseTime(timelineStart + visibleDuration)}</span>
          </div>
          <label className="dubbing-studio-zoom">
            Zoom audio : ×{zoom}
            <input
              type="range"
              min="1"
              max="16"
              step="1"
              value={zoom}
              onChange={(event) => setZoom(Number(event.target.value))}
            />
          </label>
          <div
            className="dubbing-studio-track"
            role="slider"
            aria-label="Frise audio ; cliquez pour choisir la position de lecture"
            aria-valuemin={0}
            aria-valuemax={timelineDuration}
            aria-valuenow={playhead}
            tabIndex={0}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              const next = timelineStart + Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * visibleDuration;
              setPlayhead(next);
              if (videoRef.current) videoRef.current.currentTime = next;
            }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next = Math.max(0, Math.min(timelineDuration, playhead + (event.key === 'ArrowRight' ? 1 : -1)));
              setPlayhead(next);
              if (videoRef.current) videoRef.current.currentTime = next;
            }}
          >
            {selection ? (
              <div
                className="dubbing-studio-selection"
                style={{
                  left: `${((selection.start - timelineStart) / visibleDuration) * 100}%`,
                  width: `${((selection.end - selection.start) / visibleDuration) * 100}%`,
                }}
              />
            ) : null}
            {sortedClips.map((clip) => (
              <button
                key={clip.id}
                type="button"
                className="dubbing-studio-clip"
                title={`${formatPreciseTime(clip.start)} – ${formatPreciseTime(clip.end)}`}
                style={{
                  left: `${((clip.start - timelineStart) / visibleDuration) * 100}%`,
                  width: `${Math.max(0.5, ((clip.end - clip.start) / visibleDuration) * 100)}%`,
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  setPlayhead(clip.start);
                  if (videoRef.current) videoRef.current.currentTime = clip.start;
                }}
              />
            ))}
            <div
              className="dubbing-studio-playhead"
              style={{ left: `${Math.max(0, Math.min(100, ((playhead - timelineStart) / visibleDuration) * 100))}%` }}
            />
          </div>
          <label className="dubbing-studio-playhead-input">
            Position de lecture (secondes)
            <input
              type="number"
              min="0"
              step="0.01"
              value={playhead.toFixed(2)}
              onChange={(event) => {
                const next = Math.max(0, Math.min(timelineDuration, Number(event.target.value) || 0));
                setPlayhead(next);
                if (videoRef.current) videoRef.current.currentTime = next;
              }}
            />
          </label>
        </div>

        <div className="dubbing-studio-edit-controls">
          <Button variant="secondary" disabled={recording} onClick={() => setSelectionStart(playhead)}>
            Définir le début : {selectionStart === null ? '—' : formatPreciseTime(selectionStart)}
          </Button>
          <Button variant="secondary" disabled={recording} onClick={() => setSelectionEnd(playhead)}>
            Définir la fin : {selectionEnd === null ? '—' : formatPreciseTime(selectionEnd)}
          </Button>
          <Button variant="secondary" disabled={recording} onClick={() => copySelection(false)}>
            <Clipboard size={16} /> Copier
          </Button>
          <Button variant="secondary" disabled={recording} onClick={() => copySelection(true)}>
            <Scissors size={16} /> Couper
          </Button>
          <Button
            variant="secondary"
            disabled={recording || busy || !videoUrl || !selection}
            onClick={() => void addOriginalAudioSelection()}
          >
            <Volume2 size={16} /> Ajouter l’audio original
          </Button>
          <Button variant="secondary" disabled={recording || !clipboard.length} onClick={pasteSelection}>
            <ClipboardPaste size={16} /> Coller à la position actuelle
          </Button>
        </div>

        {clips.length ? (
          <div className="dubbing-studio-clips">
            {sortedClips.map((clip, index) => (
              <div className="dubbing-studio-clip-row" key={clip.id}>
                <strong>Extrait {index + 1}</strong>
                <AudioClipPreview clip={clip} />
                <label>
                  Position (s)
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={clip.start.toFixed(2)}
                    disabled={recording}
                    onChange={(event) => moveClip(clip.id, Number(event.target.value))}
                  />
                </label>
                <span>{formatPreciseTime(clip.start)} – {formatPreciseTime(clip.end)}</span>
                <label className="dubbing-studio-volume">
                  <Volume2 size={16} /> Volume : {Math.round(clip.gain * 100)} %
                  <input
                    type="range"
                    min="0"
                    max="2"
                    step="0.05"
                    value={clip.gain}
                    disabled={recording}
                    onChange={(event) => updateClips(clipsRef.current.map((item) =>
                      item.id === clip.id ? { ...item, gain: Number(event.target.value) } : item,
                    ))}
                  />
                </label>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={recording}
                  aria-label={`Supprimer l’extrait ${index + 1}`}
                  onClick={() => updateClips(clipsRef.current.filter((item) => item.id !== clip.id))}
                >
                  <Trash2 size={16} />
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <div className="dubbing-studio-placeholder">Les extraits enregistrés ou importés apparaîtront ici.</div>
        )}

        <div className="field">
          <span>Importer un extrait audio</span>
          <FileSourcePicker
            accept=".wav,.mp3,.m4a,.webm,.ogg"
            source={null}
            hideLibrary
            onLocalFile={(file) => void importAudio(file)}
          />
          <p className="cinema-subtitle-help">
            Ajoutez un extrait WAV, MP3, M4A, WebM ou OGG à la position de lecture actuelle.
          </p>
        </div>

        <div className="form-actions">
          <Button variant="secondary" disabled={!clips.length || busy || recording} onClick={() => void exportTimeline()}>
            Créer le mixage audio
          </Button>
          <Button
            variant="secondary"
            disabled={!clips.length || recording}
            onClick={() => {
              updateClips([]);
              setClipboard([]);
              setMessage('');
              setError('');
            }}
          >
            Effacer la frise
          </Button>
        </div>
        {exportUrl ? (
          <div className="dubbing-studio-export">
            <label className="field">
              <span>Aperçu du mixage audio</span>
              <audio controls src={exportUrl} />
            </label>
            <div className="form-actions">
              <a className="btn btn-secondary" href={exportUrl} download={`audio_doublage_${language}.wav`}>
                Download WAV
              </a>
              <Button disabled={busy} onClick={() => void saveToLibrary()}>
                Enregistrer dans la bibliothèque
              </Button>
            </div>
          </div>
        ) : null}
        {message ? <div className="message" role="status">{message}</div> : null}
        {error ? <div className="message error" role="alert">{error}</div> : null}
      </section>

      <LibPickerModal
        open={picker !== null}
        filterTypes={pickerTypes}
        onClose={() => setPicker(null)}
        onSelect={(file: LibraryFile) => {
          if (picker === 'video') setVideoSource({ kind: 'library', libraryId: file.id, name: file.name, folder: file.folder });
          if (picker === 'subtitle') setSubtitleSource({ kind: 'library', libraryId: file.id, name: file.name, folder: file.folder });
          setPicker(null);
        }}
      />
    </StudioPageShell>
  );
}
