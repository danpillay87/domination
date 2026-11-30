import { buildLadder, dollars, type Round } from './countries';
import {
  initInput, mouse, consumeFire, consumePresses, key, rumble, pollPad,
  pushPress, touch, initTouch, consumeTouchFire, testVibration,
} from './input';
import {
  newDuel, step, mulberry32,
  type DuelState, type Side, type SideInputs,
} from './sim';
import { Croupier, TAUNTS, pick } from './ai';
import {
  initRender, showAttract, buildRound, drawFrame, ndcToWorld, shake, resize, setIntro, setCrt, viewInfo, setStage, hitJuice,
  renderStats,
} from './render';
import {
  initAudio, announce, sfx, startDrone, stopDrone, startAlarm, stopAlarm, announceRound,
  startMusic, stopMusic, startTitleMusic, stopTitleMusic, setMuted,
} from './audio';
import { initAuth, signedIn, signInGoogle, signOut, recordMatch, topLedger } from './auth';
import { initHaptics, phoneConnected, phoneHeld, sendShock } from './haptics';
import { netInit, netOn, netSend, netJoin, netLeave, netMode, type NetMsg } from './net';
import {
  commentaryOn, runBeat, resetCommentary, newMatchId, acceptSay, resetGuestSay, type Beat,
} from './commentator';
import QRCode from 'qrcode';
import { LADDER } from './countries';
import { shockImminent, snapTouchAim, SNAP_PX } from './warn';

type Phase = 'attract' | 'intro' | 'duel' | 'shock' | 'offer' | 'over';

const $ = (id: string) => document.getElementById(id)!;
const ui = {
  marquee: $('marquee'),
  cashP: $('cashP'),
  cashL: $('cashL'),
  endP: $('endP').querySelector('.endbar') as HTMLElement,
  endL: $('endL').querySelector('.endbar') as HTMLElement,
  center: $('centerMsg'),
  sub: $('subMsg'),
  taunt: $('taunt'),
  help: $('help'),
  flash: $('shockFlash'),
};

// DOM writes only when the value actually changed — the HUD was being
// rewritten at 60Hz. setTxt compares live DOM; setHTML caches the last string.
function setTxt(el: HTMLElement, s: string): void {
  if (el.textContent !== s) el.textContent = s;
}
const htmlCache = new WeakMap<HTMLElement, string>();
function setHTML(el: HTMLElement, s: string): void {
  if (htmlCache.get(el) !== s) {
    htmlCache.set(el, s);
    el.innerHTML = s;
  }
}

// Help line: essential lines (reminders, results) stay visible in short windows; the
// long controls hint is dropped there by CSS.
function setHelp(text: string, essential: boolean, alert = false): void {
  setTxt(ui.help, text);
  if (essential) ui.help.dataset.p = '1';
  else delete ui.help.dataset.p;
  ui.help.classList.toggle('alert', alert);
}

function setBtn(id: string, label: string | null, kbd: string | null, k: string, disabled: boolean): void {
  const b = document.getElementById(id) as HTMLButtonElement;
  const l = b.querySelector('.lbl') as HTMLElement | null;
  if (l && label !== null) setTxt(l, label);
  const kb = b.querySelector('.kbd') as HTMLElement | null;
  if (kb && kbd !== null) setTxt(kb, kbd);
  if (b.dataset.k !== k) b.dataset.k = k;
  if (b.disabled !== disabled) b.disabled = disabled;
}

// Short-lived message on the title (vibration test result).
let toastMsg = '';
let toastUntil = 0;
let menuHot = false; // a mouse is over the menu: never start the demo under it
const controlsHint = (): string =>
  IS_TOUCH
    ? '' // the on-screen pads say it; the field gets the space
    : 'CLICK: FIRE LASER · A/D: SHIELD · 1,2: MISSILES · IF SHOCKED, HOLD SPACE';
const shockSub = (secs: number): string => `${secs}s — LET GO AND YOU LOSE EVERYTHING`;

const SIM_DT = 1 / 60;
let phase: Phase = 'attract';
let phaseT = 0;
let roundIdx = 0;
let matchRounds: Round[] = [];
let cash: Record<Side, number> = { p: 0, l: 0 };
let endurance: Record<Side, number> = { p: 100, l: 100 };
let duel: DuelState | null = null;
let croupier: Croupier | null = null;
// Cosmetic RNG for taunt picks - kept off the sim RNG so the sim stream never depends on taunts.
const cosmetic = (): number => Math.random();
let rng = mulberry32(7);
let presses = new Set<string>();
let pressSeq: string[] = []; // ordered, duplicates kept — text entry needs both
let shock: {
  victim: Side;
  drain: number;
  t: number;
  dur: number;
  outcome: 'release' | 'collapse' | 'endured' | null;
  rumbleAt: number;
} | null = null;
let matchWon = false;
// Double-or-quits: how many times the current rung has been doubled (1 = never). Single-player only.
let dq = 1;
const DQ_MAX = 4; // at most two doublings per rung
const OFFER_SECS = 8;
let warnT = 0; // "missile inbound" banner countdown
let prevCroupierAmmo = 2;
let lastBeepSecond = -1;
let quipShown = false;

// Attract: cycle title globe ↔ AI-vs-AI demonstration, like a real cabinet.
let attractMode: 'title' | 'demo' = 'title';
let demo: { duel: DuelState; aiP: Croupier; aiL: Croupier; rng: () => number; round: Round } | null = null;

// Gamepad reticle lives in world coords; last-moved device owns the reticle.
const padRet = { x: 0, y: 0 };
let lastDevice: 'mouse' | 'pad' = 'mouse';
let currentReticle: { x: number; y: number } | null = null;

// Multiplayer: lockstep over the relay. Host plays the bottom seat, guest plays
// the Croupier's seat (top). Inputs for tick T are exchanged at T - INPUT_DELAY.
const INPUT_DELAY = 8; // ticks of input latency budget — covers cloud-relay RTT + send cadence
const REDUNDANCY = 12; // each input message carries this many trailing ticks — heals dropped messages
let mp: { role: 'host' | 'guest'; mySide: Side; seed: number } | null = null;
let mpWait: 'hosting' | 'entering' | 'joining' | null = null;
let tableCode = '';
let codeBuf = '';

function makeTableCode(): string {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O — they read badly on a CRT
  let c = '';
  for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)];
  return c;
}
let mpHelloTimer: number | null = null;
let duelTick = 0;
let stallT = 0;
let stallResendAt = 0;
const inBuf: Record<Side, Map<number, SideInputs>> = { p: new Map(), l: new Map() };
let mpShockResult: { outcome: 'release' | 'collapse' | 'endured'; endurance: number } | null = null;
const mySums = new Map<number, number>();

