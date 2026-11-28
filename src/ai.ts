// THE CROUPIER — house dealer: composed, near-optimal early, human enough to beat.
// Side-agnostic so the attract demo can run AI vs AI.

import { angleFrom, type DuelState, type Side, type SideInputs } from './sim';

export class Croupier {
  private nextFire = 1.5;
  private launchTimes: number[];
  private rng: () => number;
  private roundIdx: number;
  private side: Side;

  constructor(side: Side, roundIdx: number, rng: () => number) {
    this.side = side;
    this.rng = rng;
    this.roundIdx = roundIdx;
    this.launchTimes = [9 + rng() * 7, 24 + rng() * 10];
  }

  think(s: DuelState): SideInputs {
    const out: SideInputs = { shieldDir: 0, fireAt: null, launch: false };
    const me = this.side;
    const enemy: Side = me === 'p' ? 'l' : 'p';

    // Laser: react to targets that have lived past its reaction time.
    // Beatable on Spain, frightening by the world round.
    const reaction = Math.max(0.5, 1.15 - this.roundIdx * 0.18);
    const accuracy = 0.3 + this.roundIdx * 0.16;
    if (s.time > this.nextFire) {
      const t = s.targets.find((t) => t.age > reaction);
      if (t) {
        const err = this.rng() < accuracy ? 0 : 0.13 + this.rng() * 0.08;
        const a = this.rng() * Math.PI * 2;
        out.fireAt = { x: t.x + Math.cos(a) * err, y: t.y + Math.sin(a) * err };
        this.nextFire = s.time + Math.max(0.9, 2.2 - this.roundIdx * 0.35) + this.rng() * 0.5;
      }
    }

    // Missiles on a loose schedule.
    if (this.launchTimes.length && s.time > this.launchTimes[0] && s.ammo[me] > 0) {
      this.launchTimes.shift();
      out.launch = true;
    }

    // Shield: track the nearest inbound missile with lag.
    const inbound = s.missiles.filter((m) => m.owner === enemy);
    if (inbound.length) {
      let best = inbound[0];
      let bestT = best.t;
      for (const m of inbound) if (m.t > bestT) { best = m; bestT = m.t; }
      const want = angleFrom(me, best.x, best.y);
      const diff = want - s.shield[me];
      const lag = 0.32 - this.roundIdx * 0.06; // smaller = sharper
      if (Math.abs(diff) > lag) out.shieldDir = Math.sign(diff);
    }

    return out;
  }
}

// The Croupier: a polite, unflappable house dealer. Talks about the table and the stake.
// Picked with a cosmetic RNG (see main.ts) — never the sim RNG.
export const TAUNTS = {
  intro: [
    'WELCOME TO THE TABLE. THE HOUSE IS PATIENT.',
    'PLEASE, GET COMFORTABLE. THE STAKE IS ALREADY DOWN.',
    'NO RUSH. THE HOUSE HAS ALL NIGHT.',
  ],
  playerShock: [
    'THE HOUSE REGRETS NOTHING. DO HOLD ON, PLEASE.',
    'A SMALL DEBT, SETTLED. THE GRIPS, IF YOU PLEASE.',
    'LET GO WHENEVER YOU LIKE. THE HOUSE KEEPS THE STAKE.',
    'THE PRICE IS NOW DUE. HOLD STEADY.',
  ],
  croupierShock: [
    'A FAIR HIT. THE HOUSE NOTES IT AND CARRIES ON.',
    'THIS ONE IS YOURS. THE HOUSE DOES NOT MIND.',
    'HOW REFRESHING. DEAL THE NEXT ROUND.',
  ],
  duel: [
    'STEADY NOW. THE HOUSE ENDURES.',
    'ALL BETS ARE DOWN. DO RELAX.',
    'THE ODDS FAVOUR THE PATIENT. THE HOUSE IS VERY PATIENT.',
    'NO MORE BETS. THE TABLE IS CLOSED.',
  ],
  finalRound: [
    'THE LAST HAND. THE HOUSE PLAYS FOR EVERYTHING.',
    'ONE HAND REMAINS. THE STAKE IS THE WHOLE TABLE.',
  ],
  crack: ['THE HOUSE... WITHDRAWS. HOW UNUSUAL.'],
} as const;

export function pick(arr: readonly string[], rng: () => number): string {
  return arr[Math.floor(rng() * arr.length)];
}
