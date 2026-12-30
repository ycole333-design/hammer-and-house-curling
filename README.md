# Hammer & House — Curling

An original top-down curling game for the desktop browser. You throw red stones
against a computer skip (yellow) over a full match: draws, guards, freezes and
takeouts, sweeping that really changes the stone's path, house scoring, hammer
rotation, blank ends and extra ends. No libraries, no network requests, no
external assets — one canvas, synthesized WebAudio sound, keyboard + mouse.

## Run it

```sh
node serve.ts            # then open http://localhost:8080
```

Or just open `game/index.html` in a browser (it works from `file://` too).

To build the make.fun dossier locally:

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
```

## How to play

- **Format**: Quick (4 ends × 6 stones), Classic (8 × 8) or Championship
  (10 × 8); CPU skip at Club / Pro / Elite strength.
- **Aim** with the mouse (or ←/→, A/D). The dotted line predicts the curling
  path and the ghost circle shows where the stone would rest.
- **Weight**: hold CLICK or SPACE to charge, release to deliver. ↑/↓ or the
  mouse wheel fine-tunes; the meter marks draw weight and hit weight.
- **Turn**: Q/E sets in-turn / out-turn (−2…+2). A turning stone curls
  sideways, most strongly as it slows — aim off to allow for it.
- **Sweep**: while a stone slides, hold the mouse or SPACE and shake. Sweeping
  warms the ice: less friction, less curl, so the stone runs straighter and
  farther. You may sweep your own stone any time, and a CPU stone once it
  passes the tee line (real rules). The CPU sweeps its own light draws.
- **Scoring**: after each end only the team with shot stone (closest to the
  button) scores, one point per stone closer than the opponent's best.
- **Hammer**: last stone of the end. Score and you give it up; blank the end
  (nobody scores) to keep it. Level scores after the last end go to an
  extra end.
- **Rules enforced**: a stone short of the far hog line that touched nothing
  is hogged and removed; stones crossing the sideline, hitting the boards, or
  wholly past the back line are out of play.
- **Keys**: P pause · H help · TAB scoreboard · R restart match · M mute ·
  ENTER confirm.

## Design notes

- `game/src/game.js` is split into a pure simulation core (geometry, physics,
  scoring, AI) and the browser UI. The core is exported for Node, so
  `node tests/selftest.mjs` verifies draw weight, curl direction, sweeping,
  takeouts, scoring edge cases and a full AI-vs-AI end headlessly (37 checks).
- The CPU skip does not use canned shots: it proposes candidate draws, guards,
  freezes and takeouts, plays each one out with the *same* physics the player
  feels, scores the resulting position (shot stone, buried stones, guards,
  end-score differential weighted by stones remaining), keeps the best, then
  adds human error scaled by difficulty.
- Physics: friction deceleration, late-ice curl proportional to turn,
  near-elastic equal-mass stone collisions with a little spin transfer, and
  sweeping as a friction/curl modifier on the delivered stone.
- Screenshots in `screenshots/` are real renders of the game page in headless
  Chromium at 1280×720, using the deterministic `?shot=action|aim|score|title`
  states listed in `shots.json` (the normal game opens on the title screen).
- `vendor/makefun-game.ts` is the make.fun kit library, kept exactly as
  shipped; `main.ts` follows the kit starter's dossier logic with this game's
  description. Everything else — game code, art, sound, screenshots — is
  original to this entry.

## License

MIT — see `LICENSE` (SPDX-License-Identifier: MIT).