// --- live commentator (cosmetic only; off unless VITE_COMMENTARY_URL is set) ---
let cmtEvents: string[] = [];
let cmtLastMidT = -99;
let cmtPrev = { strikesP: 0, strikesL: 0, ammoP: 2, ammoL: 2 };
let shockBeatDone = false;

function scriptedNow(text: string): string {
  return commentaryOn() ? '' : text;
}

function showLine(line: string): void {
  ui.taunt.textContent = line;
  if (line) announce(line); // respects the existing mute
}

function sayBeat(beat: Beat, scripted: string): void {
  if (!commentaryOn() || (mp && mp.role === 'guest')) return;
  const r = matchRounds[roundIdx];
  if (!r) return;
  const sid = mp ? mp.seed : null;
  runBeat(
    {
      beat,
      round: { idx: roundIdx, name: r.name, stake: r.stake },
      names: { p: names.p, l: names.l },
      score: { p: cash.p, l: cash.l },
      endurance: { p: endurance.p, l: endurance.l },
      events: cmtEvents.splice(0),
    },
    scripted,
    (line, seq) => {
      showLine(line);
      // Cosmetic broadcast, outside lockstep: guests only display it.
      if (sid !== null && mp && mp.seed === sid) netSend({ t: 'mp-say', sid, seq, line });
    },
  );
}

function trackDuelEvents(d: DuelState): void {
  const add = (e: string) => {
    cmtEvents.push(e);
    if (cmtEvents.length > 12) cmtEvents.shift();
  };
  if (d.strikes.p > cmtPrev.strikesP) add(`${names.p} LANDED A STRIKE`);
  if (d.strikes.l > cmtPrev.strikesL) add(`${names.l} LANDED A STRIKE`);
  if (d.ammo.p < cmtPrev.ammoP) add(`${names.p} LAUNCHED A MISSILE`);
  if (d.ammo.l < cmtPrev.ammoL) add(`${names.l} LAUNCHED A MISSILE`);
  if (!d.over) for (const ev of d.events) if (ev === 'boom') add('A MISSILE WAS BLOCKED');
  cmtPrev = { strikesP: d.strikes.p, strikesL: d.strikes.l, ammoP: d.ammo.p, ammoL: d.ammo.l };
}

function my(): Side {
  return mp ? mp.mySide : 'p';
}

function oppName(): string {
  return mp ? names[my() === 'p' ? 'l' : 'p'] : 'CROUPIER';
}

const NEUTRAL: SideInputs = { shieldDir: 0, fireAt: null, launch: false };

function stopHello(): void {
  if (mpHelloTimer !== null) window.clearInterval(mpHelloTimer);
  mpHelloTimer = null;
}

function beginMpMatch(role: 'host' | 'guest', seed: number, opponentName?: string): void {
  stopHello();
  mpWait = null;
  mp = { role, mySide: role === 'host' ? 'p' : 'l', seed };
  if (role === 'host') names = { p: playerName, l: (opponentName || 'CHALLENGER').slice(0, 8) };
  else names = { p: (opponentName || 'HOST').slice(0, 8), l: playerName };
  setEnduranceTags();
  initAudio();
  roundIdx = 0;
  dq = 1;
  cash = { p: 0, l: 0 };
  endurance = { p: 100, l: 100 };
  matchWon = false;
  demo = null;
  attractMode = 'title';
  ui.flash.style.background = '#FF2E63';
  ui.flash.style.opacity = '0';
  rng = mulberry32(seed);
  resetCommentary(`mp${seed}`);
  resetGuestSay();
  matchRounds = buildLadder(rng); // identical on both clients — same seed
  startRound();
}

function leaveMp(): void {
  if (mp) netSend({ t: 'mp-bye' });
  mp = null;
  mpWait = null;
  stopHello();
  netLeave();
}

// Lockstep over a lossy broadcast channel: every message carries the last
// REDUNDANCY ticks of our inputs, so any single drop is healed by the next.
function sendInputWindow(target: number): void {
  if (!mp) return;
  const from = Math.max(0, target - (REDUNDANCY - 1));
  const ins: SideInputs[] = [];
  for (let t = from; t <= target; t++) ins.push(inBuf[mp.mySide].get(t) ?? NEUTRAL);
  netSend({ t: 'mp-in', sid: mp.seed, side: mp.mySide, from, ins });
}

let gripInfoOk = false;
let ledgerText: string | null = null;
let rulesOpen = false;

// Touch devices get tappable menus and on-screen controls. ?touch=1 forces it for testing.
const IS_TOUCH =
  (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) ||
  location.search.includes('touch=1');

function setRules(open: boolean): void {
  rulesOpen = open;
  phaseT = 0; // reading the rules must never count towards the attract-demo timer
  $('rules').style.display = open ? 'flex' : 'none';
  if (!open) {
    try {
      localStorage.setItem('dom.seenRules', '1');
    } catch {}
  }
}

// Player identity — arcade name entry, persisted. Sign-in can layer on later.
let playerName: string = (() => {
  try {
    const n = localStorage.getItem('dom.name');
    // A stored legacy default counts as unset.
    return !n || n === '007' ? 'GUEST' : n.slice(0, 8);
  } catch {
    return 'GUEST';
  }
})();
let names: Record<Side, string> = { p: 'GUEST', l: 'CROUPIER' };
let naming = false;
let nameBuf = '';

function setEnduranceTags(): void {
  const tp = document.querySelector('#endP .tag');
  const tl = document.querySelector('#endL .tag');
  if (tp) tp.textContent = `${names.p} — ENDURANCE`;
  if (tl) tl.textContent = `${names.l} — ENDURANCE`;
}

const settings: { muted: boolean; crt: boolean } = (() => {
  try {
    return { muted: false, crt: true, ...JSON.parse(localStorage.getItem('dom.settings') ?? '{}') };
  } catch {
    return { muted: false, crt: true };
  }
})();

function saveSettings(): void {
  try {
    localStorage.setItem('dom.settings', JSON.stringify(settings));
  } catch {}
}

function pressed(k: string): boolean {
  return presses.has(k);
}

function setPhase(p: Phase): void {
  phase = p;
  phaseT = 0;
}

const shown = { endP: -1, endL: -1 };
function fmtCash(): void {
  setHTML(ui.cashP, `<span class="label">${names.p}</span>${dollars(cash.p)}`);
  setHTML(ui.cashL, `<span class="label">${names.l}</span>${dollars(cash.l)}`);
  const ep = Math.max(0, Math.round(endurance.p * 2) / 2);
  const el = Math.max(0, Math.round(endurance.l * 2) / 2);
  if (ep !== shown.endP) {
    shown.endP = ep;
    ui.endP.style.width = `${ep}%`;
  }
  if (el !== shown.endL) {
    shown.endL = el;
    ui.endL.style.width = `${el}%`;
  }
}

