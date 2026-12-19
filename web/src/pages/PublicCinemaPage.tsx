import { useEffect, useMemo, useRef, useState } from 'react';
import type { CinemaItem } from '@/types';
import { Button } from '@/components/ui/Button';

type Props = {
  tenantId: string;
  token: string;
  watchVideoId?: string;
};

type SubtitleTrack = {
  code: string;
  name: string;
  src: string;
};

const MAX_SUBTITLE_LANGUAGES = 4;
const SUBTITLE_COLORS = ['#ffffff', '#ffe36e', '#79ddff', '#ff9bcf'];
const SUBTITLE_QUERY_KEYS = ['lang', 'lang2', 'lang3', 'lang4'];
const EMPTY_SUBTITLE_LANGUAGES: NonNullable<CinemaItem['languages']> = [];

function publicCinemaApi(tenantId: string, token: string) {
  return `/api/public/cinema/${encodeURIComponent(tenantId)}/${encodeURIComponent(token)}`;
}

function publicCinemaUrl(tenantId: string, token: string) {
  return `/share/cinema/${encodeURIComponent(tenantId)}/${encodeURIComponent(token)}`;
}

function updateSubtitleQuery(languages: string[]) {
  const query = new URLSearchParams(window.location.search);
  SUBTITLE_QUERY_KEYS.forEach((key) => query.delete(key));
  if (languages.length) {
    languages.forEach((code, index) => query.set(SUBTITLE_QUERY_KEYS[index], code));
  } else {
    query.set('lang', 'none');
  }
  const search = query.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
  );
}

function positionSubtitleVtt(vtt: string, colorIndex: number, trackCount: number) {
  const normalized = vtt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const timestamp = String.raw`(?:\d{2}:)?\d{2}:\d{2}\.\d{3}`;
  const timingPattern = new RegExp(
    String.raw`^\s*${timestamp}\s+-->\s+${timestamp}(?:\s+.*)?$`,
  );
  const bottomMargin = Math.floor((MAX_SUBTITLE_LANGUAGES - trackCount) / 2);
  const line = -(bottomMargin + trackCount - colorIndex);
  const className = `cinema-subtitle-color-${colorIndex}.cinema-subtitle-size-${trackCount}`;
  const blocks = normalized.split(/\n{2,}/).map((block) => {
    const lines = block.split('\n');
    const timingIndex = lines.findIndex((lineText) => timingPattern.test(lineText));
    if (timingIndex < 0) return block;

    lines[timingIndex] = `${lines[timingIndex].replace(/\s+line:[^\s]+/i, '')} line:${line}`;
    const cueText = lines.slice(timingIndex + 1).join('\n');
    if (cueText) {
      lines.splice(timingIndex + 1, lines.length - timingIndex - 1, `<c.${className}>${cueText}</c>`);
    }
    return lines.join('\n');
  });
  return `${blocks.join('\n\n').trimEnd()}\n`;
}

function SubtitleLanguagePicker({
  availableLanguages,
  languages,
  onChange,
  subtitleError = '',
}: {
  availableLanguages: NonNullable<CinemaItem['languages']>;
  languages: string[];
  onChange: (languages: string[]) => void;
  subtitleError?: string;
}) {
  return (
    <div className="public-cinema-subtitles">
      <span className="public-cinema-subtitles-label">Sous-titres — sélectionnez jusqu’à 4 langues</span>
      {availableLanguages.map((item) => {
        const selected = languages.includes(item.code);
        const colorIndex = selected ? languages.indexOf(item.code) : -1;
        return (
          <label className="public-cinema-subtitle-choice" key={item.code}>
            <input
              type="checkbox"
              checked={selected}
              disabled={!selected && languages.length >= MAX_SUBTITLE_LANGUAGES}
              onChange={() => {
                onChange(
                  selected
                    ? languages.filter((code) => code !== item.code)
                    : [...languages, item.code],
                );
              }}
            />
            {selected ? (
              <span
                className={`public-cinema-subtitle-swatch public-cinema-subtitle-swatch-${colorIndex}`}
                aria-hidden="true"
                style={{ backgroundColor: SUBTITLE_COLORS[colorIndex] }}
              />
            ) : null}
            <span>{item.name}</span>
          </label>
        );
      })}
      {subtitleError ? (
        <span className="public-cinema-subtitle-error" role="status">{subtitleError}</span>
      ) : null}
    </div>
  );
}

