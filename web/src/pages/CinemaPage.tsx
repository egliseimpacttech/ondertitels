import { useCallback, useEffect, useMemo, useState } from 'react';
import { ensureIdToken } from '@/lib/firebase';
import { apiBase, apiFetch, apiJson } from '@/lib/api';
import type { CinemaCatalog, CinemaItem } from '@/types';
import { Button } from '@/components/ui/Button';
import { useAuth } from '@/context/AuthContext';

type CinemaShareLink = {
  tenant_id: string;
  token: string | null;
};

const MAX_SUBTITLE_LANGUAGES = 4;

function cinemaShareUrl(tenantId: string, token: string) {
  return `${window.location.origin}/share/cinema/${encodeURIComponent(tenantId)}/${encodeURIComponent(token)}`;
}

async function loadCoverUrl(coverPath?: string): Promise<string | null> {
  if (!coverPath) return null;
  try {
    const res = await apiFetch(`${apiBase}${coverPath}`);
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

function CinemaThumb({ item }: { item: CinemaItem }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    void (async () => {
      objectUrl = await loadCoverUrl(item.cover_url);
      if (alive) setUrl(objectUrl);
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item.cover_url]);

  const icon = item.kind === 'ebook' ? '📖' : item.kind === 'audio' ? '🎵' : '▶';
  return (
    <div className="cinema-thumb">
      {url ? <img src={url} alt="" /> : <span style={{ fontSize: '1.4rem', opacity: 0.7 }}>{icon}</span>}
    </div>
  );
}

export function CinemaPage({ embedded = false }: { embedded?: boolean }) {
  const { isAdmin } = useAuth();
  const [catalog, setCatalog] = useState<CinemaCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [featuredId, setFeaturedId] = useState('');
  const [subtitleLanguages, setSubtitleLanguages] = useState<string[]>([]);
  const [audioLang, setAudioLang] = useState('original');
  const [heroCover, setHeroCover] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState('');
  const [shareMessage, setShareMessage] = useState('');
  const [shareError, setShareError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) {
      setShareUrl('');
      return;
    }

    let active = true;
    void apiJson<CinemaShareLink>(`${apiBase}/api/cinema/share-link`)
      .then(({ tenant_id, token }) => {
        if (active && token) setShareUrl(cinemaShareUrl(tenant_id, token));
      })
      .catch((cause: unknown) => {
        if (active) {
          setShareError(cause instanceof Error ? cause.message : 'Impossible de charger le lien.');
        }
      });
    return () => {
      active = false;
    };
  }, [isAdmin]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await apiJson<CinemaCatalog>(`${apiBase}/api/cinema/catalog`);
      setCatalog(data);
      const all = [
        ...(data.featured ? [data.featured] : []),
        ...(data.videos || []),
        ...(data.ebooks || []),
        ...(data.audios || []),
      ];
      setFeaturedId((prev) => {
        if (prev && all.some((x) => x.id === prev)) return prev;
        return data.featured?.id || all[0]?.id || '';
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erreur');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const allItems = useMemo(() => {
    if (!catalog) return [] as CinemaItem[];
    const map = new Map<string, CinemaItem>();
    for (const x of [
      ...(catalog.featured ? [catalog.featured] : []),
      ...(catalog.videos || []),
      ...(catalog.ebooks || []),
      ...(catalog.audios || []),
    ]) {
      if (x?.id) map.set(x.id, x);
    }
    return Array.from(map.values());
  }, [catalog]);

  const featured = allItems.find((x) => x.id === featuredId) || allItems[0] || null;

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    void (async () => {
      objectUrl = await loadCoverUrl(featured?.cover_url);
      if (alive) setHeroCover(objectUrl);
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [featured?.cover_url, featured?.id]);

  useEffect(() => {
    const first = featured?.languages?.[0]?.code;
    setSubtitleLanguages(first ? [first] : []);
    setAudioLang('original');
  }, [featured?.id, featured?.languages]);

  async function watch(item: CinemaItem, subtitleCodes: string[], audioCode: string) {
    const tok = await ensureIdToken();
    if (!tok) {
      alert('Connexion requise');
      return;
    }
    const kind = item.kind || 'video';
    if (kind === 'ebook') {
      window.open(`${apiBase}/api/cinema/read/${encodeURIComponent(item.id)}?token=${encodeURIComponent(tok)}`, '_blank');
      return;
    }
    if (kind === 'audio') {
      window.open(
        `${apiBase}/api/cinema/listen/${encodeURIComponent(item.id)}?token=${encodeURIComponent(tok)}`,
        '_blank',
      );
      return;
    }
    const q = new URLSearchParams();
    if (subtitleCodes.length) {
      subtitleCodes.slice(0, MAX_SUBTITLE_LANGUAGES).forEach((code, index) => {
        q.set(index === 0 ? 'lang' : `lang${index + 1}`, code);
      });
    } else {
      q.set('lang', 'none');
    }
    q.set('aud', audioCode || 'original');
    q.set('token', tok);
    window.location.href = `${apiBase}/api/cinema/watch/${encodeURIComponent(item.id)}?${q.toString()}`;
  }

  async function copyPublicLink() {
    setShareError(null);
    setShareMessage('');
    try {
      const { tenant_id, token } = await apiJson<CinemaShareLink>(
        `${apiBase}/api/cinema/share-link`,
        { method: 'POST' },
      );
      if (!token) throw new Error('Impossible de créer le lien public.');
      const url = cinemaShareUrl(tenant_id, token);
      setShareUrl(url);
      try {
        await navigator.clipboard.writeText(url);
        setShareMessage('Lien copié. Toute personne qui le possède peut regarder les vidéos publiées.');
      } catch {
        setShareMessage('Lien prêt : copiez-le depuis le champ ci-dessous.');
      }
    } catch (cause) {
      setShareError(cause instanceof Error ? cause.message : 'Impossible de créer le lien public.');
    }
  }

  async function revokePublicLink() {
    if (!window.confirm('Désactiver ce lien public ? Les anciens liens ne fonctionneront plus.')) {
      return;
    }
    setShareError(null);
    setShareMessage('');
    try {
      await apiJson(`${apiBase}/api/cinema/share-link`, { method: 'DELETE' });
      setShareUrl('');
      setShareMessage('Lien public désactivé.');
    } catch (cause) {
      setShareError(cause instanceof Error ? cause.message : 'Impossible de désactiver le lien.');
    }
  }

  const videos = catalog?.videos || [];
  const ebooks = catalog?.ebooks || [];
  const audios = catalog?.audios || [];

  return (
    <div className={embedded ? 'cinema-embedded' : 'page page--cinema'}>
      {isAdmin ? (
        <section className="cinema-share-panel">
          <div>
            <h2>Partager le service de streaming</h2>
            <p>Le lien donne accès uniquement aux vidéos publiées, à leurs sous-titres et aux pistes audio associées.</p>
            <p>Quiconque possède ce lien peut le transmettre et regarder ces vidéos.</p>
          </div>
          <div className="cinema-share-actions">
            <Button variant="secondary" size="sm" onClick={() => void copyPublicLink()}>
              Copier le lien public
            </Button>
            {shareUrl ? (
              <Button variant="danger" size="sm" onClick={() => void revokePublicLink()}>
                Désactiver le lien
              </Button>
            ) : null}
          </div>
          {shareUrl ? (
            <input
              className="cinema-share-url"
              type="text"
              readOnly
              value={shareUrl}
              onFocus={(event) => event.currentTarget.select()}
              aria-label="Lien public du service de streaming"
            />
          ) : null}
          {shareMessage ? <p className="cinema-share-message" role="status">{shareMessage}</p> : null}
          {shareError ? <div className="message error">{shareError}</div> : null}
        </section>
      ) : null}
      {error ? <div className="message error" style={{ margin: 24 }}>{error}</div> : null}
      {!catalog && !error ? (
        <div className="empty-msg cinema-loading">Chargement du service de streaming…</div>
      ) : null}

      {featured ? (
        <section className="cinema-hero">
          <div className="cinema-hero-bg">{heroCover ? <img src={heroCover} alt="" /> : null}</div>
          <div className="cinema-hero-content">
            <span className="cinema-kicker">À la une</span>
            <h2>{featured.title || featured.name}</h2>
            <p>{featured.description || 'Contenu publié dans le service de streaming.'}</p>
            <div className="cinema-hero-actions">
              {(featured.kind || 'video') === 'video' ? (
                <>
                  {(featured.languages || []).length ? (
                    <fieldset className="cinema-subtitle-picker">
                      <legend>Sous-titres (jusqu’à {MAX_SUBTITLE_LANGUAGES} langues)</legend>
                      {(featured.languages || []).map((item) => {
                        const selected = subtitleLanguages.includes(item.code);
                        return (
                          <label className="cinema-subtitle-option" key={item.code}>
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={!selected && subtitleLanguages.length >= MAX_SUBTITLE_LANGUAGES}
                              onChange={() => setSubtitleLanguages((current) =>
                                selected
                                  ? current.filter((code) => code !== item.code)
                                  : [...current, item.code],
                              )}
                            />
                            <span>{item.name}</span>
                          </label>
                        );
                      })}
                      <span className="cinema-subtitle-picker-hint">
                        Aucune case cochée : aucun sous-titre.
                      </span>
                    </fieldset>
                  ) : null}
                  {(featured.audio_languages || []).length ? (
                    <label style={{ display: 'grid', gap: 6, fontSize: '0.82rem' }}>
                      Langue audio
                      <select
                        className="cinema-lang-select"
                        value={audioLang}
                        onChange={(event) => setAudioLang(event.target.value)}
                      >
                        <option value="original">Audio original</option>
                        {(featured.audio_languages || []).map((audio) => (
                          <option key={audio.code} value={audio.code}>
                            {audio.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </>
              ) : null}
              <Button variant="accent" onClick={() => void watch(featured, subtitleLanguages, audioLang)}>
                {(featured.kind || 'video') === 'audio'
                  ? 'Lire l’audio'
                  : (featured.kind || 'video') === 'ebook'
                    ? 'Lire le texte'
                    : 'Lire'}
              </Button>
            </div>
          </div>
        </section>
      ) : catalog ? (
        <div className="cinema-empty empty-msg">Aucun contenu publié dans le service de streaming pour le moment.</div>
      ) : null}

      <div className="cinema-rows">
        {[
          { title: 'Vidéos', items: videos },
          { title: 'E-books', items: ebooks },
          { title: 'Audios', items: audios },
        ].map((row) =>
          row.items.length ? (
            <section key={row.title}>
              <h3 className="cinema-row-title">{row.title}</h3>
              <div className="cinema-scroller">
                {row.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="cinema-tile"
                    onClick={() => setFeaturedId(item.id)}
                  >
                    <CinemaThumb item={item} />
                    <div className="cinema-tile-title">{item.title || item.name}</div>
                  </button>
                ))}
              </div>
            </section>
          ) : null,
        )}
      </div>
    </div>
  );
}