function startMatch(): void {
  mpWait = null;
  stopHello();
  names = { p: playerName, l: 'CROUPIER' };
  setEnduranceTags();
  roundIdx = 0;
  cash = { p: 0, l: 0 };
  endurance = { p: 100, l: 100 };
  matchWon = false;
  demo = null;
  attractMode = 'title';
  ui.flash.style.background = '#FF2E63';
  ui.flash.style.opacity = '0';
  rng = mulberry32((Math.random() * 1e9) | 0); // match seed; sim itself stays deterministic per seed
  resetCommentary(newMatchId());
  matchRounds = buildLadder(rng);
  startRound();
}

function makeDemo(): void {
  const seed = mulberry32((Math.random() * 1e9) | 0);
  const round = buildLadder(seed)[0];
  demo = {
    duel: newDuel(round, 1, seed),
    aiP: new Croupier('p', 1, seed),
    aiL: new Croupier('l', 1, seed),
    rng: seed,
    round,
  };
  buildRound(demo.duel.outline);
}

function startRound(): void {
  stopTitleMusic();
  $('joinInfo').style.display = 'none';
  const r = matchRounds[roundIdx];
  duel = newDuel(r, roundIdx, rng, !!mp);
  croupier = new Croupier('l', roundIdx, rng);
  duelTick = 0;
  stallT = 0;
  mpShockResult = null;
  mySums.clear();
  inBuf.p.clear();
  inBuf.l.clear();
  for (let t = 0; t < INPUT_DELAY; t++) {
    inBuf.p.set(t, NEUTRAL);
    inBuf.l.set(t, NEUTRAL);
  }
  buildRound(duel.outline);
  showAttract(false);
  ui.center.textContent = r.name;
  ui.sub.textContent = dq > 1 ? `DOUBLE OR QUITS x${dq} — FOR ${dollars(r.stake)}` : `FOR ${dollars(r.stake)}`;
  setHTML(ui.marquee, '');
  const introScripted = mp
    ? roundIdx === 3
      ? 'THE FINAL TABLE — FOR THE REST OF THE WORLD'
      : ''
    : roundIdx === 0
      ? pick(TAUNTS.intro, cosmetic)
      : roundIdx === 3
        ? pick(TAUNTS.finalRound, cosmetic)
        : '';
  ui.taunt.textContent = scriptedNow(introScripted);
  cmtEvents = [];
  cmtLastMidT = -99;
  cmtPrev = { strikesP: 0, strikesL: 0, ammoP: 2, ammoL: 2 };
  shockBeatDone = false;
  if (roundIdx === 0 && dq === 1) {
    setHelp(
      IS_TOUCH
        ? 'IF YOU LOSE A ROUND: KEEP A FINGER ON THE SCREEN UNTIL THE SHOCK ENDS'
        : 'IF YOU LOSE A ROUND: HOLD SPACE UNTIL THE SHOCK ENDS',
      true,
      true,
    );
  } else setHelp(controlsHint(), false);
  announceRound(r.name, `${r.name}. ${r.stake.toLocaleString('en-US')} dollars.`);
  warnT = 0;
  prevCroupierAmmo = 2;
  lastBeepSecond = -1;
  quipShown = false;
  setIntro(0);
  setPhase('intro');
  sayBeat('intro', introScripted || pick(TAUNTS.intro, cosmetic));
}

function beginDuel(): void {
  ui.center.textContent = '';
  ui.sub.textContent = '';
  setHelp(controlsHint(), false);
  setIntro(null);
  startDrone(roundIdx);
  startMusic(roundIdx);
  setPhase('duel');
}

function endRound(loser: Side, reason: DuelState['reason']): void {
  stopDrone();
  stopMusic();
  const r = matchRounds[roundIdx];
  const winner: Side = loser === 'p' ? 'l' : 'p';

  if (reason === 'crack') {
    // The Croupier folds mid-game — instant match win.
    cash.p += r.stake;
    ui.taunt.textContent = pick(TAUNTS.crack, cosmetic);
    finishMatch(true, 'THE HOUSE FOLDS');
    return;
  }

  cash[winner] += r.stake;
  fmtCash();
  shock = {
    victim: loser,
    drain: r.drain,
    t: 0,
    dur: 3.0,
    outcome: null,
    rumbleAt: 0,
  };
  ui.flash.style.background = loser === my() ? '#FF2E63' : '#F2793B';
  sendShock(loser, roundIdx, 3000);
  // The instruction is the biggest line during the shock; the result drops to the small row.
  ui.center.textContent =
    loser === my() ? (IS_TOUCH ? 'HOLD THE SCREEN' : 'HOLD [SPACE]') : `${r.name} IS YOURS`;
  ui.sub.textContent = loser === my() ? shockSub(3) : '';
  setHTML(ui.marquee, loser === my() ? `${r.name} FALLS TO ${oppName()}` : '');
  const endScripted = mp
    ? ''
    : loser === 'p'
      ? pick(TAUNTS.playerShock, cosmetic)
      : pick(TAUNTS.croupierShock, cosmetic);
  ui.taunt.textContent = scriptedNow(endScripted);
  startAlarm();
  setPhase('shock');
  cmtEvents.push(`${names[winner]} WON THE ROUND`);
  sayBeat('end', endScripted || pick(loser === 'p' ? TAUNTS.playerShock : TAUNTS.croupierShock, cosmetic));
}

function finishMatch(won: boolean, headline: string): void {
  stopDrone();
  stopMusic();
  stopAlarm();
  ui.flash.style.opacity = '0';
  matchWon = won;
  fmtCash();
  ui.center.textContent = `${headline}\n${won ? 'THE TABLE IS YOURS' : mp ? 'THE TABLE IS LOST' : 'THE HOUSE WINS'}`;
  ui.sub.textContent = '';
  setHTML(ui.marquee, '');
  setHelp(`FINAL — ${names.p} ${dollars(cash.p)} · ${names.l} ${dollars(cash.l)}`, true);
  if (won) sfx.win();
  recordMatch(names[my()], names[my() === 'p' ? 'l' : 'p'], won, won ? cash[my()] : 0);
  setPhase('over');
  cmtEvents.push(won ? `${names[my()]} TOOK THE TABLE` : `THE HOUSE TOOK THE TABLE`);
  sayBeat('match', pick(won ? TAUNTS.croupierShock : TAUNTS.playerShock, cosmetic));
}

