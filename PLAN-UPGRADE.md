# Upgrade plan — from one-day build to something worth showing

Written 28 Nov 2026, after the mobile polish on branch `mobile-polish`. Builds on `PLAN.md`
(the original build plan); where the two disagree, this file wins.

Effort is in focused days with Claude doing the typing. Each phase ships on its own and leaves
the game playable — none depends on a later one.

| Phase | What | Effort |
|---|---|---|
| 1 | Retest on real phones + rename to an original name and look | 1.5–2 days |
| 2 | Visual pass: modern globe, WebGPU bloom | 3–4 days |
| 3 | Live commentator (Claude) — the sim AI still plays | 2–3 days |
| 4 | Tournament night, replays, double-or-quits | 4–5 days |
| 5 | Hardware: vibration grips first, optional trigger-only TENS | 5–8 days + parts |

---

## Phase 1 — retest, then rename (1.5–2 days)

**Why first:** the game is already public on GitHub Pages, and it still wears the film: `LARGO`,
`007`, "Mr. Bond" taunts, the 1983 casino quote, the "Largo Edition" name. `PLAN.md`'s own IP note
says rename before going public — that moment has passed.

1. **Real-device retest (0.5 day).** iPhone Safari + an Android Chrome phone, both orientations,
   rotation lock on and off. Check: first-tap audio, announcer clips (iOS blocks `Audio.play()`
   outside a tap — may need a one-time unlock clip), the hold-screen grip during a shock,
   2-player via table code across two phones, Google sign-in redirect on mobile.
   Add "Add to Home Screen" manifest + icon so it launches full-screen with no browser bars.
2. **Rename (1 day).** Pick an original name (working shortlist: *Hold the Line*, *Last Grip*,
   *Stake the World*, *Sovereign*). Replace every film-lifted string — about 40 hits across
   `src/` and `index.html` — with original characters (e.g. a house champion called *THE
   CROUPIER* instead of LARGO; the player is just their arcade name, never 007). Rewrite all taunts
   and the rules card in our own words. Re-record announcer lines only where they say a lifted name.
3. **Own look (0.5 day).** New palette and logotype so the vector style is ours, not a film still.
   Move the repo/Pages path when the name is settled (redirect page left at `/domination/`).

**Done when:** a stranger can play a full ladder on a phone with sound, and nothing on screen
or in the repo quotes the film.

## Phase 2 — visual pass (3–4 days)

1. **Design first in Claude Design (0.5–1 day):** title screen, HUD, game-over, mobile
   portrait and landscape layouts. Export tokens (colours, type, spacing) and build to them.
2. **Modern globe (1–1.5 days):** replace the lat/long wireframe with a real-coastline globe —
   country outlines from Natural Earth (public domain) as line geometry on a sphere, slow spin,
   the round's country lifting off the globe into the duel view as the transition.
3. **WebGPU renderer with WebGL fallback (1–1.5 days):** move to `three/webgpu` with its node-based
   bloom; keep the current `EffectComposer` path as the fallback for browsers without WebGPU
   (older iPhones). Re-implement the CRT shader as a node pass. Budget: 60 fps on a mid-range
   phone at the current 1.5× pixel-ratio cap; auto-drop bloom resolution if frames slip.
4. Split the 755 kB bundle (Supabase + QR loaded lazily) so first paint on mobile is quicker.

**Done when:** side-by-side screenshots read as a new game, and the fps budget holds on a phone.

## Phase 3 — live commentator (2–3 days)

**Rule:** Claude (`claude-sonnet-5-5`) only *talks*. The existing scripted sim AI still makes every
move, so the game stays deterministic, replayable and multiplayer-safe.

1. **Event feed:** the sim already emits round start, strikes, missile launches, shield blocks,
   shocks, forfeits. Batch them every ~3 s into a compact JSON summary.
2. **Tiny server proxy** (Supabase Edge Function — already in use, no new paid service) holds the
   API key; the browser never sees it. Rate-limit per table; hard monthly spend cap.
