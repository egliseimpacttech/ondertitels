/**
 * Browser client for ElevenLabs Scribe v3 Live (realtime speech-to-text).
 *
 * The microphone is resampled to 16 kHz mono PCM and streamed over a WebSocket
 * that is opened with a single-use token from our backend, so the API key never
 * reaches the browser. Finished sentences are assembled from the committed,
 * diarized and language-detection events and handed to the caller together with
 * their speaker id and detected language.
 */

export type PreacherLang = 'fr' | 'en';

export type RealtimeConfig = {
  token: string;
  preacherLang: PreacherLang;
  /** Language of the interpreter, or null when there is no interpreter. */
  interpreterLang: string | null;
  keyterms: string[];
};

export type FinishedSegment = {
  text: string;
  /** ISO 639-1 language code, or null when the model did not report one. */
  lang: string | null;
  speaker: string | null;
};

export type PartialUpdate = {
  text: string;
  lang: string | null;
};

type Handlers = {
  onReady: () => void;
  onPartial: (partial: PartialUpdate) => void;
  onSegment: (segment: FinishedSegment) => void;
  onError: (message: string) => void;
  onClose: (unexpected: boolean) => void;
};

/** Default keyterms: church vocabulary the model should recognise. */
export const DEFAULT_KEYTERMS = [
  'Piscine de Siloe',
  'PAB',
  'pasteur Anaclet Bungdi',
  'HED',
  'FGI',
  'Betach',
  'paraklétos',
  'Nayoth',
  'Chara',
  'Ministère Apostolique Impact',
];

const TARGET_SAMPLE_RATE = 16000;
const SAMPLES_PER_CHUNK = 1600; // 100 ms at 16 kHz
const SEGMENT_SETTLE_MS = 900;

const ISO3: Record<string, string> = { fr: 'fra', en: 'eng', nl: 'nld' };
const ISO1: Record<string, string> = { fra: 'fr', fre: 'fr', eng: 'en', nld: 'nl', dut: 'nl' };

export function normalizeLang(code: unknown): string | null {
  if (typeof code !== 'string' || !code.trim()) return null;
  const c = code.trim().toLowerCase().split(/[-_]/)[0];
  return ISO1[c] ?? (c.length === 2 ? c : c.slice(0, 2));
}

export function buildRealtimeUrl(cfg: RealtimeConfig): string {
  const p = new URLSearchParams();
  p.set('model_id', 'scribe_v3_live');
  p.set('token', cfg.token);
  p.set('audio_format', 'pcm_16000');
  p.set('num_channels', '1');
  p.set('language_code', ISO3[cfg.preacherLang] ?? cfg.preacherLang);
  if (cfg.interpreterLang) {
    p.append('secondary_languages', ISO3[cfg.interpreterLang] ?? cfg.interpreterLang);
  }
  p.set('multilang_mode', 'true');
  p.set('commit_strategy', 'turn_prediction');
  p.set('end_of_turn_threshold', '0.85');
  p.set('vad_silence_threshold_secs', '0.8');
  p.set('include_language_detection', 'true');
  p.set('diarize', 'true');
  p.set('infer_speaker_names', 'true');
  p.set('no_verbatim', 'true');
  // filter_background_audio is rejected by ElevenLabs together with diarize.
  for (const term of cfg.keyterms) {
    if (term.trim()) p.append('keyterms', term.trim());
  }
  return `wss://api.elevenlabs.io/v1/speech-to-text/realtime?${p.toString()}`;
}

const WORKLET_SOURCE = `
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ratio = sampleRate / ${TARGET_SAMPLE_RATE};
    this.acc = 0;
    this.count = 0;
    this.carry = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (this.ratio === 1) {
      this.port.postMessage(ch.slice(0));
      return true;
    }
    // Box-filter downsampling: average the input samples of each output slot.
    const out = [];
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.count += 1;
      this.carry += 1;
      if (this.carry >= this.ratio) {
        out.push(this.acc / this.count);
        this.acc = 0;
        this.count = 0;
        this.carry -= this.ratio;
      }
    }
    if (out.length) this.port.postMessage(Float32Array.from(out));
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
`;

function floatToPcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

type Word = { text?: string; type?: string; speaker_id?: string | number | null };

function majoritySpeaker(words: unknown): string | null {
  if (!Array.isArray(words)) return null;
  const counts = new Map<string, number>();
  for (const w of words as Word[]) {
    if (w?.type && w.type !== 'word') continue;
    if (w?.speaker_id === null || w?.speaker_id === undefined) continue;
    const id = String(w.speaker_id);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, n] of counts) {
    if (n > bestCount) {
      best = id;
      bestCount = n;
    }
  }
  return best;
}

function sameText(a: string, b: string): boolean {
  const norm = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
  return norm(a) === norm(b);
}

