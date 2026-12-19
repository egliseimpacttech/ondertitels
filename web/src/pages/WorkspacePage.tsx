import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileSourcePicker } from '@/components/ui/FileSourcePicker';
import { LibPickerModal } from '../components/library/LibPickerModal';
import { Button } from '@/components/ui/Button';
import { useSearchParams } from 'react-router-dom';
import { apiBase, apiFetch, apiJson, fetchLibraryFileBlob } from '@/lib/api';
import { ensureIdToken } from '@/lib/firebase';
import {
  encodeDubbingTimeline,
  pickAudioRecordingMime,
  type DubbingSegment,
} from '@/lib/audioRecording';
import { libraryNameStemFromInput } from '@/lib/filenames';
import { uploadLibraryFile } from '@/lib/libraryUpload';
import { TARGET_LANGUAGES } from '@/lib/languages';
import type { FileSource, LibraryListing } from '@/types';

type PickerTarget = 'video' | 'text' | 'dub-subtitles' | null;

type SubtitleCue = { start: number; end: number; text: string };

function suggestedDubbingFilename(videoName: string, language: string) {
  const baseName = libraryNameStemFromInput(videoName).replace(/_dub_[a-z]{2,3}$/i, '') || 'video';
  return `${baseName}_dub_${language}.wav`;
}

function sourceVideoName(source: FileSource | null) {
  if (!source) return 'video';
  return source.kind === 'local' ? source.file.name : source.name;
}

function inferDubbingLanguage(subtitleName: string) {
  const stem = libraryNameStemFromInput(subtitleName);
  const match = /(?:_sub_|_)([a-z]{2,3})$/i.exec(stem);
  const code = match?.[1].toLowerCase();
  return code && TARGET_LANGUAGES.some((language) => language.code === code) ? code : '';
}