function afterShock(): void {
  stopAlarm();
  ui.flash.style.opacity = '0';
  const wasVictim = shock!.victim;
  shock = null;
  if (roundIdx === 3) {
    // Ladder complete — the world round decides it.
    const won = wasVictim !== my();
    finishMatch(
      won,
      won ? `${oppName()} ENDURES, BUT THE WORLD IS LOST` : 'YOU ENDURED — BUT THE WORLD IS THEIRS',
    );
    return;
  }
  // Double-or-quits: a player who just lost a round (and endured) may call it on the same rung.
  if (wasVictim === my() && !mp && dq < DQ_MAX) {
    const r = matchRounds[roundIdx];
    ui.center.textContent = 'DOUBLE OR QUITS?';
    ui.sub.textContent = `DOUBLE ${dollars(r.stake)} TO ${dollars(r.stake * 2)} — TWICE THE DRAIN`;
    setHTML(ui.marquee, '');
    setHelp('', true);
    ui.taunt.textContent = 'THE HOUSE IS WILLING.';
    setPhase('offer');
    return;
  }
  dq = 1;
  roundIdx++;
  startRound();
}

function takeOffer(accept: boolean): void {
  if (accept) {
    dq *= 2;
    const r = matchRounds[roundIdx];
    // New round object so the original ladder entry is never mutated for other readers.
    matchRounds[roundIdx] = { ...r, stake: r.stake * 2, drain: Math.min(90, r.drain * 2) };
  } else {
    dq = 1;
    roundIdx++;
  }
  startRound();
}

const dispCache = new Map<HTMLElement, string>();
function setDisp(el: HTMLElement, v: string): void {
  if (dispCache.get(el) !== v) {
    dispCache.set(el, v);
    el.style.display = v;
  }
}

// ---- Ladder strip + grip indicator + pre-shock warning (presentation only) ----
const compactMoney = (n: number): string => (n >= 1000 ? `$${n / 1000}K` : `$${n}`);
const ladderEl = $('ladder');
ladderEl.innerHTML = LADDER.map((r, i) => {
  const world = i === LADDER.length - 1;
  return `<div class="rung${world ? ' world' : ''}" data-i="${i}"><b>${compactMoney(r.stake)}</b><small>\u2212${r.drain} END</small>` +
    (world ? '<em>THE WORLD DECIDES</em>' : '') + '</div>';
}).join('');
const rungEls = Array.from(ladderEl.children) as HTMLElement[];
let ladderShown = -2;
function setLadder(active: number): void {
  if (active === ladderShown) return;
  ladderShown = active;
  rungEls.forEach((el, i) => {
    el.classList.toggle('now', i === active);
    el.classList.toggle('done', active >= 0 && i < active);
  });
}

const grips = ['gripDesk', 'gripRail', 'gripBig'].map((id) => $(id));
const holdWarn = $('holdWarn');
let warnHold = 0; // 1 while the pre-shock warning is showing
let warnUntil = 0; // sim time the warning stays latched until

function iAmHolding(): boolean {
  const me = my();
  return key(' ') || pollPad().grip || (IS_TOUCH && touch.held) || (phoneConnected(me) && phoneHeld(me));
}

function setGrip(show: Record<string, boolean>, state: { on: boolean; warn: boolean; danger: boolean }): void {
  for (const el of grips) {
    el.classList.toggle('show', !!show[el.id]);
    el.classList.toggle('on', state.on);
    el.classList.toggle('warn', state.warn);
    el.classList.toggle('danger', state.danger);
  }
  $('endP').classList.toggle('has-grip', !IS_TOUCH && !!show.gripDesk);
}

function updateGripUI(): void {
  const inMatch = phase === 'duel' || phase === 'shock' || phase === 'intro' || phase === 'offer';
  setLadder(inMatch ? roundIdx : -1);
  const held = iAmHolding();
  const cm = ui.center;
  let warn = false;
  if (phase === 'duel' && duel && !duel.over) {
    const opp: Side = my() === 'p' ? 'l' : 'p';
    // Latch on sim time (not frame dt) so the banner can't flicker with frame pacing.
    if (shockImminent(duel, my(), opp)) warnUntil = duel.time + 0.6;
    warn = duel.time < warnUntil;
  } else warnUntil = 0;
  warnHold = warn ? 1 : 0;

  if (phase === 'shock' && shock && shock.victim === my()) {
    // The headline, the big ring and the small rings all say the same thing.
    const danger = !held && shock.t > 0.1;
    cm.classList.toggle('held', held);
    cm.classList.toggle('danger', danger);
    setGrip({ gripBig: true, gripRail: IS_TOUCH, gripDesk: !IS_TOUCH }, { on: held, warn: false, danger });
    holdWarn.classList.remove('show');
    return;
  }
  cm.classList.remove('held', 'danger');
  if (warn) {
    const txt = held ? 'HOLDING \u2014 STAY DOWN' : IS_TOUCH ? 'FINGER DOWN \u2014 GET READY' : 'GET READY TO HOLD';
    setTxt(holdWarn, txt);
    holdWarn.classList.add('show');
    holdWarn.classList.toggle('calm', held);
    setGrip({ gripRail: IS_TOUCH, gripDesk: !IS_TOUCH }, { on: held, warn: !held, danger: false });
  } else {
    holdWarn.classList.remove('show');
    const live = phase === 'duel';
    setGrip({ gripRail: IS_TOUCH && live, gripDesk: !IS_TOUCH && live }, { on: held && live, warn: false, danger: false });
  }
}