3. **Commentator persona:** original casino-host character from Phase 1; short lines (≤ 15 words),
   prompt-cached system prompt, streaming so the line lands while the moment is still on screen.
   Spoken via the existing announcer path (ElevenLabs where cached, browser speech otherwise).
4. **Fallback:** if the call fails or is slow (> 1.5 s), use the current scripted taunts — the
   game never waits on the model.

**Done when:** a full match produces commentary that references what actually happened, with no
stalls, and costs pennies per match (log it).

## Phase 4 — tournament night, replays, double-or-quits (4–5 days)

1. **Double-or-quits (0.5 day):** after any lost round the loser may call it — next rung at 2×
   stake and 2× buzz. Accepting is opt-in for both players in multiplayer.
2. **Replays (1–1.5 days):** the sim is fixed-tick and seeded, so a replay is just seed + inputs
   (a few kB). Save the last match, play back at 1×/2×, share as a link (Supabase row). Commentary
   from Phase 3 can re-run over a replay.
3. **Tournament night (2–3 days):** 4–8 players, bracket on the big screen, pass-the-phone or
   each player on their own phone via table codes; running pot, marquee names, winner's screen.
   The Ledger (already built) records career winnings across nights.

**Done when:** an 8-player bracket runs start to finish in one evening without anyone touching
the laptop between matches.

## Phase 5 — hardware (5–8 days + parts)

Order is deliberate: **grip-sense and vibration first**; electrical stimulation is optional,
last, and only ever through a certified commercial device.

### 5a. Vibration grips (3–4 days, about £15–25 per player)

- ESP32 per table, 2 ERM coin motors per player epoxied into 3D-printed handles, driven via a
  MOSFET/driver board (never straight off the GPIO pins).
- **Grip-sense pads:** capacitive touch pads on the handles (ESP32 touch pins) so *physically
  letting go* forfeits — the best feature in the whole plan, build it before anything else.
- Browser link: Web Serial (Chrome, no install) or the existing grip-relay WebSocket.
  Protocol unchanged from `PLAN.md`: `BUZZ <player> <0-100> <ms>` out, `GRIP <player> <held|released>` back.
- Software caps: max pulse 500 ms, cooldown between pulses, intensity scaled to stake.

### 5b. Optional TENS add-on (2–4 days, only after 5a is solid)

**Strict rules — not negotiable, and they override `PLAN.md` §3 where it differs:**

- **Never a home-built shock circuit.** No transformers, no boost converters, no "taser" kits,
  no relays or switches in the electrode wiring. We only ever touch the **trigger**.
- Use an **off-the-shelf, battery-powered, medically certified TENS unit** (CE/UKCA marked),
  **one separate unit per player** — never shared, never mains-powered.
- **Trigger-only:** an optocoupler across the unit's own start/pulse button. The game can only
  "press the button"; it can never raise intensity. (Note: `PLAN.md` line 136 says intensity is
  "ever software-raisable" — that is a typo for **never**.)
- Intensity ceiling is set by hand on the unit's own dial before play, starting at its lowest.
- Electrodes on **one forearm/hand only** — the current path never crosses the chest.
- Not for anyone with a pacemaker or other implant, heart condition, epilepsy, pregnancy, or under
  18. Spoken opt-in before every match; anyone can stop at any time.
- Big red physical kill switch that cuts the trigger line; software pulse cap ≤ 500 ms with
  cooldown; auto-off if the browser disconnects.
- Follow the TENS unit's own instructions and warnings at all times; if anything feels wrong,
  stop and unplug.

**Done when (5a):** two players at the table, letting go forfeits, the loser's grips buzz with
intensity rising up the ladder. 5b only if 5a has been played for real and still feels worth it.

---

## Suggested order and checkpoints

1. Merge `mobile-polish` after a real-phone check → deploy.
2. Phase 1 → deploy under the new name.
3. Phases 2 and 3 can run in parallel (different files: render vs. a new commentator module).
4. Phase 4 after 3 (replays reuse the commentary event feed).
5. Phase 5 any time — it only needs the existing grip protocol.
