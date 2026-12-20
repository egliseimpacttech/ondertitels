import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { Mic, MicOff, Radio, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { LangGrid } from '@/components/ui/LangGrid';
import { apiBase, apiFetch, apiJson, readErrorDetail } from '@/lib/api';
import { TARGET_LANGUAGES } from '@/lib/languages';
import {
  DEFAULT_KEYTERMS,
  InterpreterFilter,
  RealtimeScribeSession,
  type FinishedSegment,
  type PreacherLang,
  type RealtimeConfig,
} from '@/lib/realtimeScribe';

type LiveLine = {
  id: string;
  source: string;
  translation: string | null;
  filtered: boolean;
  failed?: boolean;
};

const PREACHER_OPTIONS: { code: PreacherLang; label: string; interpreter: string; interpreterLabel: string }[] = [
  { code: 'fr', label: 'Français', interpreter: 'nl', interpreterLabel: 'néerlandais' },
  { code: 'en', label: 'Anglais', interpreter: 'fr', interpreterLabel: 'français' },
];

const MAX_RECONNECTS = 5;

type WakeLockSentinelLike = { release: () => Promise<void> };

export function LiveTranslatePage() {
  const [listening, setListening] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [targetLang, setTargetLang] = useState<string[]>(['nl']);
  const [preacherLang, setPreacherLang] = useState<PreacherLang>('fr');
  const [interpreterOn, setInterpreterOn] = useState(true);
  const [showFiltered, setShowFiltered] = useState(false);
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [partial, setPartial] = useState('');
  const [filteredCount, setFilteredCount] = useState(0);

  const sessionRef = useRef<RealtimeScribeSession | null>(null);
  const mediaRef = useRef<MediaStream | null>(null);
  const listeningRef = useRef(false);
  const reconnectsRef = useRef(0);
  const filterRef = useRef(new InterpreterFilter());
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const preacher = PREACHER_OPTIONS.find((p) => p.code === preacherLang) ?? PREACHER_OPTIONS[0];
  const settingsRef = useRef({
    target: targetLang[0] || 'nl',
    preacherLang,
    interpreterLang: preacher.interpreter,
    interpreterOn,
  });
  useEffect(() => {
    settingsRef.current = {
      target: targetLang[0] || 'nl',
      preacherLang,
      interpreterLang: preacher.interpreter,
      interpreterOn,
    };
  }, [targetLang, preacherLang, preacher.interpreter, interpreterOn]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [lines, partial]);

  // On phones the error banner sits in the transcript panel below the settings.
  useEffect(() => {
    if (error && window.matchMedia('(max-width: 959px)').matches) {
      scrollRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [error]);

  const translateLine = useCallback(async (id: string, text: string) => {
    const { target, preacherLang: source } = settingsRef.current;
    try {
      const fd = new FormData();
      fd.append('text', text);
      fd.append('target_lang', target);
      fd.append('source_lang', source);
      const res = await apiFetch(`${apiBase}/api/live/translate-text`, { method: 'POST', body: fd });
      if (!res.ok) throw new Error(await readErrorDetail(res));
      const data = (await res.json()) as { translation?: string };
      setLines((prev) =>
        prev.map((l) => (l.id === id ? { ...l, translation: (data.translation || text).trim() } : l)),
      );
    } catch (e) {
      setLines((prev) =>
        prev.map((l) =>
          l.id === id
            ? { ...l, translation: e instanceof Error ? e.message : 'Traduction échouée', failed: true }
            : l,
        ),
      );
    }
  }, []);

  const onSegment = useCallback(
    (seg: FinishedSegment) => {
      const { preacherLang: src, interpreterLang, interpreterOn: interp } = settingsRef.current;
      const filtered = interp && filterRef.current.isInterpreter(seg, src, interpreterLang);
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setLines((prev) => [...prev, { id, source: seg.text, translation: null, filtered }]);
      if (filtered) {
        setFilteredCount((n) => n + 1);
        return;
      }
      void translateLine(id, seg.text);
    },
    [translateLine],
  );

  const fetchConfig = useCallback(async (): Promise<RealtimeConfig> => {
    const { token } = await apiJson<{ token: string }>(`${apiBase}/api/live/realtime-token`, {
      method: 'POST',
    });
    const s = settingsRef.current;
    return {
      token,
      preacherLang: s.preacherLang,
      interpreterLang: s.interpreterOn ? s.interpreterLang : null,
      keyterms: DEFAULT_KEYTERMS,
    };
  }, []);

  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = null;
  }, []);

  const stopListening = useCallback(() => {
    listeningRef.current = false;
    setListening(false);
    setConnected(false);
    setPartial('');
    sessionRef.current?.stop();
    sessionRef.current = null;
    mediaRef.current?.getTracks().forEach((t) => t.stop());
    mediaRef.current = null;
    releaseWakeLock();
  }, [releaseWakeLock]);

  const startListening = useCallback(async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Micro non disponible dans ce navigateur.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      mediaRef.current = stream;
      filterRef.current.reset();
      reconnectsRef.current = 0;
      listeningRef.current = true;
      setListening(true);

      const session = new RealtimeScribeSession(stream, {
        onReady: () => {
          reconnectsRef.current = 0;
          setConnected(true);
        },
        onPartial: (p) => {
          const { interpreterOn: interp, interpreterLang } = settingsRef.current;
          setPartial(interp && p.lang === interpreterLang ? '' : p.text);
        },
        onSegment,
        onError: (message) => setError(message),
        onClose: (unexpected) => {
          setConnected(false);
          if (!unexpected || !listeningRef.current) return;
          if (reconnectsRef.current >= MAX_RECONNECTS) {
            setError('Connexion perdue. Appuyez sur Démarrer pour réessayer.');
            stopListening();
            return;
          }
          reconnectsRef.current += 1;
          window.setTimeout(() => {
            if (!listeningRef.current) return;
            void fetchConfig()
              .then((cfg) => sessionRef.current?.reconnect(cfg))
              .catch((e: unknown) => {
                setError(e instanceof Error ? e.message : 'Reconnexion impossible.');
                stopListening();
              });
          }, 1000);
        },
      });
      sessionRef.current = session;
      await session.start(await fetchConfig());

      try {
        const wl = (navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
        }).wakeLock;
        if (wl) wakeLockRef.current = await wl.request('screen');
      } catch {
        /* screen may still dim; not critical */
      }

      if (window.matchMedia('(max-width: 959px)').matches) {
        window.setTimeout(() => {
          scrollRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Impossible d’accéder au micro. Vérifiez les permissions.',
      );
      stopListening();
    }
  }, [fetchConfig, onSegment, stopListening]);

  useEffect(() => () => stopListening(), [stopListening]);

  const targetLabel =
    TARGET_LANGUAGES.find((l) => l.code === targetLang[0])?.label || targetLang[0];
  const visibleLines = showFiltered ? lines : lines.filter((l) => !l.filtered);
  const statusText = !listening
    ? 'Prêt.'
    : connected
      ? partial
        ? 'Transcription en cours…'
        : 'À l’écoute…'
      : 'Connexion…';

  return (
    <div className="page page--wide">
      <motion.section
        className="hero-band live-hero"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
      >
        <p className="hero-kicker">Culte en direct</p>
        <h1>Traduction live</h1>
        <p>
          Transcription en continu avec ElevenLabs Scribe v3 Live. L’interprète peut être filtré
          automatiquement.
        </p>
      </motion.section>

      <section className={`live-layout ${listening ? 'is-listening' : ''}`}>
        <aside className="panel live-controls">
          <div className="panel-head">
            <div className="panel-icon">
              <Radio size={18} />
            </div>
            <div>
              <h2 className="panel-title" style={{ margin: 0 }}>
                Réglages
              </h2>
              <p className="panel-desc" style={{ marginBottom: 0 }}>
                Prédicateur, interprète & traduction
              </p>
            </div>
          </div>

          <fieldset>
            <legend>Langue du prédicateur</legend>
            <div className="lang-grid">
              {PREACHER_OPTIONS.map((opt) => (
                <label key={opt.code}>
                  <input
                    type="radio"
                    name="livePreacher"
                    checked={preacherLang === opt.code}
                    disabled={listening}
                    onChange={() => setPreacherLang(opt.code)}
                  />
                  {opt.label}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="live-interpreter">
            <legend>Interprète</legend>
            <label>
              <input
                type="checkbox"
                checked={interpreterOn}
                onChange={(e) => setInterpreterOn(e.target.checked)}
              />
              Filtrer l’interprète ({preacher.interpreterLabel})
            </label>
          </fieldset>

          <fieldset>
            <legend>Langue de traduction</legend>
            <LangGrid
              selected={targetLang}
              onChange={(codes) => setTargetLang(codes.length ? [codes[codes.length - 1]] : ['nl'])}
              mode="radio"
              name="liveTarget"
            />
          </fieldset>

          <div className="live-mic-row">
            {!listening ? (
              <Button onClick={() => void startListening()}>
                <Mic size={18} /> Démarrer
              </Button>
            ) : (
              <Button variant="danger" onClick={stopListening}>
                <MicOff size={18} /> Arrêter
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={!lines.length && !error}
              onClick={() => {
                setLines([]);
                setFilteredCount(0);
                setError(null);
              }}
            >
              <Trash2 size={16} /> Effacer
            </Button>
          </div>

          <div className={`live-status ${listening ? 'live' : ''} ${partial ? 'busy' : ''}`}>
            <span className="live-status-dot" aria-hidden />
            <span>{statusText}</span>
          </div>
          {listening && interpreterOn ? (
            <label className="live-show-filtered">
              <input
                type="checkbox"
                checked={showFiltered}
                onChange={(e) => setShowFiltered(e.target.checked)}
              />
              Montrer l’interprète ({filteredCount})
            </label>
          ) : null}
          {error ? <div className="message error">{error}</div> : null}
          <p className="live-note">
            Pour un culte : micro près de la chaire, {preacher.label} → {targetLabel}. Les phrases de
            l’interprète en {preacher.interpreterLabel} sont masquées quand le filtre est actif.
          </p>
        </aside>

        <div className="live-stream panel" ref={scrollRef}>
          <div className="live-stream-head">
            <span>Original</span>
            <span>{targetLabel}</span>
          </div>
          {listening || error ? (
            <div className={`live-stream-status ${error ? 'is-error' : ''}`} role="status">
              {error ?? statusText}
            </div>
          ) : null}
          {!visibleLines.length && !partial ? (
            <div className="live-empty">
              {listening
                ? 'Parlez clairement… les phrases apparaîtront ici.'
                : 'Appuyez sur Démarrer pour commencer la traduction live.'}
            </div>
          ) : (
            <ul className="live-lines">
              {visibleLines.map((line) => (
                <li key={line.id} className={`live-line ${line.filtered ? 'is-filtered' : ''}`}>
                  <p className="live-line-source">{line.source}</p>
                  <p className={`live-line-target ${line.failed ? 'is-failed' : ''}`}>
                    {line.filtered ? '— interprète —' : (line.translation ?? '…')}
                  </p>
                </li>
              ))}
              {partial ? (
                <li className="live-line is-partial">
                  <p className="live-line-source">{partial}</p>
                  <p className="live-line-target">…</p>
                </li>
              ) : null}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