export function PublicCinemaPage({ tenantId, token, watchVideoId }: Props) {
  const apiPath = useMemo(() => publicCinemaApi(tenantId, token), [tenantId, token]);
  const [videos, setVideos] = useState<CinemaItem[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [languages, setLanguages] = useState<string[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [subtitleError, setSubtitleError] = useState('');
  const [audioLanguage, setAudioLanguage] = useState('original');
  const [error, setError] = useState<string | null>(null);
  const requestedSubtitles = useMemo(() => new URLSearchParams(window.location.search), []);
  const requestedAudioLanguage = new URLSearchParams(window.location.search).get('aud');
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    let active = true;
    void fetch(`${apiPath}/catalog`, { credentials: 'omit' })
      .then(async (response) => {
        const data = (await response.json().catch(() => ({}))) as {
          videos?: CinemaItem[];
          detail?: string;
        };
        if (!response.ok) throw new Error(data.detail || 'Lien indisponible.');
        return data.videos || [];
      })
      .then((items) => {
        if (!active) return;
        setVideos(items);
        setSelectedId(
          (watchVideoId && items.some((item) => item.id === watchVideoId) ? watchVideoId : '') ||
            items[0]?.id ||
            '',
        );
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : 'Lien indisponible.');
          setVideos([]);
        }
      });

    return () => {
      active = false;
    };
  }, [apiPath, watchVideoId]);

  const selected = watchVideoId
    ? videos?.find((item) => item.id === watchVideoId) || null
    : videos?.find((item) => item.id === selectedId) || videos?.[0] || null;

  useEffect(() => {
    const availableLanguages = selected?.languages?.map((item) => item.code) || [];
    const hasRequestedSubtitles = SUBTITLE_QUERY_KEYS.some((key) => requestedSubtitles.has(key));
    const requested = SUBTITLE_QUERY_KEYS
      .map((key) => requestedSubtitles.get(key))
      .filter((code): code is string => Boolean(code && code !== 'none'))
      .filter((code, index, codes) => codes.indexOf(code) === index)
      .filter((code) => availableLanguages.includes(code))
      .slice(0, MAX_SUBTITLE_LANGUAGES);
    setLanguages(
      hasRequestedSubtitles
        ? requested
        : availableLanguages.slice(0, 1),
    );
  }, [requestedSubtitles, selected?.id, selected?.languages]);

  useEffect(() => {
    const availableLanguages = selected?.audio_languages?.map((item) => item.code) || [];
    setAudioLanguage(
      requestedAudioLanguage && availableLanguages.includes(requestedAudioLanguage)
        ? requestedAudioLanguage
        : 'original',
    );
  }, [requestedAudioLanguage, selected?.id, selected?.audio_languages]);

  const videoUrl = selected
    ? `${apiPath}/video/${encodeURIComponent(selected.id)}`
    : '';
  const selectedVideoId = selected?.id;
  const availableSubtitleLanguages = selected?.languages || EMPTY_SUBTITLE_LANGUAGES;
  const audioUrl =
    selected && audioLanguage !== 'original'
      ? `${apiPath}/audio/${encodeURIComponent(selected.id)}/${encodeURIComponent(audioLanguage)}`
      : '';

  useEffect(() => {
    const languageByCode = new Map(availableSubtitleLanguages.map((item) => [item.code, item.name]));
    const selectedLanguages = languages
      .filter((code) => languageByCode.has(code))
      .slice(0, MAX_SUBTITLE_LANGUAGES);
    if (!selectedVideoId || !selectedLanguages.length) {
      setSubtitleTracks([]);
      setSubtitleError('');
      return;
    }

    let active = true;
    const objectUrls: string[] = [];
    setSubtitleTracks([]);
    setSubtitleError('');

    void Promise.all(
      selectedLanguages.map(async (code, index) => {
        try {
          const response = await fetch(
            `${apiPath}/vtt/${encodeURIComponent(selectedVideoId)}/${encodeURIComponent(code)}`,
            { credentials: 'omit' },
          );
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const vtt = await response.text();
          if (!vtt.trimStart().startsWith('WEBVTT')) {
            throw new Error('Fichier WebVTT invalide.');
          }
          const blob = new Blob(
            [positionSubtitleVtt(vtt, index, selectedLanguages.length)],
            { type: 'text/vtt' },
          );
          const src = URL.createObjectURL(blob);
          objectUrls.push(src);
          return {
            code,
            name: languageByCode.get(code) || code,
            src,
          };
        } catch (cause) {
          const detail = cause instanceof Error ? cause.message : 'Erreur de chargement.';
          return { code, name: languageByCode.get(code) || code, error: detail };
        }
      }),
    ).then((results) => {
      if (!active) {
        objectUrls.forEach((url) => URL.revokeObjectURL(url));
        return;
      }
      const tracks = results.filter(
        (result): result is SubtitleTrack => 'src' in result,
      );
      const failures = results
        .filter((result): result is { code: string; name: string; error: string } => 'error' in result)
        .map((result) => `${result.name}: ${result.error}`);
      setSubtitleTracks(tracks);
      setSubtitleError(failures.join(' '));
    });

    return () => {
      active = false;
      objectUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [apiPath, availableSubtitleLanguages, languages, selectedVideoId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    for (const track of Array.from(video.textTracks)) {
      track.mode = 'showing';
    }
  }, [subtitleTracks]);

  useEffect(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video || !audio) return;

    const syncPosition = () => {
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
        audio.currentTime = video.currentTime;
      }
      audio.playbackRate = video.playbackRate;
      audio.volume = video.volume;
    };
    const playAudio = () => {
      syncPosition();
      void audio.play().catch(() => undefined);
    };
    const pauseAudio = () => audio.pause();
    const onRateChange = () => {
      audio.playbackRate = video.playbackRate;
    };
    const onVolumeChange = () => {
      audio.volume = video.volume;
    };
    video.addEventListener('play', playAudio);
    video.addEventListener('pause', pauseAudio);
    video.addEventListener('seeking', syncPosition);
    video.addEventListener('ratechange', onRateChange);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('ended', pauseAudio);
    audio.addEventListener('loadedmetadata', syncPosition);
    return () => {
      video.removeEventListener('play', playAudio);
      video.removeEventListener('pause', pauseAudio);
      video.removeEventListener('seeking', syncPosition);
      video.removeEventListener('ratechange', onRateChange);
      video.removeEventListener('volumechange', onVolumeChange);
      video.removeEventListener('ended', pauseAudio);
      audio.removeEventListener('loadedmetadata', syncPosition);
    };
  }, [audioUrl, selected?.id]);

  if (watchVideoId) {
    return (
      <main className="public-cinema-watch">
        <div className="auth-ripple cinema-watch-ripple" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <a className="public-cinema-watch-back" href={publicCinemaUrl(tenantId, token)}>
          ← Retour au service de streaming
        </a>
        {error ? <div className="message error">{error}</div> : null}
        {videos === null && !error ? <div className="empty-msg">Chargement de la vidéo…</div> : null}
        {selected ? (
          <div className="public-cinema-watch-content">
            <h1>{selected.title || selected.name}</h1>
            <video
              ref={videoRef}
              key={selected.id}
              controls
              playsInline
              preload="metadata"
              muted={audioLanguage !== 'original'}
            >
              <source src={videoUrl} />
              {subtitleTracks.map((track, index) => (
                <track
                  key={track.code}
                  kind="subtitles"
                  src={track.src}
                  srcLang={track.code}
                  label={track.name}
                  default={index === 0}
                />
              ))}
            </video>
            {audioUrl ? <audio ref={audioRef} src={audioUrl} preload="auto" /> : null}
            <div className="cinema-hero-actions">
              <SubtitleLanguagePicker
                availableLanguages={availableSubtitleLanguages}
                languages={languages}
                onChange={(next) => {
                  setLanguages(next);
                  updateSubtitleQuery(next);
                }}
                subtitleError={subtitleError}
              />
              <label style={{ display: 'grid', gap: 6, fontSize: '0.82rem' }}>
                Langue audio
                <select
                  className="cinema-lang-select"
                  value={audioLanguage}
                  onChange={(event) => {
                    const query = new URLSearchParams(window.location.search);
                    query.set('aud', event.target.value);
                    window.location.assign(
                      `${publicCinemaUrl(tenantId, token)}/watch/${encodeURIComponent(selected.id)}?${query}`,
                    );
                  }}
                >
                  <option value="original">Audio original</option>
                  {(selected.audio_languages || []).map((item) => (
                    <option key={item.code} value={item.code}>{item.name}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        ) : videos && !error ? (
          <div className="message error">Cette vidéo n’est plus publiée ou n’existe pas.</div>
        ) : null}
      </main>
    );
  }

  return (
    <div className="public-cinema">
      <header className="public-cinema-header">
        <img src="/brand-logo.svg" alt="" />
        <span>Ondertitels</span>
        <span className="public-cinema-label">Service de streaming</span>
      </header>

      <main className="page page--cinema public-cinema-content">
        {error ? <div className="message error">{error}</div> : null}
        {videos === null && !error ? <div className="empty-msg cinema-loading">Chargement du service de streaming…</div> : null}
        {videos?.length === 0 && !error ? (
          <div className="cinema-empty empty-msg">Aucune vidéo publiée dans le service de streaming.</div>
        ) : null}

        {selected ? (
          <>
            <section className="cinema-hero">
              <div className="cinema-hero-bg">
                {selected.cover_url ? <img src={selected.cover_url} alt="" /> : null}
              </div>
              <div className="cinema-hero-content">
                <span className="cinema-kicker">À la une</span>
                <h2>{selected.title || selected.name}</h2>
                <p>{selected.description || 'Contenu publié dans le service de streaming.'}</p>
                <div className="cinema-hero-actions">
                  <SubtitleLanguagePicker
                    availableLanguages={selected.languages || EMPTY_SUBTITLE_LANGUAGES}
                    languages={languages}
                    onChange={(next) => {
                      setLanguages(next);
                      updateSubtitleQuery(next);
                    }}
                  />
                  {(selected.audio_languages || []).length ? (
                    <label style={{ display: 'grid', gap: 6, fontSize: '0.82rem' }}>
                      Langue audio
                      <select
                        className="cinema-lang-select"
                        value={audioLanguage}
                        onChange={(event) => setAudioLanguage(event.target.value)}
                      >
                        <option value="original">Audio original</option>
                        {(selected.audio_languages || []).map((item) => (
                          <option key={item.code} value={item.code}>{item.name}</option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <Button
                    variant="accent"
                    onClick={() => {
                      const query = new URLSearchParams({ aud: audioLanguage });
                      if (languages.length) {
                        languages.forEach((code, index) => query.set(SUBTITLE_QUERY_KEYS[index], code));
                      } else {
                        query.set('lang', 'none');
                      }
                      window.location.assign(
                        `${publicCinemaUrl(tenantId, token)}/watch/${encodeURIComponent(selected.id)}?${query}`,
                      );
                    }}
                  >
                    Lire
                  </Button>
                </div>
              </div>
            </section>
          </>
        ) : null}

        {videos?.length ? (
          <section className="cinema-rows">
            <h2 className="cinema-row-title">Vidéos</h2>
            <div className="cinema-scroller">
              {videos.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`cinema-tile ${item.id === selected?.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                  aria-pressed={item.id === selected?.id}
                >
                  <div className="cinema-thumb">
                    {item.cover_url ? (
                      <img src={item.cover_url} alt="" loading="lazy" />
                    ) : (
                      <span aria-hidden style={{ fontSize: '1.4rem', opacity: 0.7 }}>▶</span>
                    )}
                  </div>
                  <div className="cinema-tile-title">{item.title || item.name}</div>
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </main>
    </div>
  );
}