function takeMatch<T extends { text: string }>(list: T[], text: string): T | undefined {
  const i = list.findIndex((item) => sameText(item.text, text));
  const at = i >= 0 ? i : list.length ? 0 : -1;
  if (at < 0) return undefined;
  return list.splice(at, 1)[0];
}

type PendingSegment = {
  text: string;
  index: number | null;
  lang: string | null;
  langSet: boolean;
  speaker: string | null;
  speakerSet: boolean;
  timer: number;
  done: boolean;
};

const ERROR_TYPES = new Set([
  'error',
  'auth_error',
  'quota_exceeded',
  'commit_throttled',
  'unaccepted_terms',
  'rate_limited',
  'queue_overflow',
  'resource_exhausted',
  'session_time_limit_exceeded',
  'input_error',
  'invalid_request',
  'chunk_size_exceeded',
  'insufficient_audio_activity',
  'transcriber_error',
]);

export class RealtimeScribeSession {
  private ws: WebSocket | null = null;
  private pending: PendingSegment[] = [];
  /** Language results that arrived before their committed_transcript (observed order). */
  private earlyLangs: { text: string; lang: string | null; speaker: string | null }[] = [];
  private merged = new Map<string, string>();
  private closedByUser = false;

  private readonly stream: MediaStream;
  private readonly handlers: Handlers;

  constructor(stream: MediaStream, handlers: Handlers) {
    this.stream = stream;
    this.handlers = handlers;
  }

  private audioCtx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private buffer: number[] = [];

  async start(cfg: RealtimeConfig): Promise<void> {
    this.closedByUser = false;
    await this.startAudio();
    this.connect(cfg);
  }

  /** Open a new WebSocket (after a session limit or network drop) with the same microphone. */
  reconnect(cfg: RealtimeConfig): void {
    this.flushPending();
    this.closedByUser = false;
    this.connect(cfg);
  }

