import { useEffect, useMemo, useState } from 'react';
import type { CinemaItem } from '@/types';

type Props = {
  tenantId: string;
  token: string;
};

function publicCinemaApi(tenantId: string, token: string) {
  return `/api/public/cinema/${encodeURIComponent(tenantId)}/${encodeURIComponent(token)}`;
}

export function PublicCinemaPage({ tenantId, token }: Props) {
  const apiPath = useMemo(() => publicCinemaApi(tenantId, token), [tenantId, token]);
  const [videos, setVideos] = useState<CinemaItem[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [language, setLanguage] = useState('none');
  const [error, setError] = useState<string | null>(null);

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
        setSelectedId(items[0]?.id || '');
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
  }, [apiPath]);

  const selected = videos?.find((item) => item.id === selectedId) || videos?.[0] || null;

  useEffect(() => {
    setLanguage(selected?.languages?.[0]?.code || 'none');
  }, [selected?.id, selected?.languages]);

  const videoUrl = selected
    ? `${apiPath}/video/${encodeURIComponent(selected.id)}`
    : '';
  const subtitleUrl =
    selected && language !== 'none'
      ? `${apiPath}/vtt/${encodeURIComponent(selected.id)}/${encodeURIComponent(language)}`
      : '';

  return (
    <div className="public-cinema">
      <header className="public-cinema-header">
        <img src="/brand-logo.svg" alt="" />
        <span>Ondertitels</span>
        <span className="public-cinema-label">Cinéma</span>
      </header>

      <main className="page page--cinema public-cinema-content">
        <div className="public-cinema-intro">
          <p className="cinema-kicker">Contenu partagé</p>
          <h1>Cinéma</h1>
          <p>Regardez les vidéos publiées et choisissez une langue de sous-titres.</p>
        </div>

        {error ? <div className="message error">{error}</div> : null}
        {videos === null && !error ? <div className="empty-msg">Chargement du Cinéma…</div> : null}
        {videos?.length === 0 && !error ? (
          <div className="cinema-empty empty-msg">Aucune vidéo publiée dans le Cinéma.</div>
        ) : null}

        {selected ? (
          <section className="public-cinema-player">
            <div className="public-cinema-player-heading">
              <div>
                <h2>{selected.title || selected.name}</h2>
                {selected.description ? <p>{selected.description}</p> : null}
              </div>
              <label>
                Sous-titres
                <select
                  className="cinema-lang-select"
                  value={language}
                  onChange={(event) => setLanguage(event.target.value)}
                >
                  <option value="none">Aucun</option>
                  {(selected.languages || []).map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <video key={selected.id} controls playsInline preload="metadata">
              <source src={videoUrl} />
              {subtitleUrl ? (
                <track
                  key={language}
                  kind="subtitles"
                  src={subtitleUrl}
                  srcLang={language}
                  label={selected.languages?.find((item) => item.code === language)?.name || language}
                  default
                />
              ) : null}
            </video>
          </section>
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