function tick(dt: number): void {
  phaseT += dt;
  pressSeq = consumePresses();
  presses = new Set(pressSeq);

  // Clicks and taps only mean something in the duel (read there); on every other
  // screen they are discarded here so a stray click can never be replayed later.
  let clickEdge = false;
  let tapEdge = false;
  if (phase !== 'duel') {
    clickEdge = consumeFire();
    tapEdge = consumeTouchFire();
  }

  // Buttons for every device: title menu, double-or-quits, game over.
  const titleMenu = phase === 'attract' && attractMode === 'title' && !rulesOpen && !naming && mpWait !== 'entering';
  setDisp($('menu'), titleMenu || phase === 'offer' || phase === 'over' ? 'flex' : 'none');
  setDisp($('menuMain'), titleMenu ? 'flex' : 'none');
  setDisp($('menuOffer'), phase === 'offer' ? 'flex' : 'none');
  setDisp($('menuOver'), phase === 'over' ? 'flex' : 'none');
  if (titleMenu) {
    // HOST / JOIN double as CANCEL while a table is open or being sought; NAME is dead then.
    const hosting = mpWait === 'hosting';
    const joining = mpWait === 'joining';
    setBtn('hostBtn', hosting ? 'CANCEL' : 'HOST', hosting ? '[ESC]' : '[O]', hosting ? 'escape' : 'o', joining);
    setBtn('joinBtn', joining ? 'CANCEL' : 'JOIN', joining ? '[ESC]' : '[J]', joining ? 'escape' : 'j', hosting);
    setBtn('nameBtn', null, null, 'n', hosting || joining);
    setBtn('signBtn', signedIn() ? 'SIGN OUT' : 'SIGN IN', null, 'g', false);
    $('hostBtn').classList.toggle('cancel', hosting);
    $('joinBtn').classList.toggle('cancel', joining);
  } else if (phase === 'offer') {
    setBtn('dblBtn', null, null, 'd', phaseT <= 1);
    setBtn('moveBtn', `MOVE ON ${Math.max(0, Math.ceil(OFFER_SECS - phaseT))}s`, null, 'enter', false);
  } else if (phase === 'over') {
    setBtn('againBtn', mp ? 'BACK TO TITLE' : 'PLAY AGAIN', null, 'enter', phaseT <= 1);
  }
  if (IS_TOUCH) {
    const rolled = viewInfo().rolled;
    setTxt($('shieldL'), rolled ? '▲' : '◀');
    setTxt($('shieldR'), rolled ? '▼' : '▶');
    const rail = phase === 'duel' || phase === 'shock';
    setDisp($('padL'), rail ? 'flex' : 'none');
    setDisp($('padR'), rail ? 'flex' : 'none');
    for (const id of ['shieldL', 'shieldR', 'launchBtn']) {
      const v = phase === 'shock' ? 'hidden' : '';
      if ($(id).style.visibility !== v) $(id).style.visibility = v;
    }
  }

  if (mpWait !== 'entering' && !naming) {
    if (pressed('m')) {
      settings.muted = !settings.muted;
      setMuted(settings.muted);
      saveSettings();
    }
    if (pressed('c')) {
      settings.crt = !settings.crt;
      setCrt(settings.crt);
      saveSettings();
    }
  }

  switch (phase) {
    case 'attract': {
      startTitleMusic(); // no-op until the audio context exists (first interaction)
      // The rules card swallows every key while open.
      if (rulesOpen) {
        phaseT = 0;
        if (pressSeq.length > 0) setRules(false);
        break;
      }
      if (attractMode === 'title') {
        setTxt(ui.center, ledgerText ?? '');
        setTxt(
          ui.sub,
          toastUntil > performance.now()
            ? toastMsg
            : ledgerText
            ? IS_TOUCH
              ? 'TAP LEDGER TO CLOSE'
              : 'CLICK LEDGER OR PRESS L TO CLOSE'
            : naming
            ? `YOUR NAME: ${nameBuf}_`
            : mpWait === 'hosting'
              ? `TABLE ${tableCode} — TELL YOUR CHALLENGER THE CODE`
              : mpWait === 'entering'
                ? `ENTER TABLE CODE: ${codeBuf}${'·'.repeat(4 - codeBuf.length)}`
                : mpWait === 'joining'
                  ? `SEEKING TABLE ${codeBuf}…`
                  : '', // the buttons below replace the prompt
        );
        setTxt(ui.taunt, '');
        const esc = IS_TOUCH ? '' : ' · ESC: CANCEL';
        setHelp(
          naming
            ? IS_TOUCH ? '' : `ENTER: SAVE${esc}`
            : mpWait === 'entering'
              ? `TYPE THE 4 LETTERS${esc}`
              : mpWait === 'hosting'
                ? `WAITING FOR A CHALLENGER${esc}`
                : mpWait === 'joining'
                  ? `LOOKING FOR THE TABLE${esc}`
                  : IS_TOUCH
                    ? ''
                    : `PLAYING AS ${playerName} · C: CRT · LINK: ${netMode() === 'supabase' ? 'GLOBAL ◉' : 'LOCAL RELAY'}`,
          true,
        );
        setHTML(ui.marquee, '');
        $('joinInfo').style.display = gripInfoOk ? 'flex' : 'none';
        // Never start the demo while anything is open: rules, ledger, name or table entry.
        if (rulesOpen || ledgerText || naming || mpWait || menuHot) phaseT = 0;
        else if (phaseT > 9) {
          makeDemo();
          showAttract(false);
          attractMode = 'demo';
          setPhase('attract');
        }
      } else if (demo) {
        $('joinInfo').style.display = 'none';
        setTxt(ui.center, '');
        setTxt(ui.sub, IS_TOUCH ? 'DEMONSTRATION — TAP FOR THE MENU' : 'DEMONSTRATION — CLICK FOR THE MENU · ENTER TO PLAY');
        setHelp('', true);
        const inputs: Record<Side, SideInputs> = {
          p: demo.aiP.think(demo.duel),
          l: demo.aiL.think(demo.duel),
        };
        step(demo.duel, SIM_DT, inputs, 1, demo.rng);
        const left = Math.max(0, demo.duel.duration - demo.duel.time);
        setHTML(
          ui.marquee,
          `${demo.round.name} — ${dollars(demo.round.stake)}` +
            `<span class="stake">DEMO ${demo.duel.strikes.p} — ${demo.duel.strikes.l} · ${left.toFixed(0)}s</span>`,
        );
        if (demo.duel.over || phaseT > 30 || clickEdge || tapEdge) {
          demo = null;
          attractMode = 'title';
          showAttract(true);
          setPhase('attract');
        }
      }
      // Name entry captures the keyboard.
      if (naming) {
        for (const k of pressSeq) {
          if (/^[a-z0-9]$/.test(k) && nameBuf.length < 8) nameBuf += k.toUpperCase();
          else if (k === 'backspace') nameBuf = nameBuf.slice(0, -1);
          else if (k === 'enter') {
            playerName = nameBuf || 'GUEST';
            try {
              localStorage.setItem('dom.name', playerName);
            } catch {}
            naming = false;
          } else if (k === 'escape') naming = false;
        }
        break;
      }

      // Code entry captures the keyboard; other lobby keys are suspended.
      if (mpWait === 'entering') {
        for (const k of pressSeq) {
          if (/^[a-z]$/.test(k) && codeBuf.length < 4) codeBuf += k.toUpperCase();
          else if (k === 'backspace') codeBuf = codeBuf.slice(0, -1);
          else if (k === 'escape') {
            mpWait = null;
            codeBuf = '';
          }
        }
        if (mpWait === 'entering' && codeBuf.length === 4) {
          netJoin(codeBuf);
          mpWait = 'joining';
          stopHello();
          netSend({ t: 'mp-hello', name: playerName });
          mpHelloTimer = window.setInterval(() => netSend({ t: 'mp-hello', name: playerName }), 1200);
        }
        break;
      }

      if (pressed('h')) {
        if (attractMode === 'demo') {
          demo = null;
          attractMode = 'title';
          showAttract(true);
          setPhase('attract');
        }
        setRules(true);
        break;
      }
      if (pressed('g')) {
        if (signedIn()) signOut();
        else signInGoogle();
      }
      if (pressed('l')) {
        if (attractMode === 'demo') {
          demo = null;
          attractMode = 'title';
          showAttract(true);
          setPhase('attract');
        }
        if (ledgerText) ledgerText = null;
        else {
          ledgerText = 'THE DOMINATION LEDGER\nCONSULTING THE HOUSE…';
          void topLedger().then((rows) => {
            ledgerText =
              'THE DOMINATION LEDGER\n' +
              (rows.length
                ? rows.map((r, i) => `${i + 1}. ${r.player} — ${dollars(r.career_winnings)} (${r.wins}W)`).join('\n')
                : 'NO ONE HAS HELD ON YET');
          });
        }
      }

      // Lobby keys work from the title AND mid-demonstration.
      if (pressed('o') || pressed('j') || pressed('escape') || pressed('n')) {
        if (attractMode === 'demo') {
          demo = null;
          attractMode = 'title';
          showAttract(true);
          setPhase('attract');
        }
        if (pressed('n')) {
          if (!mpWait) {
            naming = true;
            nameBuf = playerName === 'GUEST' ? '' : playerName;
          }
        } else if (pressed('o')) {
          if (mpWait === 'hosting') {
            mpWait = null;
            netLeave();
          } else {
            tableCode = makeTableCode();
            netJoin(tableCode);
            mpWait = 'hosting';
          }
          stopHello();
        } else if (pressed('j')) {
          stopHello();
          netLeave();
          mpWait = 'entering';
          codeBuf = '';
        } else {
          mpWait = null;
          stopHello();
          netLeave();
        }
      }
      if (pressed('enter') && !mpWait) {
        initAudio();
        startMatch();
      }
      break;
    }
    case 'intro': {
      setIntro(Math.min(1, phaseT / 3));
      // No skip in multiplayer — both clients must enter the duel in lockstep.
      if (phaseT > 3.0 || (!mp && pressed('enter'))) beginDuel();
      break;
    }
    case 'duel': {
      if (!duel || !croupier) break;
      const r = matchRounds[roundIdx];
      const pad = pollPad();
      if (mouse.moved) {
        mouse.moved = false;
        lastDevice = 'mouse';
      }
      if (pad.aimDX || pad.aimDY) {
        lastDevice = 'pad';
        padRet.x = Math.max(-1.3, Math.min(1.3, padRet.x + pad.aimDX * 2.4 * SIM_DT));
        padRet.y = Math.max(-1.0, Math.min(1.0, padRet.y + pad.aimDY * 2.4 * SIM_DT));
      }
      const w = ndcToWorld(mouse.x, mouse.y);
      const tw = ndcToWorld(touch.aimX, touch.aimY);
      currentReticle =
        lastDevice === 'pad' ? { x: padRet.x, y: padRet.y } : touch.aiming ? tw : w;
      const fire = consumeFire();
      const tFire = consumeTouchFire();
      const myIn: SideInputs = {
        shieldDir:
          (key('d') || key('arrowright') ? 1 : 0) +
          (key('a') || key('arrowleft') ? -1 : 0) +
          pad.shieldDir +
          touch.shieldDir,
        // Touch aim-assist: snap to a target centre BEFORE the input enters the sim / net pipeline,
        // so both lockstep peers receive the same snapped coordinates.
        fireAt: tFire
          ? snapTouchAim(tw, duel.targets, viewInfo().pxPerUnit)
          : fire
            ? { x: w.x, y: w.y }
            : pad.fire
              ? { x: padRet.x, y: padRet.y }
              : null,
        launch: pressed('1') || pressed('2') || pressed('e') || pad.launch,
      };
      myIn.shieldDir = Math.max(-1, Math.min(1, myIn.shieldDir));

      let inputs: Record<Side, SideInputs>;
      if (mp) {
        const target = duelTick + INPUT_DELAY;
        if (!inBuf[mp.mySide].has(target)) {
          inBuf[mp.mySide].set(target, myIn);
          // Send every other tick — halves message rate; redundancy covers the gap.
          if (target % 2 === 0) sendInputWindow(target);
        }
        const a = inBuf.p.get(duelTick);
        const b = inBuf.l.get(duelTick);
        if (!a || !b) {
          stallT += dt;
          // Keep re-broadcasting our window while stalled or a mutual stall deadlocks.
          if (stallT > stallResendAt) {
            sendInputWindow(target);
            stallResendAt = stallT + 0.3;
          }
          if (stallT > 0.6) setTxt(ui.sub, 'AWAITING OPPONENT');
          if (stallT > 20) {
            finishMatch(true, 'OPPONENT CONNECTION LOST');
            leaveMp();
          }
          break;
        }
        if (stallT > 0.6) setTxt(ui.sub, '');
        stallT = 0;
        stallResendAt = 0;
        inputs = { p: a, l: b };
      } else {
        inputs = { p: myIn, l: croupier.think(duel) };
      }
      step(duel, SIM_DT, inputs, roundIdx, rng);
      duelTick++;
      if (mp && duelTick % 120 === 0) {
        for (const buf of [inBuf.p, inBuf.l]) {
          for (const k of buf.keys()) if (k < duelTick - 60) buf.delete(k);
        }
      }
      if (mp && duelTick % 300 === 0 && duel && !duel.over) {
        const sum =
          duel.strikes.p * 1e6 + duel.strikes.l * 1e3 + duel.missiles.length * 10 + duel.targets.length;
        mySums.set(duelTick, sum);
        netSend({ t: 'mp-sum', sid: mp.seed, tick: duelTick, sum });
        for (const k of mySums.keys()) if (k < duelTick - 1200) mySums.delete(k);
      }

      if (commentaryOn() && !(mp && mp.role === 'guest')) {
        trackDuelEvents(duel);
        if (cmtEvents.length && !duel.over && duel.time - cmtLastMidT >= 8) {
          cmtLastMidT = duel.time;
          sayBeat('mid', pick(TAUNTS.duel, cosmetic));
        }
      }

      for (const ev of duel.events) {
        if (ev === 'blip') sfx.blip();
        else if (ev === 'zap') sfx.zap();
        else if (ev === 'miss') sfx.miss();
        else if (ev === 'launch') sfx.launch();
        else if (ev === 'boom') {
          sfx.boom();
          hitJuice(0, -1);
          rumble(0.4, 200);
        }
      }

      // Opponent launched — warn the defender.
      const oppSide: Side = my() === 'p' ? 'l' : 'p';
      if (duel.ammo[oppSide] < prevCroupierAmmo) {
        prevCroupierAmmo = duel.ammo[oppSide];
        warnT = 1.4;
        sfx.warn();
      }
      if (warnT > 0) {
        warnT -= SIM_DT;
        setTxt(
          ui.center,
          warnT > 0 ? (roundIdx === 0 && !mp ? (IS_TOUCH ? `MISSILE INBOUND\nHOLD ${viewInfo().rolled ? '▲ ▼' : '◀ ▶'} — SWING YOUR SHIELD` : 'MISSILE INBOUND\nA/D — SWING YOUR SHIELD') : 'MISSILE INBOUND') : '',
        );
      }

      if (!mp && !quipShown && !commentaryOn() && duel.time > 18 && warnT <= 0) {
        quipShown = true;
        ui.taunt.textContent = pick(TAUNTS.duel, cosmetic);
      }

      const left = Math.max(0, duel.duration - duel.time);
      if (left <= 5.4 && Math.floor(left) !== lastBeepSecond) {
        lastBeepSecond = Math.floor(left);
        sfx.tick();
      }
      const ammo = '▲'.repeat(duel.ammo.p) + '△'.repeat(2 - duel.ammo.p);
      const ammoL = '▲'.repeat(duel.ammo.l) + '△'.repeat(2 - duel.ammo.l);
      setHTML(
        ui.marquee,
        `${r.name} — ${dollars(r.stake)}` +
          `<span class="stake">${ammo} ${names.p} ${duel.strikes.p} — ${duel.strikes.l} ${names.l} ${ammoL} · ${left.toFixed(0)}s</span>`,
      );

      if (duel.over && duel.loser) endRound(duel.loser, duel.reason);
      break;
    }
    case 'shock': {
      if (!shock) break;
      shock.t += dt;
      const rate = shock.drain / shock.dur;
      const meVictim = shock.victim === my();

      if (meVictim) {
        const s = shock.victim;
        setTxt(ui.sub, shockSub(Math.max(1, Math.ceil(shock.dur - shock.t))));
        const gripping =
          key(' ') || pollPad().grip || (IS_TOUCH && touch.held) || (phoneConnected(s) && phoneHeld(s));
        if (!gripping && shock.t > 0.25) shock.outcome = 'release';
        endurance[s] -= rate * dt;
        if (endurance[s] <= 0) shock.outcome = 'collapse';
        ui.flash.style.opacity = String(0.25 + 0.3 * Math.abs(Math.sin(shock.t * 26)));
        shake(0.06, 0.2);
        if (shock.t > shock.rumbleAt) {
          rumble(Math.min(1, (0.4 + roundIdx * 0.2) * dq), 180); // double-or-quits doubles the phone buzz (capped at full)
          shock.rumbleAt = shock.t + 0.2;
        }
        if (shock.t >= shock.dur && !shock.outcome) shock.outcome = 'endured';
        if (mp && shock.outcome) {
          // Repeat the verdict — a single lost message must not desync the match result.
          const verdict = { t: 'mp-shock', sid: mp.seed, outcome: shock.outcome, endurance: endurance[s] };
          netSend(verdict);
          setTimeout(() => netSend(verdict), 400);
          setTimeout(() => netSend(verdict), 900);
        }
      } else {
        endurance[shock.victim] -= rate * dt;
        ui.flash.style.opacity = String(0.08 + 0.1 * Math.abs(Math.sin(shock.t * 18)));
        if (mp) {
          if (mpShockResult) {
            endurance[shock.victim] = mpShockResult.endurance;
            shock.outcome = mpShockResult.outcome;
            mpShockResult = null;
          } else if (shock.t > shock.dur + 4) {
            shock.outcome = 'endured'; // opponent silent — assume survival, stall handling catches the rest
          }
        } else {
          if (endurance.l <= 0) shock.outcome = 'collapse';
          if (shock.t >= shock.dur && !shock.outcome) shock.outcome = 'endured';
        }
      }
      fmtCash();

      if (shock.outcome && !shockBeatDone) {
        shockBeatDone = true;
        cmtEvents.push(`${names[shock.victim]} ${shock.outcome.toUpperCase()}`);
        sayBeat('shock', pick(shock.victim === 'p' ? TAUNTS.playerShock : TAUNTS.croupierShock, cosmetic));
      }

      if (shock.outcome === 'release' || shock.outcome === 'collapse') {
        const iLost = shock.victim === my();
        const headline = iLost
          ? shock.outcome === 'release'
            ? 'YOU RELEASED YOUR GRIPS'
            : 'YOU COLLAPSED'
          : mp
            ? shock.outcome === 'release'
              ? 'YOUR OPPONENT RELEASES'
              : 'YOUR OPPONENT COLLAPSES'
            : 'THE CROUPIER COLLAPSES';
        finishMatch(!iLost, headline);
        shock = null;
        break;
      }
      if (shock.outcome === 'endured') {
        afterShock();
      }
      break;
    }
    case 'offer': {
      const left = OFFER_SECS - phaseT;
      if (phaseT > 1 && pressed('d')) takeOffer(true);
      else if (pressed('enter') || pressed('n') || left <= 0) takeOffer(false);
      break;
    }
    case 'over': {
      // PLAY AGAIN button or Enter (ignored in the first second so a held grip can't skip the result).
      if (pressed('enter') && phaseT > 1) {
        if (mp) {
          // Back to the title — a fresh table needs a fresh handshake.
          leaveMp();
          attractMode = 'title';
          showAttract(true);
          setPhase('attract');
        } else {
          startMatch();
        }
      }
      break;
    }
  }

  // The CSS logotype stands in for the title text.
  setDisp($('logo'), phase === 'attract' && attractMode === 'title' && !ledgerText && !rulesOpen ? 'flex' : 'none');
  fmtCash();
}