  stop(): void {
    this.closedByUser = true;
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            message_type: 'input_audio_chunk',
            audio_base_64: '',
            commit: true,
            sample_rate: TARGET_SAMPLE_RATE,
          }),
        );
      }
    } catch {
      /* ignore */
    }
    // Give the server a moment to return the last committed sentence.
    const ws = this.ws;
    window.setTimeout(() => ws?.close(), 1500);
    this.node?.disconnect();
    this.node = null;
    void this.audioCtx?.close();
    this.audioCtx = null;
  }

  private async startAudio(): Promise<void> {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    } catch {
      ctx = new AudioContext();
    }
    let source: MediaStreamAudioSourceNode;
    try {
      source = ctx.createMediaStreamSource(this.stream);
    } catch {
      // Some browsers refuse a microphone at a different sample rate.
      await ctx.close();
      ctx = new AudioContext();
      source = ctx.createMediaStreamSource(this.stream);
    }
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const node = new AudioWorkletNode(ctx, 'pcm-capture');
    node.port.onmessage = (event: MessageEvent<Float32Array>) => this.onAudio(event.data);
    source.connect(node);
    // Keep the graph pulling audio without playing it back.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink);
    sink.connect(ctx.destination);
    if (ctx.state === 'suspended') await ctx.resume();
    this.audioCtx = ctx;
    this.node = node;
  }

  private onAudio(samples: Float32Array) {
    for (let i = 0; i < samples.length; i++) this.buffer.push(samples[i]);
    while (this.buffer.length >= SAMPLES_PER_CHUNK) {
      const chunk = Float32Array.from(this.buffer.splice(0, SAMPLES_PER_CHUNK));
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            message_type: 'input_audio_chunk',
            audio_base_64: floatToPcm16Base64(chunk),
            commit: false,
            sample_rate: TARGET_SAMPLE_RATE,
          }),
        );
      }
    }
  }

  private connect(cfg: RealtimeConfig) {
    const ws = new WebSocket(buildRealtimeUrl(cfg));
    this.ws = ws;
    this.pending = [];
    this.earlyLangs = [];
    this.merged.clear();
    ws.onmessage = (event) => {
      try {
        this.onMessage(JSON.parse(String(event.data)));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onerror = () => {
      if (!this.closedByUser) this.handlers.onError('Connexion ElevenLabs interrompue.');
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.flushPending();
      this.handlers.onClose(!this.closedByUser);
    };
  }

  private resolveSpeaker(id: string | null): string | null {
    let cur = id;
    const seen = new Set<string>();
    while (cur !== null && this.merged.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.merged.get(cur) ?? cur;
    }
    return cur;
  }

  private finish(seg: PendingSegment) {
    if (seg.done) return;
    seg.done = true;
    window.clearTimeout(seg.timer);
    this.pending = this.pending.filter((p) => p !== seg);
    if (!seg.text.trim()) return;
    this.handlers.onSegment({
      text: seg.text.trim(),
      lang: seg.lang,
      speaker: this.resolveSpeaker(seg.speaker),
    });
  }

  private flushPending() {
    for (const seg of [...this.pending]) this.finish(seg);
  }

  private maybeFinish(seg: PendingSegment) {
    if (seg.langSet && seg.speakerSet) this.finish(seg);
  }

  private onMessage(msg: Record<string, unknown>) {
    const type = String(msg.message_type ?? '');
    if (ERROR_TYPES.has(type)) {
      const detail = typeof msg.error === 'string' ? msg.error : typeof msg.message === 'string' ? msg.message : '';
      if (type !== 'insufficient_audio_activity') {
        this.handlers.onError(`ElevenLabs (${type})${detail ? ` : ${detail}` : ''}`);
      }
      return;
    }
    switch (type) {
      case 'session_started':
        this.handlers.onReady();
        return;
      case 'partial_transcript':
        this.handlers.onPartial({
          text: typeof msg.text === 'string' ? msg.text : '',
          lang: normalizeLang(msg.language_code),
        });
        return;
      case 'committed_transcript': {
        const seg: PendingSegment = {
          text: typeof msg.text === 'string' ? msg.text : '',
          index: typeof msg.segment_index === 'number' ? msg.segment_index : null,
          lang: null,
          langSet: false,
          speaker: null,
          speakerSet: false,
          timer: 0,
          done: false,
        };
        // Scribe v3 Live sends the language event *before* the committed text.
        const early = takeMatch(this.earlyLangs, seg.text);
        if (early) {
          seg.lang = early.lang;
          seg.langSet = true;
          if (early.speaker !== null) {
            seg.speaker = early.speaker;
            seg.speakerSet = true;
          }
        }
        seg.timer = window.setTimeout(() => this.finish(seg), SEGMENT_SETTLE_MS);
        this.pending.push(seg);
        this.handlers.onPartial({ text: '', lang: null });
        return;
      }
      case 'diarized_transcript': {
        const idx = typeof msg.segment_index === 'number' ? msg.segment_index : null;
        const seg =
          (idx !== null ? this.pending.find((p) => p.index === idx) : undefined) ??
          this.pending.find((p) => !p.speakerSet);
        if (!seg) return;
        seg.speaker = majoritySpeaker(msg.words);
        seg.speakerSet = true;
        this.maybeFinish(seg);
        return;
      }
      case 'committed_transcript_with_timestamps': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        const lang = normalizeLang(msg.language_code);
        const spk = majoritySpeaker(msg.words);
        const open = this.pending.filter((p) => !p.langSet);
        const seg = open.find((p) => sameText(p.text, text));
        if (!seg) {
          this.earlyLangs.push({ text, lang, speaker: spk });
          if (this.earlyLangs.length > 20) this.earlyLangs.shift();
          return;
        }
        seg.lang = lang;
        seg.langSet = true;
        if (!seg.speakerSet && spk !== null) {
          seg.speaker = spk;
          seg.speakerSet = true;
        }
        this.maybeFinish(seg);
        return;
      }
      case 'speakers_merged':
        if (msg.from_speaker_id !== undefined && msg.to_speaker_id !== undefined) {
          this.merged.set(String(msg.from_speaker_id), String(msg.to_speaker_id));
        }
        return;
      default:
        return;
    }
  }
}

/**
 * Decides which sentences belong to the interpreter. Tracks, per speaker, which
 * language they mostly speak; the speaker who mostly speaks the interpreter's
 * language is the interpreter, whatever number the model gave them.
 */
export class InterpreterFilter {
  private stats = new Map<string, Map<string, number>>();

  reset() {
    this.stats.clear();
  }

  private interpreterSpeaker(interpreterLang: string): string | null {
    let best: string | null = null;
    let bestShare = 0;
    for (const [speaker, langs] of this.stats) {
      let total = 0;
      for (const n of langs.values()) total += n;
      if (total < 2) continue;
      const share = (langs.get(interpreterLang) ?? 0) / total;
      if (share >= 0.6 && share > bestShare) {
        best = speaker;
        bestShare = share;
      }
    }
    return best;
  }

  /** Returns true when the sentence should be hidden (spoken by the interpreter). */
  isInterpreter(seg: FinishedSegment, preacherLang: string, interpreterLang: string): boolean {
    if (seg.speaker !== null && seg.lang) {
      const langs = this.stats.get(seg.speaker) ?? new Map<string, number>();
      langs.set(seg.lang, (langs.get(seg.lang) ?? 0) + 1);
      this.stats.set(seg.speaker, langs);
    }
    if (seg.lang === interpreterLang) return true;
    if (seg.lang === preacherLang) return false;
    const interp = this.interpreterSpeaker(interpreterLang);
    return seg.speaker !== null && seg.speaker === interp;
  }
}
