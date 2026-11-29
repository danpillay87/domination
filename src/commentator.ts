// Live commentator client. Fully off unless VITE_COMMENTARY_URL is set.
// Cosmetic only: never touches the sim, the lockstep input path or checksums.
// The function URL is the only thing the client knows; the model key lives
// server-side in the edge function.

const URL_RAW = import.meta.env.VITE_COMMENTARY_URL;
const URL: string = typeof URL_RAW === 'string' ? URL_RAW.trim() : '';

export type Beat = 'intro' | 'mid' | 'end' | 'shock' | 'match';

export interface BeatCtx {
  beat: Beat;
  round: { idx: number; name: string; stake: number };
  names: { p: string; l: string };
  score: { p: number; l: number };
  endurance: { p: number; l: number };
  events: string[];
}

const DEADLINE_MS = 1500;

let matchId = '';
let seq = 0;
const prevLines: string[] = [];

export function commentaryOn(): boolean {
  return URL.length > 0;
}

export function resetCommentary(id: string): void {
  matchId = id;
  seq = 0;
  prevLines.length = 0;
}

export function newMatchId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function clean(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const t = s.replace(/\s+/g, ' ').trim().slice(0, 120);
  return t.length ? t.toUpperCase() : null;
}

// Host / single-player only. Calls show() exactly once per beat: the model line
// if it lands inside the deadline, otherwise the scripted line at 1.5 s.
// Returns the seq used (so the host can broadcast it).
export function runBeat(
  ctx: BeatCtx,
  scripted: string,
  show: (line: string, seq: number) => void,
): void {
  if (!URL) return;
  const mySeq = ++seq;
  const id = matchId;
  let shown = false;
  const showOnce = (line: string): void => {
    if (shown) return;
    shown = true;
    if (id !== matchId) return; // match changed underneath us
    if (line) {
      prevLines.push(line);
      if (prevLines.length > 3) prevLines.shift();
    }
    show(line, mySeq);
  };

  const ctrl = new AbortController();
  const timer = window.setTimeout(() => {
    ctrl.abort();
    showOnce(scripted);
  }, DEADLINE_MS);

  const body = {
    v: 1,
    match: id,
    seq: mySeq,
    beat: ctx.beat,
    round: ctx.round,
    names: ctx.names,
    score: ctx.score,
    endurance: {
      p: Math.round(ctx.endurance.p),
      l: Math.round(ctx.endurance.l),
    },
    events: ctx.events.slice(-12).map((e) => e.slice(0, 48)),
    prev: prevLines.slice(-3),
  };

  fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctrl.signal,
  })
    .then((r) => (r.status === 200 ? (r.json() as Promise<{ line?: unknown }>) : null))
    .then((j) => {
      window.clearTimeout(timer);
      showOnce((j && clean(j.line)) || scripted);
    })
    .catch(() => {
      window.clearTimeout(timer);
      showOnce(scripted);
    });
}

// Guest side: accept a host line once per seq, in order.
let lastSaySeq = 0;
export function resetGuestSay(): void {
  lastSaySeq = 0;
}
export function acceptSay(m: Record<string, unknown>): string | null {
  if (typeof m.seq !== 'number' || m.seq <= lastSaySeq) return null;
  const l = clean(m.line);
  if (!l) return null;
  lastSaySeq = m.seq;
  return l;
}