// --- bootstrap ---
const canvas = document.getElementById('game') as HTMLCanvasElement;
initRender(canvas);
initInput(canvas, () => initAudio());
initHaptics();
netInit();
initAuth();
netOn((m: NetMsg) => {
  switch (m.t) {
    case 'mp-hello': {
      if (mpWait === 'hosting' && phase === 'attract') {
        const seed = (Math.random() * 1e9) | 0;
        netSend({ t: 'mp-start', seed, name: playerName });
        beginMpMatch('host', seed, typeof m.name === 'string' ? m.name : undefined);
      } else if (mp && mp.role === 'host' && phase !== 'over') {
        // Guest missed the first mp-start (lossy channel) — repeat it.
        netSend({ t: 'mp-start', seed: mp.seed, name: playerName });
      }
      break;
    }
    case 'mp-start': {
      if (mpWait === 'joining' && typeof m.seed === 'number') {
        beginMpMatch('guest', m.seed, typeof m.name === 'string' ? m.name : undefined);
      }
      break;
    }
    case 'mp-in': {
      const side = m.side as Side;
      if (
        mp && m.sid === mp.seed &&
        side !== mp.mySide && (side === 'p' || side === 'l') &&
        typeof m.from === 'number' && Array.isArray(m.ins)
      ) {
        for (let i = 0; i < m.ins.length; i++) {
          const tk = m.from + i;
          if (!inBuf[side].has(tk)) inBuf[side].set(tk, m.ins[i] as SideInputs);
        }
      }
      break;
    }
    case 'mp-shock': {
      if (mp && m.sid === mp.seed && typeof m.endurance === 'number') {
        mpShockResult = {
          outcome: m.outcome as 'release' | 'collapse' | 'endured',
          endurance: m.endurance,
        };
      }
      break;
    }
    case 'mp-sum': {
      if (mp && m.sid === mp.seed && typeof m.tick === 'number' && typeof m.sum === 'number') {
        const mine = mySums.get(m.tick);
        if (mine !== undefined && mine !== m.sum) {
          ui.taunt.textContent = 'SYNC DRIFT DETECTED — RESULT MAY DIVERGE';
        }
      }
      break;
    }
    case 'mp-say': {
      // Host's cosmetic commentary line; display only.
      if (mp && mp.role === 'guest' && m.sid === mp.seed) {
        const line = acceptSay(m);
        if (line) showLine(line);
      }
      break;
    }
    case 'mp-bye': {
      if (mp && phase !== 'over') {
        finishMatch(true, 'YOUR OPPONENT LEFT THE TABLE');
        leaveMp();
      }
      break;
    }
  }
});
showAttract(true);
setMuted(settings.muted);
setCrt(settings.crt);
fmtCash();

