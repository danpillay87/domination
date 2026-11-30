// Presentation helpers: pre-shock warning signal and touch aim-assist.
// Read-only over the sim state; nothing here writes to a DuelState.

import { BASE, SHIELD_R, SHIELD_HALF, angleFrom, type DuelState, type Side, type Target } from './sim';

// Warn when an incoming missile will land on an undefended base inside this many seconds.
const WARN_MISSILE_SECS = 2.6;
// ...or when the round clock is about to hand the round to the other side.
const WARN_TIME_SECS = 3;

// "Losing the round is imminent", using exactly the conditions sim.step() ends a round on:
//  - missile: an enemy missile reaches the base (d < 0.09) without the shield catching it at the
//    shield ring. We project its remaining curve to the ring and compare with the current shield.
//  - time: clock expiry with `me` not strictly ahead (ties go to the house; 'p' loses ties).
export function shockImminent(s: DuelState, me: Side, opp: Side): boolean {
  if (s.over) return false;
  for (const m of s.missiles) {
    if (m.owner !== opp || m.t >= 1) continue;
    if ((1 - m.t) * m.flight > WARN_MISSILE_SECS) continue;
    let covered = false;
    for (let k = 0; k <= 24; k++) {
      const t = m.t + ((1 - m.t) * k) / 24;
      const u = 1 - t;
      const x = u * u * m.x0 + 2 * u * t * m.cx + t * t * m.x1;
      const y = u * u * m.y0 + 2 * u * t * m.cy + t * t * m.y1;
      const d = Math.hypot(x - BASE[me].x, y - BASE[me].y);
      if (d < SHIELD_R + 0.05) {
        covered = Math.abs(angleFrom(me, x, y) - s.shield[me]) < SHIELD_HALF - 0.08;
        break;
      }
    }
    if (!covered) return true;
  }
  if (s.duration - s.time <= WARN_TIME_SECS) {
    const behind = me === 'p' ? s.strikes.p <= s.strikes.l : s.strikes.p > s.strikes.l;
    if (behind) return true;
  }
  return false;
}

export const SNAP_PX = 24;

// Snap a tap (world coords) to the nearest target centre if within SNAP_PX CSS pixels.
export function snapTouchAim(
  tap: { x: number; y: number },
  targets: Target[],
  pxPerUnit: number,
): { x: number; y: number } {
  const maxD = SNAP_PX / Math.max(1, pxPerUnit);
  let best: Target | null = null;
  let bestD = maxD;
  for (const t of targets) {
    const d = Math.hypot(t.x - tap.x, t.y - tap.y);
    if (d <= bestD) { best = t; bestD = d; }
  }
  return best ? { x: best.x, y: best.y } : { x: tap.x, y: tap.y };
}