function parseVttTimestamp(value: string) {
  const parts = value.trim().split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const time = /^(\d{2})(?:[.,](\d{3}))?$/.exec(parts.pop() || '');
  if (!time) return null;
  const seconds = Number(time[1]) + Number(`0.${time[2] || '0'}`);
  const minutes = Number(parts.pop());
  const hours = parts.length ? Number(parts.pop()) : 0;
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

function parseVttCues(content: string): SubtitleCue[] {
  const lines = content.replace(/\r/g, '').split('\n');
  const cues: SubtitleCue[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const arrow = lines[index].indexOf('-->');
    if (arrow < 0) continue;
    const start = parseVttTimestamp(lines[index].slice(0, arrow));
    const end = parseVttTimestamp(lines[index].slice(arrow + 3).trim().split(/\s+/)[0]);
    if (start === null || end === null || end <= start) continue;
    const text: string[] = [];
    for (let line = index + 1; line < lines.length && lines[line].trim(); line += 1) {
      text.push(lines[line].replace(/<[^>]*>/g, '').trim());
    }
    if (text.length) cues.push({ start, end, text: text.join(' ') });
  }
  return cues;
}

function formatCueTime(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = Math.floor(seconds % 60);
  return [hours, minutes, remaining].map((part) => String(part).padStart(2, '0')).join(':');
}

export function WorkspacePage({
  embedded = false,
  onFileSaved,
}: {
  embedded?: boolean;
  onFileSaved?: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const activePanel = searchParams.get('tool') === 'dubbing' ? 'dubbing' : 'subtitles';
  const [videoSource, setVideoSource] = useState<FileSource | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState(true);
  const [content, setContent] = useState('');
  const [filename, setFilename] = useState('subtitles.vtt');
  const [manualDubbingLanguage, setManualDubbingLanguage] = useState('');
  const [videoCurrentTime, setVideoCurrentTime] = useState(0);
  const [folder, setFolder] = useState('');
  const [folders, setFolders] = useState<{ path: string; name: string }[]>([]);
  const [picker, setPicker] = useState<PickerTarget>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [dubbingRecording, setDubbingRecording] = useState(false);
  const [dubbingSegmentPending, setDubbingSegmentPending] = useState(false);
  const [dubbingBlob, setDubbingBlob] = useState<Blob | null>(null);
  const [dubbingUrl, setDubbingUrl] = useState<string | null>(null);
  const [dubbingFilename, setDubbingFilename] = useState('');
  const [recordedDubbingLanguage, setRecordedDubbingLanguage] = useState('');
  const [dubbingSegments, setDubbingSegments] = useState<DubbingSegment[]>([]);
  const [correctionStart, setCorrectionStart] = useState<number | null>(null);
  const [correctionEnd, setCorrectionEnd] = useState<number | null>(null);
  const [dubbingMessage, setDubbingMessage] = useState<string | null>(null);
  const [dubbingError, setDubbingError] = useState<string | null>(null);
  const [savingDubbing, setSavingDubbing] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLTrackElement>(null);
  const activeCueRef = useRef<HTMLDivElement>(null);
  const dubbingRecorderRef = useRef<MediaRecorder | null>(null);
  const dubbingStreamRef = useRef<MediaStream | null>(null);
  const dubbingChunksRef = useRef<Blob[]>([]);
  const dubbingSegmentsRef = useRef<DubbingSegment[]>([]);
  const segmentStartRef = useRef(0);
  const segmentEndRef = useRef<number | null>(null);
  const correctionRangeRef = useRef<{ start: number; end: number } | null>(null);
  const finishDubbingRef = useRef(false);
  const segmentPendingRef = useRef(false);
  const dubbingVideoNameRef = useRef('');
  const dubbingLanguageRef = useRef('');
  const mountedRef = useRef(false);
  const detectedDubbingLanguage = useMemo(() => inferDubbingLanguage(filename), [filename]);
  const dubbingLanguage = detectedDubbingLanguage || manualDubbingLanguage;
  const subtitleCues = useMemo(() => parseVttCues(content), [content]);
  const activeCueIndex = subtitleCues.findIndex(
    (cue) => videoCurrentTime >= cue.start && videoCurrentTime <= cue.end,
  );

  const completeDubbingRecording = useCallback(async () => {
    const stream = dubbingStreamRef.current;
    dubbingStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    if (!mountedRef.current) return;
    try {
      const blob = await encodeDubbingTimeline(dubbingSegmentsRef.current);
      if (!mountedRef.current) return;
      setDubbingBlob(blob);
      setDubbingUrl(URL.createObjectURL(blob));
      setDubbingFilename(
        suggestedDubbingFilename(dubbingVideoNameRef.current, dubbingLanguageRef.current),
      );
      setDubbingMessage('Enregistrement terminé. Écoutez-le puis enregistrez-le dans la bibliothèque.');
    } catch (error) {
      setDubbingError(
        error instanceof Error ? error.message : 'Impossible de préparer la piste audio.',
      );
    }
  }, []);

  const stopDubbingRecording = useCallback(() => {
    finishDubbingRef.current = true;
    const video = videoRef.current;
    if (video) segmentEndRef.current = video.currentTime;
    if (video && !video.paused) video.pause();
    if (segmentPendingRef.current) return;
    const recorder = dubbingRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      segmentPendingRef.current = true;
      setDubbingSegmentPending(true);
      recorder.stop();
    } else if (!segmentPendingRef.current) {
      finishDubbingRef.current = false;
      void completeDubbingRecording();
    }
  }, [completeDubbingRecording]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const recorder = dubbingRecorderRef.current;
      dubbingRecorderRef.current = null;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      dubbingStreamRef.current?.getTracks().forEach((track) => track.stop());
      dubbingStreamRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!dubbingUrl) return;
    return () => URL.revokeObjectURL(dubbingUrl);
  }, [dubbingUrl]);

  useEffect(() => {
    setManualDubbingLanguage('');
  }, [filename]);

  useEffect(() => {
    if (activeCueIndex >= 0) activeCueRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeCueIndex]);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('workspace_prefill');
      if (raw) {
        const parsed = JSON.parse(raw) as { content?: string; filename?: string };
        if (parsed.content != null) setContent(parsed.content);
        if (parsed.filename) setFilename(parsed.filename);
        sessionStorage.removeItem('workspace_prefill');
      }
      const videoRaw = sessionStorage.getItem('workspace_video_prefill');
      if (videoRaw) {
        const parsed = JSON.parse(videoRaw) as { videoId?: string; name?: string; folder?: string };
        if (parsed.videoId) {
          setVideoSource({
            kind: 'library',
            libraryId: parsed.videoId,
            name: parsed.name || 'Vidéo',
            folder: parsed.folder || '',
          });
        }
        sessionStorage.removeItem('workspace_video_prefill');
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const flat: { path: string; name: string }[] = [];
        async function walk(current: string) {
          const listing = await apiJson<LibraryListing>(
            `${apiBase}/api/library?path=${encodeURIComponent(current)}`,
          );
          for (const f of listing.folders) {
            flat.push({ path: f.path, name: f.path });
            await walk(f.path);
          }
        }
        await walk('');
        setFolders(flat);
      } catch {
        /* optional */
      }
    })();
  }, []);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    void (async () => {
      if (!videoSource) {
        setVideoUrl(null);
        return;
      }
      if (videoSource.kind === 'local') {
        objectUrl = URL.createObjectURL(videoSource.file);
        if (!cancelled) setVideoUrl(objectUrl);
        return;
      }
      const tok = await ensureIdToken();
      if (!tok || cancelled) return;
      setVideoUrl(
        `${apiBase}/api/library/file/${encodeURIComponent(videoSource.libraryId)}?token=${encodeURIComponent(tok)}`,
      );
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [videoSource]);

  const vttTrackUrl = useMemo(() => {
    if (!filename.toLowerCase().endsWith('.vtt')) return null;
    const blob = new Blob([content || 'WEBVTT\n\n'], { type: 'text/vtt' });
    return URL.createObjectURL(blob);
  }, [content, filename]);

  useEffect(() => {
    return () => {
      if (vttTrackUrl) URL.revokeObjectURL(vttTrackUrl);
    };
  }, [vttTrackUrl]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate, videoUrl]);

  useEffect(() => {
    if (dubbingRecorderRef.current || dubbingStreamRef.current) stopDubbingRecording();
  }, [stopDubbingRecording, videoUrl]);

  useEffect(() => {
    if (
      activePanel !== 'dubbing' &&
      (dubbingRecorderRef.current || dubbingStreamRef.current)
    ) {
      stopDubbingRecording();
    }
  }, [activePanel, stopDubbingRecording]);

  useEffect(() => {
    const track = trackRef.current?.track;
    if (track) track.mode = subtitlesEnabled && vttTrackUrl ? 'showing' : 'disabled';
  }, [subtitlesEnabled, vttTrackUrl]);

  async function loadTextFromLibrary(id: string, name: string) {
    const blob = await fetchLibraryFileBlob(id);
    const text = await blob.text();
    setContent(text);
    setFilename(name || 'subtitles.vtt');
  }

  async function uploadAndSelectVideo(file: File) {
    setErr(null);
    setMsg(null);
    setUploadingVideo(true);
    try {
      const uploaded = await uploadLibraryFile(file, '', '', (_progress, message) => {
        setMsg(message);
      });
      if (!uploaded.id) throw new Error('Le téléversement n’a pas retourné l’identifiant du fichier.');
      setVideoSource({
        kind: 'library',
        libraryId: uploaded.id,
        name: uploaded.name || file.name,
        folder: '',
      });
      setMsg('Vidéo enregistrée dans la bibliothèque.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Échec de l’enregistrement de la vidéo.');
    } finally {
      setUploadingVideo(false);
    }
  }

  async function saveToLibrary() {
    setErr(null);
    setMsg(null);
    try {
      const lower = filename.toLowerCase();
      const blobType = lower.endsWith('.txt') ? 'text/plain' : 'text/vtt';
      const blob = new Blob([content], { type: blobType });
      const formData = new FormData();
      formData.append('file', blob, filename.trim() || 'subtitles.vtt');
      formData.append('folder', folder);
      const res = await apiFetch(`${apiBase}/api/library/upload`, { method: 'POST', body: formData });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `Échec : ${res.status}`);
      setMsg(data.overwritten ? 'Enregistré (fichier remplacé).' : 'Enregistré dans la bibliothèque.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Erreur');
    }
  }

  function pauseDubbingSegment() {
    if (finishDubbingRef.current) return;
    const recorder = dubbingRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    segmentEndRef.current = videoRef.current?.currentTime ?? segmentStartRef.current;
    setDubbingRecording(false);
    segmentPendingRef.current = true;
    setDubbingSegmentPending(true);
    recorder.stop();
  }

  async function startDubbingRecording(restart = false) {
    setDubbingError(null);
    setDubbingMessage(null);
    if (segmentPendingRef.current) return;
    if (!videoSource || !videoUrl || !videoRef.current) {
      setDubbingError('Choisissez une vidéo avant de démarrer le doublage.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setDubbingError('Le microphone n’est pas disponible dans ce navigateur.');
      return;
    }
    if (!dubbingLanguage) {
      setDubbingError('Choisissez un fichier VTT avec sa langue ou indiquez la langue du doublage.');
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      setDubbingError('L’enregistrement audio n’est pas pris en charge dans ce navigateur.');
      return;
    }

    const video = videoRef.current;
    if (video.playbackRate !== 1) {
      video.playbackRate = 1;
      setPlaybackRate(1);
    }
    const recordingLanguage = restart ||
      (!dubbingSegmentsRef.current.length && !correctionRangeRef.current)
      ? dubbingLanguage
      : recordedDubbingLanguage || dubbingLanguage;
    dubbingVideoNameRef.current = sourceVideoName(videoSource);
    dubbingLanguageRef.current = recordingLanguage;
    try {
      if (restart) {
        dubbingSegmentsRef.current = [];
        setDubbingSegments([]);
        correctionRangeRef.current = null;
        setCorrectionStart(null);
        setCorrectionEnd(null);
        setDubbingBlob(null);
        setDubbingUrl(null);
        video.currentTime = 0;
        setVideoCurrentTime(0);
      } else if (!dubbingSegmentsRef.current.length && !correctionRangeRef.current) {
        video.currentTime = 0;
        setVideoCurrentTime(0);
      }

      const stream = dubbingStreamRef.current || await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      dubbingStreamRef.current = stream;
      dubbingChunksRef.current = [];
      segmentStartRef.current = video.currentTime;
      segmentEndRef.current = null;
      if (!dubbingSegmentsRef.current.length) setRecordedDubbingLanguage(recordingLanguage);

      const mimeType = pickAudioRecordingMime();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) dubbingChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        if (!mountedRef.current) return;
        setDubbingError('Une erreur est survenue pendant l’enregistrement audio.');
        stopDubbingRecording();
      };
      recorder.onstop = () => {
        const type = recorder.mimeType || dubbingChunksRef.current[0]?.type || 'audio/webm';
        const blob = new Blob(dubbingChunksRef.current, { type });
        dubbingChunksRef.current = [];
        if (dubbingRecorderRef.current === recorder) dubbingRecorderRef.current = null;
        if (!mountedRef.current) return;

        setDubbingRecording(false);
        segmentPendingRef.current = false;
        setDubbingSegmentPending(false);
        if (blob.size) {
          const correction = correctionRangeRef.current;
          const actualEnd = segmentEndRef.current ?? video.currentTime;
          segmentEndRef.current = null;
          const end = correction ? Math.min(actualEnd, correction.end) : actualEnd;
          if (end > segmentStartRef.current) {
            const next = [
              ...dubbingSegmentsRef.current,
              {
                blob,
                start: segmentStartRef.current,
                end,
                sourceOffset: 0,
              },
            ];
            dubbingSegmentsRef.current = next;
            setDubbingSegments(next);
          }
        } else if (!dubbingSegmentsRef.current.length) {
          setDubbingError('Aucun audio n’a été enregistré. Vérifiez le microphone et réessayez.');
        }
        if (finishDubbingRef.current) {
          finishDubbingRef.current = false;
          void completeDubbingRecording();
        }
      };
      if (!mountedRef.current || videoRef.current !== video) {
        stream.getTracks().forEach((track) => track.stop());
        if (dubbingStreamRef.current === stream) dubbingStreamRef.current = null;
        return;
      }
      setDubbingBlob(null);
      setDubbingUrl(null);
      setDubbingFilename(suggestedDubbingFilename(sourceVideoName(videoSource), recordingLanguage));
      dubbingRecorderRef.current = recorder;
      recorder.start();
      setDubbingRecording(true);
      const playPromise = video.play();
      if (playPromise) {
        void playPromise.catch(() => {
          if (dubbingRecorderRef.current !== recorder) return;
          stopDubbingRecording();
          setDubbingError('La vidéo n’a pas pu démarrer. Vérifiez le fichier et réessayez.');
        });
      }
    } catch (e) {
      dubbingRecorderRef.current = null;
      dubbingStreamRef.current?.getTracks().forEach((track) => track.stop());
      dubbingStreamRef.current = null;
      setDubbingRecording(false);
      setDubbingError(e instanceof Error ? e.message : 'Impossible de démarrer le doublage audio.');
    }
  }

  function cutSelectedRangeAndRetake() {
    const start = correctionStart;
    const end = correctionEnd;
    if (
      dubbingRecording || dubbingSegmentPending || start === null || end === null ||
      end <= start || !dubbingSegmentsRef.current.length
    ) {
      setDubbingError('Sélectionnez un passage valide pendant que l’enregistrement est en pause.');
      return;
    }
    const trimmed = dubbingSegmentsRef.current.flatMap((segment) => {
      if (segment.end <= start || segment.start >= end) return [segment];
      const pieces: DubbingSegment[] = [];
      if (segment.start < start) pieces.push({ ...segment, end: start });
      if (segment.end > end) {
        pieces.push({
          ...segment,
          start: end,
          sourceOffset: segment.sourceOffset + end - segment.start,
        });
      }
      return pieces;
    });
    dubbingSegmentsRef.current = trimmed;
    setDubbingSegments(trimmed);
    correctionRangeRef.current = { start, end };
    setDubbingBlob(null);
    setDubbingUrl(null);
    const video = videoRef.current;
    if (video) {
      video.currentTime = start;
      setVideoCurrentTime(start);
    }
    void startDubbingRecording();
  }

  function handleDubbingTimeUpdate(video: HTMLVideoElement) {
    setVideoCurrentTime(video.currentTime);
    const correction = correctionRangeRef.current;
    if (correction && video.currentTime >= correction.end) {
      video.currentTime = correction.end;
      correctionRangeRef.current = null;
      video.pause();
    }
  }

  async function saveDubbingToLibrary() {
    if (!dubbingBlob) return;
    setDubbingError(null);
    setDubbingMessage(null);
    setSavingDubbing(true);
    try {
      const filename = dubbingFilename.trim() || suggestedDubbingFilename(
        sourceVideoName(videoSource),
        recordedDubbingLanguage,
      );
      const file = new File([dubbingBlob], filename, {
        type: dubbingBlob.type || 'audio/wav',
      });
      const result = await uploadLibraryFile(
        file,
        videoSource?.kind === 'library' ? videoSource.folder || '' : '',
        filename,
        (_progress, message) => setDubbingMessage(message),
      );
      onFileSaved?.();
      setDubbingMessage(
        result.name
          ? `Piste audio enregistrée dans la bibliothèque : ${result.name}`
          : 'Piste audio enregistrée dans la bibliothèque.',
      );
    } catch (e) {
      setDubbingError(e instanceof Error ? e.message : 'Impossible d’enregistrer la piste audio.');
    } finally {
      setSavingDubbing(false);
    }
  }

  function downloadLocal() {
    const blob = new Blob([content], {
      type: filename.toLowerCase().endsWith('.txt') ? 'text/plain' : 'text/vtt',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'subtitles.vtt';
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className={embedded ? 'workspace-embedded' : 'page page--wide'}>
      {!embedded ? <h1 style={{ marginTop: 0 }}>Bibliothèque</h1> : <h2>Éditeur vidéo</h2>}
      <p style={{ color: 'rgba(12,22,18,0.65)', marginTop: 0 }}>
        Prévisualisez une vidéo avec un VTT éditable. Les modifications mettent à jour l’aperçu automatiquement.
      </p>

      <div className="workspace-grid">
        <section className="panel">
          <div className="panel-title">Vidéo</div>
          <FileSourcePicker
            accept=".mp4,.webm,.mkv"
            source={videoSource}
            onLocalFile={(f) => void uploadAndSelectVideo(f)}
            onOpenLibrary={() => setPicker('video')}
          />
          {uploadingVideo ? <div className="message" role="status">Enregistrement dans la bibliothèque…</div> : null}
          {err ? <div className="message error">{err}</div> : null}
          <div
            className="toolbar"
            style={{ alignItems: 'end', marginTop: 12, marginBottom: 0 }}
          >
            <label className="field" style={{ margin: 0 }}>
              <span>Vitesse de lecture</span>
              <select
                value={playbackRate}
                disabled={dubbingRecording || dubbingSegments.length > 0}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
              >
                <option value={1}>1×</option>
                <option value={1.5}>1,5×</option>
                <option value={2}>2×</option>
              </select>
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>Sous-titres</span>
              <select
                value={subtitlesEnabled ? 'show' : 'hide'}
                disabled={!vttTrackUrl}
                onChange={(e) => setSubtitlesEnabled(e.target.value === 'show')}
              >
                <option value="show">Afficher</option>
                <option value="hide">Masquer</option>
              </select>
            </label>
          </div>
          <video
            key={videoUrl || 'empty'}
            ref={videoRef}
            className="workspace-video"
            controls
            preload="metadata"
            onTimeUpdate={(event) => handleDubbingTimeUpdate(event.currentTarget)}
            onSeeked={(event) => setVideoCurrentTime(event.currentTarget.currentTime)}
            onPause={pauseDubbingSegment}
            onEnded={stopDubbingRecording}
            src={videoUrl || undefined}
            style={{ marginTop: 12 }}
          >
            {vttTrackUrl ? (
              <track
                ref={trackRef}
                kind="subtitles"
                src={vttTrackUrl}
                srcLang="und"
                label={filename}
                default={subtitlesEnabled}
                onLoad={(e) => {
                  e.currentTarget.track.mode = subtitlesEnabled ? 'showing' : 'disabled';
                }}
              />
            ) : null}
          </video>
        </section>

        <section className="panel">
          <div className="panel-title">Éditeur</div>
          <div className="toolbar" role="tablist" aria-label="Outils de l’éditeur vidéo">
            <Button
              variant={activePanel === 'subtitles' ? undefined : 'secondary'}
              role="tab"
              aria-selected={activePanel === 'subtitles'}
              onClick={() => setSearchParams({ tab: 'editor' })}
            >
              Sous-titres
            </Button>
            <Button
              variant={activePanel === 'dubbing' ? undefined : 'secondary'}
              role="tab"
              aria-selected={activePanel === 'dubbing'}
              onClick={() => setSearchParams({ tab: 'editor', tool: 'dubbing' })}
            >
              Audio doublage
            </Button>
          </div>
          {activePanel === 'dubbing' ? (
            <div>
              <p style={{ color: 'rgba(12,22,18,0.65)', marginTop: 0 }}>
                Sélectionnez les sous-titres VTT à lire. Le passage correspondant à l’instant de la vidéo est surligné pendant l’enregistrement.
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={dubbingRecording || dubbingSegmentPending || dubbingSegments.length > 0}
                onClick={() => setPicker('dub-subtitles')}
              >
                Choisir un fichier VTT
              </Button>
              <p className="cinema-subtitle-help">
                Sous-titres sélectionnés : {filename}
              </p>
              <label className="field">
                <span>Langue du doublage</span>
                {detectedDubbingLanguage ? (
                  <div className="message" role="status">
                    Détectée depuis le nom du VTT :{' '}
                    {TARGET_LANGUAGES.find((item) => item.code === detectedDubbingLanguage)?.label}
                    {' '}({detectedDubbingLanguage})
                  </div>
                ) : (
                  <select
                    value={manualDubbingLanguage}
                    disabled={dubbingRecording || dubbingSegmentPending || dubbingSegments.length > 0}
                    onChange={(event) => setManualDubbingLanguage(event.target.value)}
                  >
                    <option value="">Choisir une langue</option>
                    {TARGET_LANGUAGES.map((item) => (
                      <option key={item.code} value={item.code}>{item.label}</option>
                    ))}
                  </select>
                )}
              </label>
              <div
                className="dubbing-cue-list"
                aria-live="polite"
                style={{
                  maxHeight: 220,
                  overflowY: 'auto',
                  display: 'grid',
                  gap: 6,
                  marginBottom: 16,
                }}
              >
                {subtitleCues.length ? subtitleCues.map((cue, index) => (
                  <div
                    key={`${cue.start}-${index}`}
                    ref={index === activeCueIndex ? activeCueRef : null}
                    aria-current={index === activeCueIndex ? 'true' : undefined}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: index === activeCueIndex ? 'rgba(36, 152, 108, 0.18)' : 'transparent',
                      border: `1px solid ${index === activeCueIndex ? 'var(--green-bright)' : 'var(--line)'}`,
                    }}
                  >
                    <small style={{ display: 'block', opacity: 0.65 }}>
                      {formatCueTime(cue.start)} – {formatCueTime(cue.end)}
                    </small>
                    {cue.text}
                  </div>
                )) : (
                  <div className="empty-msg">Choisissez un fichier VTT contenant des horodatages.</div>
                )}
              </div>
              <p className="cinema-subtitle-help">
                Un casque est recommandé pour éviter que le son de la vidéo soit repris par le microphone.
              </p>
              {!videoSource ? (
                <div className="message">Choisissez une vidéo dans le panneau Vidéo pour commencer.</div>
              ) : null}
              <div className="toolbar">
                {!dubbingRecording && !dubbingBlob ? (
                  <Button
                    disabled={
                      !videoSource || !videoUrl || !subtitleCues.length || !dubbingLanguage ||
                      dubbingSegmentPending || savingDubbing
                    }
                    onClick={() => void startDubbingRecording()}
                  >
                    {dubbingSegments.length ? 'Reprendre' : 'Commencer au début'}
                  </Button>
                ) : null}
                {dubbingRecording ? (
                  <Button
                    variant="secondary"
                    onClick={() => videoRef.current?.pause()}
                  >
                    Pause
                  </Button>
                ) : null}
                {(dubbingRecording || dubbingSegments.length > 0) && !dubbingBlob ? (
                  <Button
                    variant="secondary"
                    disabled={dubbingSegmentPending}
                    onClick={stopDubbingRecording}
                  >
                    Terminer et écouter
                  </Button>
                ) : null}
                {dubbingBlob ? (
                  <Button
                    variant="secondary"
                    disabled={savingDubbing}
                    onClick={() => void startDubbingRecording(true)}
                  >
                    Nouvel enregistrement
                  </Button>
                ) : null}
              </div>
              {dubbingSegments.length > 0 && !dubbingBlob ? (
                <section className="panel" style={{ marginTop: 16 }}>
                  <div className="panel-title">Corriger un passage</div>
                  <p className="cinema-subtitle-help">
                    Mettez la vidéo en pause, placez le curseur au début et à la fin du passage à refaire,
                    puis coupez-le. L’audio de cette plage sera remplacé et l’enregistrement s’arrêtera
                    automatiquement à la fin choisie.
                  </p>
                  <div className="toolbar">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={dubbingRecording || dubbingSegmentPending}
                      onClick={() => setCorrectionStart(videoCurrentTime)}
                    >
                      Début : {correctionStart === null ? '—' : formatCueTime(correctionStart)}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={dubbingRecording || dubbingSegmentPending}
                      onClick={() => setCorrectionEnd(videoCurrentTime)}
                    >
                      Fin : {correctionEnd === null ? '—' : formatCueTime(correctionEnd)}
                    </Button>
                    <Button
                      size="sm"
                      disabled={
                        dubbingRecording || dubbingSegmentPending ||
                        correctionStart === null || correctionEnd === null ||
                        correctionEnd <= correctionStart
                      }
                      onClick={cutSelectedRangeAndRetake}
                    >
                      Couper la plage et la réenregistrer
                    </Button>
                  </div>
                </section>
              ) : null}
              {dubbingSegmentPending ? (
                <div className="message" role="status">Enregistrement mis en pause…</div>
              ) : null}
              {dubbingRecording ? (
                <div className="message" role="status">Enregistrement du microphone pendant la lecture…</div>
              ) : null}
              {dubbingUrl ? (
                <>
                  <label className="field">
                    <span>Nom du fichier audio</span>
                    <input value={dubbingFilename} readOnly />
                  </label>
                  <p className="cinema-subtitle-help">
                    Langue enregistrée : {recordedDubbingLanguage}
                  </p>
                  <audio controls src={dubbingUrl} style={{ width: '100%', marginBottom: 12 }}>
                    Votre navigateur ne prend pas en charge la lecture audio.
                  </audio>
                  <Button
                    disabled={savingDubbing || dubbingRecording}
                    onClick={() => void saveDubbingToLibrary()}
                  >
                    {savingDubbing ? 'Enregistrement dans la bibliothèque…' : 'Enregistrer la piste audio'}
                  </Button>
                </>
              ) : null}
              {dubbingMessage ? <div className="message" role="status">{dubbingMessage}</div> : null}
              {dubbingError ? <div className="message error">{dubbingError}</div> : null}
            </div>
          ) : (
          <>
          <div className="toolbar">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = '.vtt,.txt';
                input.onchange = async () => {
                  const f = input.files?.[0];
                  if (!f) return;
                  setContent(await f.text());
                  setFilename(f.name);
                };
                input.click();
              }}
            >
              Depuis l’ordinateur
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setPicker('text')}>
              Depuis la bibliothèque
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setContent('');
                setFilename('subtitles.vtt');
              }}
            >
              Effacer
            </Button>
          </div>
          <label className="field">
            <span>Nom du fichier</span>
            <input value={filename} onChange={(e) => setFilename(e.target.value)} />
          </label>
          <label className="field">
            <span>Dossier cible</span>
            <select value={folder} onChange={(e) => setFolder(e.target.value)}>
              <option value="">Racine</option>
              {folders.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Contenu</span>
            <textarea
              className="workspace-editor"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="WEBVTT…"
            />
          </label>
          <div className="form-actions">
            <Button onClick={downloadLocal}>Télécharger</Button>
            <Button variant="secondary" onClick={() => void saveToLibrary()}>
              Enregistrer dans la bibliothèque
            </Button>
          </div>
          {msg ? <div className="message">{msg}</div> : null}
          {err ? <div className="message error">{err}</div> : null}
          </>
          )}
        </section>
      </div>

      <LibPickerModal
        open={!!picker}
        filterTypes={
          picker === 'video'
            ? ['video']
            : picker === 'dub-subtitles'
              ? ['vtt']
              : ['vtt', 'text']
        }
        onClose={() => setPicker(null)}
        onSelect={(file) => {
          if (picker === 'video') {
            setVideoSource({
              kind: 'library',
              libraryId: file.id,
              name: file.name,
              folder: file.folder || '',
            });
          } else {
            void loadTextFromLibrary(file.id, file.name);
          }
        }}
      />
    </div>
  );
}