// Grip-station join QR for the title screen — dev server only (the relay and
// grip.html don't exist on the published build).
// Touch devices: tappable menu, on-screen shield/launch, native prompts for text.
function vibeTest(): void {
  const r = testVibration();
  const msg = r === 'sent' ? 'BUZZ SENT — DID YOUR PHONE VIBRATE?' : 'VIBRATION NOT SUPPORTED ON THIS PHONE';
  $('vibeMsg').textContent = msg;
  toastMsg = msg;
  toastUntil = performance.now() + 3500;
}

// Menu buttons do exactly what their keyboard shortcut does (same press queue).
document.querySelectorAll<HTMLButtonElement>('#menu .tbtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    initAudio();
    btn.blur(); // a focused button would also react to Space / Enter
    const k = btn.dataset.k ?? '';
    if (k === 'vibe') {
      vibeTest();
    } else if (k === 'j' && IS_TOUCH) {
      const code = (window.prompt('ENTER TABLE CODE (4 LETTERS)') ?? '').trim().toLowerCase();
      if (/^[a-z]{4}$/.test(code)) {
        pushPress('j');
        for (const c of code) pushPress(c);
      }
    } else if (k === 'n' && IS_TOUCH) {
      const name = (window.prompt('YOUR NAME (A-Z 0-9, MAX 8)') ?? '').trim().toLowerCase();
      if (name) {
        pushPress('n');
        for (const c of name.slice(0, 8)) if (/^[a-z0-9]$/.test(c)) pushPress(c);
        pushPress('enter');
      }
    } else {
      pushPress(k);
    }
  });
});
$('menu').addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') menuHot = true; });
$('menu').addEventListener('pointerleave', () => { menuHot = false; });
// Rules card: closes on any click / tap (backdrop included) or any key.
$('rules').addEventListener('click', () => setRules(false));
$('vibeBtn2').addEventListener('click', (e) => { e.stopPropagation(); initAudio(); vibeTest(); });

if (IS_TOUCH) {
  document.body.classList.add('touch');
  initTouch(canvas);
  const holdBtn = (id: string, dir: number) => {
    const el = $(id);
    el.addEventListener('touchstart', (e) => { e.preventDefault(); touch.shieldDir = dir; }, { passive: false });
    el.addEventListener('mousedown', () => { touch.shieldDir = dir; });
    for (const ev of ['touchend', 'touchcancel', 'mouseup', 'mouseleave']) {
      el.addEventListener(ev, () => { touch.shieldDir = 0; });
    }
  };
  holdBtn('shieldL', -1);
  holdBtn('shieldR', 1);
  const launch = $('launchBtn');
  launch.addEventListener('touchstart', (e) => { e.preventDefault(); pushPress('1'); }, { passive: false });
  launch.addEventListener('mousedown', () => pushPress('1'));
}

// First visit: show the rules of the table before anything else.
try {
  if (!localStorage.getItem('dom.seenRules')) setRules(true);
} catch {}

fetch('/grip-info')
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no relay'))))
  .then((info: { ip: string; port: number }) => {
    const url = `http://${info.ip}:${info.port}/grip.html`;
    $('joinUrl').textContent = url.replace('http://', '');
    gripInfoOk = true;
    return QRCode.toCanvas($('joinQr') as HTMLCanvasElement, url, {
      width: 92,
      margin: 1,
      color: { dark: '#F4F1DEff', light: '#00000000' },
    });
  })
  .catch(() => {});

let last = performance.now();
let acc = 0;
function pump(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  acc += dt;
  while (acc >= SIM_DT) {
    tick(SIM_DT);
    acc -= SIM_DT;
  }
  const reticle = phase === 'duel' ? currentReticle : null;
  const simToDraw =
    phase === 'duel' || phase === 'shock' || phase === 'intro' || phase === 'offer'
      ? duel
      : phase === 'attract' && demo
        ? demo.duel
        : null;
  setStage(phase as Parameters<typeof setStage>[0]);
  drawFrame(simToDraw, reticle, dt);
  updateGripUI();
}
function frame(now: number): void {
  pump(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
// rAF stops when the window is occluded; keep the sim alive via interval fallback.
setInterval(() => {
  const now = performance.now();
  if (now - last > 45) pump(now);
}, 33);
resize();

// Debug/verification hook (harmless in play; used by automated checks).
(window as unknown as Record<string, unknown>).__dom = {
  get phase() { return phase; },
  get duel() { return duel; },
  get cash() { return cash; },
  get dq() { return dq; },
  get endurance() { return endurance; },
  get attractMode() { return attractMode; },
  get demo() { return demo; },
  get settings() { return settings; },
  get phone() { return { connected: phoneConnected('p'), held: phoneHeld('p') }; },
  get mp() { return mp ? { role: mp.role, mySide: mp.mySide, seed: mp.seed, duelTick, stallT } : null; },
  get mpWait() { return mpWait; },
  get renderStats() { return renderStats(); },
  get view() { return viewInfo(); },
  get warnActive() { return warnHold > 0; },
  get snapPx() { return SNAP_PX; },
  get ladder() { return matchRounds.map((r) => `${r.name} ${r.stake}`); },
  skipToEnd() { if (duel) duel.time = duel.duration - 0.3; },
};
