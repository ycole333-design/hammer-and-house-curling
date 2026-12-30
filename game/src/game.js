/*
 * Hammer & House — an original top-down curling game.
 * SPDX-License-Identifier: MIT
 *
 * You (red stones) play a full match against a computer skip (yellow stones):
 * configurable ends and stones per end, aim / weight / turn (spin), sweeping that
 * genuinely changes friction and curl, stone-on-stone collisions, house scoring,
 * hammer rotation, blank ends, extra ends, pause / help / restart, and synthesized
 * WebAudio sound. No libraries, no network requests, no external assets: every
 * pixel is drawn on one canvas and every sound is synthesized.
 *
 * The file is split in two: a pure simulation core (geometry, physics, scoring,
 * and the AI skip, which chooses shots by simulating candidates with the same
 * physics the player feels) and, guarded by `typeof document`, the browser UI.
 * The core is exported for Node so tests/selftest.mjs can verify it headlessly.
 */
'use strict';

/* ============================== simulation core ============================== */

const W = 1280, H = 720;
const SHEET = { x0: 56, x1: 1224, y0: 164, y1: 604 };
const CY = (SHEET.y0 + SHEET.y1) / 2;              // centre line, 384
const HACK = { x: 150, y: CY };                    // delivery point
const TEE = { x: 1046, y: CY };                    // centre of the house (the button)
const HOUSE_R = 112;                               // 12-foot ring radius, px
const STONE_R = 15;
const HOG_NEAR = 300, HOG_FAR = 828, BACK_LINE = 1158;
const FRICTION = 66;                               // ice deceleration, px/s^2
const RESTITUTION = 0.92;                          // stone-on-stone bounciness
const CURL_K = 6.2;                                // lateral accel per unit of turn

const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
const dist2 = (ax, ay, bx, by) => { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; };
const distToTee = (s) => Math.hypot(s.x - TEE.x, s.y - TEE.y);

/* Weight (power) 0..100 maps to release speed. Draw weight to the button is ~52. */
function powerToSpeed(p) { return 120 + 4.3 * p; }
function speedToPower(v) { return (v - 120) / 4.3; }
function drawPowerTo(x, y) {
  const d = Math.hypot(x - HACK.x, y - HACK.y);
  return clamp(speedToPower(Math.sqrt(2 * FRICTION * d)), 5, 100);
}

let nextStoneId = 1;
function makeStone(team, x, y) {
  return {
    id: nextStoneId++, team, x, y, vx: 0, vy: 0,
    spin: 0, angle: Math.random() * Math.PI * 2, angVel: 0,
    moving: false, removed: false, hitSomething: false, fade: 1,
    speckles: Array.from({ length: 26 }, () => ({
      a: Math.random() * Math.PI * 2, r: Math.sqrt(Math.random()) * (STONE_R - 3),
      s: 0.6 + Math.random() * 1.5, dark: Math.random() < 0.6,
    })),
  };
}
function cloneStones(stones) {
  return stones.map((s) => ({ ...s, speckles: s.speckles }));
}
function stoneSpeed(s) { return Math.hypot(s.vx, s.vy); }
function allStopped(stones) {
  return stones.every((s) => s.removed || stoneSpeed(s) < 0.01);
}

/*
 * Advance every stone by dt seconds. opts: { activeId, sweep } where sweep is the
 * current sweeping intensity 0..1 applied to the delivered stone: sweeping warms
 * the ice, so friction drops by up to 15% and curl is straightened by up to half.
 * Returns impact / out-of-play events for sound and particles.
 */
function stepPhysics(stones, dt, opts = {}) {
  const events = [];
  const sweep = clamp(opts.sweep || 0, 0, 1);
  for (const s of stones) {
    if (s.removed) continue;
    let sp = stoneSpeed(s);
    if (sp < 0.01) { s.vx = 0; s.vy = 0; s.moving = false; continue; }
    s.moving = true;
    const swept = s.id === opts.activeId ? sweep : 0;
    // Curl: a turning stone drifts sideways, most strongly as it slows down.
    if (s.spin !== 0) {
      const late = clamp(1.18 - sp / 400, 0.12, 1);
      const a = s.spin * CURL_K * late * (1 - 0.5 * swept);
      const rx = -s.vy / sp, ry = s.vx / sp;       // right of travel (screen coords)
      s.vx += rx * a * dt; s.vy += ry * a * dt;
      sp = stoneSpeed(s);
    }
    // Friction.
    const decel = FRICTION * (1 - 0.15 * swept) * dt;
    if (sp <= decel) { s.vx = 0; s.vy = 0; s.moving = false; }
    else { const k = (sp - decel) / sp; s.vx *= k; s.vy *= k; }
    s.x += s.vx * dt; s.y += s.vy * dt;
    s.angle += s.angVel * dt;
    s.angVel *= Math.max(0, 1 - 0.35 * dt);
    // Boards and sidelines: a stone that leaves the sheet is out of play.
    if (s.x + STONE_R >= SHEET.x1 - 2 || s.x - STONE_R <= SHEET.x0 + 2 ||
        s.y < SHEET.y0 || s.y > SHEET.y1) {
      s.removed = true; s.moving = false;
      events.push({ type: 'out', x: clamp(s.x, SHEET.x0, SHEET.x1), y: clamp(s.y, SHEET.y0, SHEET.y1), stone: s });
      s.vx = 0; s.vy = 0;
    }
  }
  // Stone-on-stone collisions: equal masses, near-elastic, with a little spin transfer.
  for (let i = 0; i < stones.length; i++) {
    const a = stones[i]; if (a.removed) continue;
    for (let j = i + 1; j < stones.length; j++) {
      const b = stones[j]; if (b.removed) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d2 = dx * dx + dy * dy, min = STONE_R * 2;
      if (d2 >= min * min || d2 === 0) continue;
      const d = Math.sqrt(d2), nx = dx / d, ny = dy / d, overlap = (min - d) / 2;
      a.x -= nx * overlap; a.y -= ny * overlap;
      b.x += nx * overlap; b.y += ny * overlap;
      const vn = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;   // closing speed
      if (vn > 0) {
        const impulse = (1 + RESTITUTION) * vn / 2;
        a.vx -= impulse * nx; a.vy -= impulse * ny;
        b.vx += impulse * nx; b.vy += impulse * ny;
        a.moving = b.moving = true;
        if (a.id === opts.activeId) a.hitSomething = true;
        if (b.id === opts.activeId) b.hitSomething = true;
        const spinGive = (a.spin - b.spin) * 0.12;
        b.spin = clamp(b.spin + spinGive, -2, 2);
        a.spin = clamp(a.spin - spinGive, -2, 2);
        b.angVel += a.angVel * 0.25; a.angVel *= 0.8;
        if (vn > 14) events.push({ type: 'clack', x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, impact: vn });
      }
    }
  }
  return events;
}

/*
 * Rules applied once everything stops: a delivered stone that never crossed the
 * far hog line, touched nothing and is not in the house is hogged and removed;
 * a stone wholly beyond the back line is out. Returns 'hogged' or null.
 */
function cleanupAfterShot(stones, active) {
  let note = null;
  for (const s of stones) {
    if (!s.removed && s.x - STONE_R > BACK_LINE) s.removed = true;
  }
  if (active && !active.removed && !active.hitSomething &&
      active.x + STONE_R < HOG_FAR && distToTee(active) > HOUSE_R + STONE_R) {
    active.removed = true; note = 'hogged';
  }
  return note;
}

/* Stones counting in the house (any part of the stone inside the 12-foot ring). */
function houseStones(stones) {
  return stones
    .filter((s) => !s.removed && distToTee(s) - STONE_R <= HOUSE_R)
    .sort((a, b) => distToTee(a) - distToTee(b));
}
/* End scoring: only the team with shot stone scores, one per stone closer than
 * the opponent's best. A blank end scores 0-0 and the hammer stays put. */
function scoreEnd(stones) {
  const inHouse = houseStones(stones);
  if (inHouse.length === 0) return { team: null, points: 0, shot: null };
  const leader = inHouse[0].team;
  let points = 0;
  for (const s of inHouse) { if (s.team !== leader) break; points++; }
  return { team: leader, points, shot: inHouse[0] };
}
function shotStone(stones) {
  const live = stones.filter((s) => !s.removed);
  if (!live.length) return null;
  return live.reduce((best, s) => (distToTee(s) < distToTee(best) ? s : best));
}

/* Simulate one delivery on a clone; used by the AI and by aim prediction. */
function simulateShot(stones, team, angle, power, spin, sweep = 0) {
  const sim = cloneStones(stones.filter((s) => !s.removed));
  const stone = makeStone(team, HACK.x, HACK.y);
  const v = powerToSpeed(power);
  stone.vx = Math.cos(angle) * v; stone.vy = Math.sin(angle) * v;
  stone.spin = spin; stone.angVel = spin * 1.1; stone.moving = true;
  sim.push(stone);
  const dt = 1 / 30;
  for (let t = 0; t < 14 && !allStopped(sim); t += dt) {
    stepPhysics(sim, dt, { activeId: stone.id, sweep });
  }
  cleanupAfterShot(sim, stone);
  return { stones: sim, delivered: stone };
}
/* Predicted path of a lone stone (the dotted aim guide): points + resting place. */
function predictPath(angle, power, spin) {
  const stone = makeStone('you', HACK.x, HACK.y);
  const v = powerToSpeed(power);
  stone.vx = Math.cos(angle) * v; stone.vy = Math.sin(angle) * v;
  stone.spin = spin; stone.moving = true;
  const pts = [{ x: stone.x, y: stone.y }];
  const dt = 1 / 60;
  for (let t = 0, acc = 0; t < 14 && !stone.removed && stoneSpeed(stone) > 0.01; t += dt, acc += dt) {
    stepPhysics([stone], dt, { activeId: stone.id, sweep: 0 });
    if (acc >= 0.14) { pts.push({ x: stone.x, y: stone.y }); acc = 0; }
  }
  return { pts, rest: { x: stone.x, y: stone.y }, out: stone.removed };
}

/* ------------------------------- the AI skip ------------------------------- */
/* The computer skip reads the house, proposes candidate shots (draws, guards,
 * takeouts, freezes), plays each one out with the real physics, and keeps the
 * best-scoring result — then adds human error scaled by difficulty. */

function evaluatePosition(stones, team, stonesLeftAfter) {
  const opp = team === 'you' ? 'cpu' : 'you';
  const score = scoreEnd(stones);
  const diff = score.team === team ? score.points : score.team === opp ? -score.points : 0;
  // The last stone of the end is worth far more than an early stone.
  let value = diff * (stonesLeftAfter === 0 ? 40 : 11);
  for (const s of stones) {
    if (s.removed) continue;
    const d = distToTee(s);
    const sign = s.team === team ? 1 : -1;
    if (d - STONE_R <= HOUSE_R) value += sign * (1.6 - d / (HOUSE_R + STONE_R)) * 2.2;
    // A guard in the free-guard zone, covering the centre, is an asset.
    if (s.x > HOG_FAR && s.x < TEE.x - 20 && d > HOUSE_R && Math.abs(s.y - CY) < 78) {
      value += sign * (stonesLeftAfter >= 3 ? 1.1 : 0.35);
    }
  }
  const shot = shotStone(stones);
  if (shot && distToTee(shot) - STONE_R <= HOUSE_R) {
    value += shot.team === team ? 2.6 : -2.6;
    // Buried shot stone: a friendly guard directly in front of it.
    const buried = stones.some((g) => !g.removed && g.team === shot.team && g !== shot &&
      g.x < shot.x - 24 && g.x > HOG_FAR && Math.abs(g.y - shot.y) < 34);
    if (buried) value += shot.team === team ? 1.8 : -1.8;
  }
  return value;
}

function gaussian() { // Box–Muller, mean 0, sd 1
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const DIFFICULTY = {
  club:  { label: 'Club',  angleErr: 0.0062, powerErr: 1.25 },
  pro:   { label: 'Pro',   angleErr: 0.0036, powerErr: 0.75 },
  elite: { label: 'Elite', angleErr: 0.0019, powerErr: 0.42 },
};

function chooseAiShot(stones, team, stonesLeftAfter, difficulty = 'pro') {
  const opp = team === 'you' ? 'cpu' : 'you';
  const targets = [
    { x: TEE.x, y: TEE.y }, { x: TEE.x - 8, y: TEE.y - 34 }, { x: TEE.x - 8, y: TEE.y + 34 },
    { x: TEE.x + 26, y: TEE.y - 18 }, { x: TEE.x + 26, y: TEE.y + 18 },
    { x: 880, y: CY }, { x: 880, y: CY - 46 }, { x: 880, y: CY + 46 },   // guards
  ];
  const oppShot = shotStone(stones.filter((s) => s.team === opp));
  if (oppShot && distToTee(oppShot) - STONE_R <= HOUSE_R + 30) {
    targets.push({ x: oppShot.x, y: oppShot.y });                          // takeout / freeze
    targets.push({ x: oppShot.x - 34, y: oppShot.y });                     // freeze in front
  }
  const ownShot = shotStone(stones.filter((s) => s.team === team));
  if (ownShot && distToTee(ownShot) - STONE_R <= HOUSE_R) {
    targets.push({ x: ownShot.x - 120, y: ownShot.y });                   // guard the shot stone
  }
  let best = null;
  for (const t of targets) {
    const baseAngle = Math.atan2(t.y - HACK.y, t.x - HACK.x);
    const basePower = drawPowerTo(t.x, t.y);
    for (const dAngle of [-0.016, 0, 0.016]) {
      for (const dPower of [-5, -2, 0, 3, 7, 13, 20]) {
        for (const spin of [-1, 1]) {
          const angle = baseAngle + dAngle;
          const power = clamp(basePower + dPower, 8, 100);
          const { stones: after } = simulateShot(stones, team, angle, power, spin);
          const value = evaluatePosition(after, team, stonesLeftAfter)
            - Math.abs(dPower) * 0.012;    // prefer the simpler shot on ties
          if (!best || value > best.value) best = { angle, power, spin, value };
        }
      }
    }
  }
  const err = DIFFICULTY[difficulty] || DIFFICULTY.pro;
  return {
    angle: best.angle + gaussian() * err.angleErr,
    power: clamp(best.power + gaussian() * err.powerErr, 8, 100),
    spin: best.spin,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    W, H, SHEET, CY, HACK, TEE, HOUSE_R, STONE_R, HOG_FAR, BACK_LINE, FRICTION,
    powerToSpeed, speedToPower, drawPowerTo, makeStone, cloneStones, stoneSpeed,
    allStopped, stepPhysics, cleanupAfterShot, houseStones, scoreEnd, shotStone,
    simulateShot, predictPath, evaluatePosition, chooseAiShot, DIFFICULTY, distToTee,
  };
}

/* ================================ browser UI ================================ */

if (typeof document !== 'undefined') {
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const params = new URLSearchParams(location.search);
  const shotMode = params.get('shot');           // deterministic screenshot states
  const TEAM = {
    you: { name: 'YOU', color: '#e33b3b', dark: '#8f1d1d', light: '#ff7a6b' },
    cpu: { name: 'CPU', color: '#f2b705', dark: '#9a7203', light: '#ffd94d' },
  };
  const FORMATS = [
    { id: 'quick', label: 'Quick · 4 ends × 6 stones', ends: 4, stones: 6 },
    { id: 'classic', label: 'Classic · 8 ends × 8 stones', ends: 8, stones: 8 },
    { id: 'champ', label: 'Championship · 10 ends × 8 stones', ends: 10, stones: 8 },
  ];

  const G = {
    screen: 'title',            // title | play | endSummary | matchOver
    format: FORMATS[1], difficulty: 'pro',
    stones: [], active: null, trail: [], particles: [],
    end: 1, endsTotal: 8, perEnd: 8, hammer: 'cpu', thrower: 'you',
    thrown: { you: 0, cpu: 0 }, ends: [], totals: { you: 0, cpu: 0 },
    phase: 'aiming',            // aiming | charging | sliding | aiThinking | settling
    aimAngle: 0, power: 52, spin: 1, chargeDir: 1,
    sweepHeld: false, sweepIntensity: 0, mouse: { x: TEE.x, y: CY, down: false, shake: 0 },
    aiTimer: 0, aiPlan: null, settleTimer: 0, lastShotNote: '',
    banner: null, paused: false, help: false, showBoard: false, muted: false,
    buttons: [], time: 0, shake: 0, extraEnd: false, winner: null,
    prevShotTeam: null, message: '',
  };

  function say(text) { if (statusEl) statusEl.textContent = text; }
  function banner(title, sub = '', color = '#ffffff') {
    G.banner = { title, sub, color, t: 0, life: 2.4 };
  }

  /* ------------------------------ match flow ------------------------------ */
  function startMatch() {
    G.endsTotal = G.format.ends; G.perEnd = G.format.stones;
    G.end = 1; G.ends = []; G.totals = { you: 0, cpu: 0 };
    G.hammer = Math.random() < 0.5 ? 'you' : 'cpu';   // coin toss for first hammer
    G.extraEnd = false; G.winner = null;
    G.screen = 'play';
    startEnd();
    banner(G.hammer === 'you' ? 'YOU WIN THE TOSS' : 'CPU WINS THE TOSS',
      `${TEAM[G.hammer].name} has the hammer (last stone) in end 1`,
      TEAM[G.hammer].light);
    say(`Match started. ${G.endsTotal} ends, ${G.perEnd} stones each. ${TEAM[G.hammer].name} has the hammer.`);
  }
  function startEnd() {
    G.stones = []; G.active = null; G.trail = []; G.particles = [];
    G.thrown = { you: 0, cpu: 0 };
    G.thrower = G.hammer === 'you' ? 'cpu' : 'you';   // non-hammer throws first
    G.aimAngle = 0; G.power = 52; G.spin = 1;
    beginTurn();
  }
  function beginTurn() {
    G.prevShotTeam = (() => { const s = shotStone(G.stones); return s && distToTee(s) - STONE_R <= HOUSE_R ? s.team : null; })();
    if (G.thrower === 'cpu') {
      G.phase = 'aiThinking'; G.aiTimer = shotMode ? 999 : 0.85; G.aiPlan = null;
      G.message = 'CPU skip is reading the ice…';
    } else {
      G.phase = 'aiming';
      G.message = G.thrown.you === G.perEnd - 1 && G.hammer === 'you'
        ? 'Hammer stone — make it count' : 'Your stone';
    }
    say(`${G.message}. End ${G.end}, score you ${G.totals.you}, CPU ${G.totals.cpu}.`);
  }
  function deliver(team, angle, power, spin) {
    const s = makeStone(team, HACK.x, HACK.y);
    const v = powerToSpeed(power);
    s.vx = Math.cos(angle) * v; s.vy = Math.sin(angle) * v;
    s.spin = spin; s.angVel = spin * 1.15; s.moving = true;
    G.stones.push(s); G.active = s; G.trail = [{ x: s.x, y: s.y, sweep: 0 }];
    G.thrown[team]++;
    G.phase = 'sliding'; G.sweepIntensity = 0;
    G.message = team === 'you' ? 'Sweep! Hold mouse / SPACE and shake' : 'CPU stone away…';
    sound.release();
  }
  function finishShot() {
    const note = cleanupAfterShot(G.stones, G.active);
    const score = scoreEnd(G.stones);
    const shot = shotStone(G.stones);
    const shotInHouse = shot && distToTee(shot) - STONE_R <= HOUSE_R;
    if (note === 'hogged') banner('HOGGED!', 'Short of the far hog line — stone removed', '#ffb3a7');
    else if (G.prevShotTeam && G.prevShotTeam !== G.thrower && shotInHouse && shot.team === G.thrower) {
      banner('TAKEOUT!', `${TEAM[G.thrower].name} now holds shot stone`, TEAM[G.thrower].light);
    } else if (shotInHouse && shot.team === G.thrower && G.active && shot.id === G.active.id) {
      banner('SHOT STONE', 'Closest to the button', TEAM[G.thrower].light);
    } else if (G.active && !G.active.removed && G.active.x > HOG_FAR && G.active.x < TEE.x - 30 &&
               distToTee(G.active) > HOUSE_R && Math.abs(G.active.y - CY) < 80) {
      banner('GUARD UP', 'Covering the house', TEAM[G.thrower].light);
    }
    if (score.team) sound.chime(score.team === 'you');
    G.active = null; G.sweepIntensity = 0;
    const totalThrown = G.thrown.you + G.thrown.cpu;
    if (totalThrown >= G.perEnd * 2) { finishEnd(score); return; }
    G.thrower = G.thrower === 'you' ? 'cpu' : 'you';
    beginTurn();
  }
  function finishEnd(score) {
    const row = { you: score.team === 'you' ? score.points : 0, cpu: score.team === 'cpu' ? score.points : 0 };
    G.ends.push(row);
    G.totals.you += row.you; G.totals.cpu += row.cpu;
    G.lastEndScore = score;
    // Hammer: the team that did not score gets it; a blank end keeps it where it is.
    if (score.team) G.hammer = score.team === 'you' ? 'cpu' : 'you';
    const lastEnd = G.end >= G.endsTotal;
    if (lastEnd && G.totals.you !== G.totals.cpu) {
      G.winner = G.totals.you > G.totals.cpu ? 'you' : 'cpu';
      G.screen = 'matchOver';
      banner(G.winner === 'you' ? 'YOU WIN THE MATCH' : 'CPU WINS THE MATCH',
        `Final score ${G.totals.you} – ${G.totals.cpu}`, TEAM[G.winner].light);
      sound.fanfare(G.winner === 'you');
      say(`Match over. Final score you ${G.totals.you}, CPU ${G.totals.cpu}.`);
    } else {
      G.screen = 'endSummary';
      if (lastEnd) { G.extraEnd = true; }
      say(`End ${G.end} complete. Score you ${G.totals.you}, CPU ${G.totals.cpu}.`);
    }
  }
  function nextEnd() {
    if (G.extraEnd) { G.endsTotal++; G.extraEnd = false; }
    G.end++;
    G.screen = 'play';
    startEnd();
    banner(G.end > G.format.ends ? 'EXTRA END' : `END ${G.end}`,
      `${TEAM[G.hammer].name} has the hammer`, TEAM[G.hammer].light);
  }

  /* --------------------------------- sound --------------------------------- */
  const sound = (() => {
    let ac = null, master = null, slideGain = null, noiseBuf = null;
    function ensure() {
      if (ac || shotMode) return;
      try {
        ac = new (window.AudioContext || window.webkitAudioContext)();
        master = ac.createGain(); master.gain.value = G.muted ? 0 : 0.5;
        master.connect(ac.destination);
        noiseBuf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
        const src = ac.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
        const filter = ac.createBiquadFilter(); filter.type = 'bandpass';
        filter.frequency.value = 420; filter.Q.value = 0.7;
        slideGain = ac.createGain(); slideGain.gain.value = 0;
        src.connect(filter).connect(slideGain).connect(master); src.start();
      } catch (e) { ac = null; }
    }
    function burst(freq, dur, gain, type = 'bandpass') {
      if (!ac) return;
      const src = ac.createBufferSource(); src.buffer = noiseBuf;
      src.playbackRate.value = 0.8 + Math.random() * 0.4;
      const f = ac.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = 1.1;
      const g = ac.createGain();
      g.gain.setValueAtTime(gain, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + dur);
      src.connect(f).connect(g).connect(master); src.start(); src.stop(ac.currentTime + dur + 0.05);
    }
    function tone(freq, dur, gain, delay = 0, type = 'sine') {
      if (!ac) return;
      const o = ac.createOscillator(); o.type = type; o.frequency.value = freq;
      const g = ac.createGain(); const t = ac.currentTime + delay;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(gain, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g).connect(master); o.start(t); o.stop(t + dur + 0.05);
    }
    return {
      ensure,
      setMuted(m) { if (master) master.gain.value = m ? 0 : 0.5; },
      click() { ensure(); tone(660, 0.07, 0.12, 0, 'triangle'); },
      release() { ensure(); burst(300, 0.25, 0.10, 'lowpass'); },
      clack(impact) { burst(1900, 0.09, clamp(impact / 900, 0.04, 0.4)); tone(2350, 0.06, clamp(impact / 4000, 0.01, 0.09)); },
      sweep() { burst(2600, 0.13, 0.05, 'highpass'); },
      chime(good) { tone(good ? 784 : 523, 0.35, 0.10); tone(good ? 988 : 659, 0.4, 0.08, 0.09); },
      fanfare(win) { [523, 659, 784, 1047].forEach((f, i) => tone(win ? f : f * 0.75, 0.5, 0.11, i * 0.13, 'triangle')); },
      slide(speed, sweeping) {
        if (!slideGain) return;
        const target = clamp(speed / 1400, 0, 0.30) + (sweeping ? 0.05 : 0);
        slideGain.gain.setTargetAtTime(target, ac.currentTime, 0.08);
      },
    };
  })();

  /* --------------------------------- input --------------------------------- */
  function toGame(ev) {
    const r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left) * W / r.width, y: (ev.clientY - r.top) * H / r.height };
  }
  function buttonAt(x, y) {
    return G.buttons.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  }
  canvas.addEventListener('mousemove', (ev) => {
    const p = toGame(ev);
    G.mouse.shake = Math.min(60, G.mouse.shake + Math.hypot(p.x - G.mouse.x, p.y - G.mouse.y));
    G.mouse.x = p.x; G.mouse.y = p.y;
    if (G.screen === 'play' && G.phase === 'aiming' && !G.paused && !G.help &&
        p.x > HACK.x + 30 && p.y > SHEET.y0 - 30 && p.y < SHEET.y1 + 30) {
      G.aimAngle = clamp(Math.atan2(p.y - HACK.y, p.x - HACK.x), -0.15, 0.15);
    }
    canvas.style.cursor = buttonAt(p.x, p.y) ? 'pointer' : 'crosshair';
  });
  canvas.addEventListener('mousedown', (ev) => {
    sound.ensure();
    const p = toGame(ev); G.mouse.x = p.x; G.mouse.y = p.y; G.mouse.down = true;
    const b = buttonAt(p.x, p.y);
    if (b) { sound.click(); b.action(); return; }
    if (G.screen === 'play' && !G.paused && !G.help) {
      if (G.phase === 'aiming' && G.thrower === 'you') { G.phase = 'charging'; G.chargeDir = 1; }
      else if (G.phase === 'sliding') G.sweepHeld = true;
    }
  });
  window.addEventListener('mouseup', () => {
    G.mouse.down = false;
    if (G.screen === 'play' && G.phase === 'charging' && !G.paused) {
      deliver('you', G.aimAngle, G.power, G.spin);
    }
    G.sweepHeld = false;
  });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    if (G.screen === 'play' && G.phase === 'aiming') {
      if (ev.shiftKey) G.spin = clamp(G.spin + (ev.deltaY < 0 ? 1 : -1), -2, 2);
      else G.power = clamp(G.power + (ev.deltaY < 0 ? 2 : -2), 5, 100);
    }
  }, { passive: false });

  const keys = {};
  window.addEventListener('keydown', (ev) => {
    const k = ev.key.toLowerCase();
    if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'tab'].includes(k)) ev.preventDefault();
    if (keys[k]) return; keys[k] = true;
    sound.ensure();
    if (k === 'm') { G.muted = !G.muted; sound.setMuted(G.muted); return; }
    if (k === 'h') { G.help = !G.help; return; }
    if (k === 'tab') { G.showBoard = !G.showBoard; return; }
    if (k === 'p' || k === 'escape') {
      if (G.help) G.help = false;
      else if (G.screen === 'play') G.paused = !G.paused;
      return;
    }
    if (G.help || G.paused) return;
    if (G.screen === 'title') {
      if (k === '1' || k === '2' || k === '3') G.format = FORMATS[Number(k) - 1];
      if (k === 'd') cycleDifficulty();
      if (k === 'enter' || k === ' ') startMatch();
      return;
    }
    if (G.screen === 'endSummary' && (k === 'enter' || k === ' ')) { nextEnd(); return; }
    if (G.screen === 'matchOver' && (k === 'enter' || k === ' ')) { startMatch(); return; }
    if (k === 'r' && G.screen === 'play') { startMatch(); return; }
    if (G.screen !== 'play') return;
    if (G.phase === 'aiming' && G.thrower === 'you') {
      if (k === 'q') G.spin = clamp(G.spin - 1, -2, 2);
      if (k === 'e') G.spin = clamp(G.spin + 1, -2, 2);
      if (k === ' ') { G.phase = 'charging'; G.chargeDir = 1; }
    } else if (G.phase === 'sliding' && k === ' ') {
      G.sweepHeld = true;
    }
  });
  window.addEventListener('keyup', (ev) => {
    const k = ev.key.toLowerCase(); keys[k] = false;
    if (k === ' ') {
      if (G.screen === 'play' && G.phase === 'charging' && !G.paused && !G.help) {
        deliver('you', G.aimAngle, G.power, G.spin);
      }
      G.sweepHeld = false;
    }
  });
  function cycleDifficulty() {
    const order = ['club', 'pro', 'elite'];
    G.difficulty = order[(order.indexOf(G.difficulty) + 1) % order.length];
  }
  function heldAimKeys(dt) {
    if (G.screen !== 'play' || G.phase !== 'aiming' || G.thrower !== 'you' || G.paused || G.help) return;
    const fine = keys['shift'] ? 0.25 : 1;
    if (keys['arrowleft'] || keys['a']) G.aimAngle = clamp(G.aimAngle - 0.055 * fine * dt, -0.15, 0.15);
    if (keys['arrowright'] || keys['d']) G.aimAngle = clamp(G.aimAngle + 0.055 * fine * dt, -0.15, 0.15);
    if (keys['arrowup'] || keys['w']) G.power = clamp(G.power + 26 * dt, 5, 100);
    if (keys['arrowdown'] || keys['s']) G.power = clamp(G.power - 26 * dt, 5, 100);
  }

  /* --------------------------------- update -------------------------------- */
  function spawnParticles(x, y, n, color, speed = 130) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, v = (0.3 + Math.random()) * speed;
      G.particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 30,
        life: 0.45 + Math.random() * 0.4, t: 0, color, r: 1 + Math.random() * 2.4 });
    }
  }
  function update(dt) {
    G.time += dt;
    if (G.banner) { G.banner.t += dt; if (G.banner.t > G.banner.life) G.banner = null; }
    G.shake = Math.max(0, G.shake - dt * 26);
    for (const p of G.particles) {
      p.t += dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 260 * dt;
    }
    G.particles = G.particles.filter((p) => p.t < p.life);
    if (G.paused || G.help || shotMode) { sound.slide(0, false); return; }
    heldAimKeys(dt);

    if (G.screen === 'play' && G.phase === 'charging') {
      G.power += G.chargeDir * 58 * dt;
      if (G.power >= 100) { G.power = 100; G.chargeDir = -1; }
      if (G.power <= 5) { G.power = 5; G.chargeDir = 1; }
    }
    if (G.screen === 'play' && G.phase === 'aiThinking') {
      G.aiTimer -= dt;
      if (G.aiTimer <= 0) {
        if (!G.aiPlan) {
          const leftAfter = (G.perEnd - G.thrown.cpu - 1) + (G.perEnd - G.thrown.you);
          G.aiPlan = chooseAiShot(G.stones, 'cpu', leftAfter, G.difficulty);
        }
        const plan = G.aiPlan; G.aiPlan = null;
        deliver('cpu', plan.angle, plan.power, plan.spin);
      }
    }
    if (G.screen === 'play' && G.phase === 'sliding' && G.active) {
      const a = G.active;
      // Sweeping: the player sweeps their own stone any time, and may sweep a CPU
      // stone once it passes the tee (real curling rules). Shaking the mouse while
      // holding sweeps harder. The CPU sweeps its own draws when they look light.
      let target = 0;
      const playerMaySweep = a.team === 'you' || a.x > TEE.x;
      if (G.sweepHeld && playerMaySweep) {
        target = clamp(0.55 + G.mouse.shake / 90, 0.55, 1);
      } else if (a.team === 'cpu' && a.x < HOG_FAR && stoneSpeed(a) < 185 && stoneSpeed(a) > 40) {
        target = 0.65;
      }
      G.sweepIntensity += (target - G.sweepIntensity) * Math.min(1, dt * 10);
      if (G.sweepIntensity > 0.25 && Math.random() < dt * 9) sound.sweep();
      G.mouse.shake *= Math.max(0, 1 - dt * 7);

      const steps = 3, sdt = dt / steps;
      for (let i = 0; i < steps; i++) {
        const events = stepPhysics(G.stones, sdt, { activeId: a.id, sweep: G.sweepIntensity });
        for (const ev of events) {
          if (ev.type === 'clack') {
            sound.clack(ev.impact);
            spawnParticles(ev.x, ev.y, Math.min(22, 4 + ev.impact / 14), '#eaf6ff');
            if (ev.impact > 190) G.shake = Math.min(7, ev.impact / 55);
          } else if (ev.type === 'out') {
            spawnParticles(ev.x, ev.y, 14, '#cfe8ff');
            if (ev.stone.id === a.id) banner('OUT OF PLAY', 'Through the house and gone', '#ffb3a7');
          }
        }
      }
      const last = G.trail[G.trail.length - 1];
      if (!last || Math.hypot(a.x - last.x, a.y - last.y) > 7) {
        G.trail.push({ x: a.x, y: a.y, sweep: G.sweepIntensity });
        if (G.trail.length > 220) G.trail.shift();
      }
      sound.slide(stoneSpeed(a), G.sweepIntensity > 0.25);
      if (allStopped(G.stones)) {
        G.phase = 'settling'; G.settleTimer = 0.55; sound.slide(0, false);
      }
    } else if (G.screen === 'play' && G.phase === 'settling') {
      G.settleTimer -= dt;
      if (G.settleTimer <= 0) finishShot();
    } else {
      sound.slide(0, false);
    }
  }

  /* ------------------------------- ice sheet ------------------------------- */
  const iceCanvas = document.createElement('canvas');
  iceCanvas.width = W; iceCanvas.height = H;
  (function paintIce() {
    const c = iceCanvas.getContext('2d');
    // Arena backdrop.
    const bg = c.createRadialGradient(W / 2, 330, 120, W / 2, 380, 900);
    bg.addColorStop(0, '#1d3350'); bg.addColorStop(0.55, '#12233a'); bg.addColorStop(1, '#081423');
    c.fillStyle = bg; c.fillRect(0, 0, W, H);
    // Crowd speckle above the sheet.
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 900; i++) {
      c.fillStyle = `rgba(${140 + rnd() * 110},${160 + rnd() * 90},${190 + rnd() * 60},${0.10 + rnd() * 0.22})`;
      c.fillRect(rnd() * W, 96 + rnd() * 52, 2.2, 2.2);
    }
    // Boards.
    const board = (y) => {
      const g = c.createLinearGradient(0, y, 0, y + 22);
      g.addColorStop(0, '#0e4d8f'); g.addColorStop(1, '#082f59');
      c.fillStyle = g; c.fillRect(SHEET.x0 - 14, y, SHEET.x1 - SHEET.x0 + 28, 22);
      c.fillStyle = 'rgba(255,255,255,0.92)';
      c.font = '700 13px "Segoe UI", system-ui, sans-serif';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      const ads = ['HAMMER & HOUSE', 'CURLING CLUB', 'SWEEP HARD', 'DRAW TO THE BUTTON', 'EST. 2026'];
      ads.forEach((t, i) => c.fillText(t, 190 + i * 235, y + 11.5));
    };
    board(SHEET.y0 - 24); board(SHEET.y1 + 2);
    // Ice.
    const ice = c.createLinearGradient(SHEET.x0, SHEET.y0, SHEET.x1, SHEET.y1);
    ice.addColorStop(0, '#dceefb'); ice.addColorStop(0.45, '#eef7ff');
    ice.addColorStop(0.75, '#d9ecfa'); ice.addColorStop(1, '#e8f4fe');
    c.fillStyle = ice;
    c.beginPath(); c.roundRect(SHEET.x0, SHEET.y0, SHEET.x1 - SHEET.x0, SHEET.y1 - SHEET.y0, 10); c.fill();
    c.save();
    c.beginPath(); c.roundRect(SHEET.x0, SHEET.y0, SHEET.x1 - SHEET.x0, SHEET.y1 - SHEET.y0, 10); c.clip();
    // Lengthwise sheen bands + pebbled texture.
    for (let i = 0; i < 9; i++) {
      c.fillStyle = i % 2 ? 'rgba(255,255,255,0.20)' : 'rgba(150,195,235,0.13)';
      c.fillRect(SHEET.x0, SHEET.y0 + i * 49, SHEET.x1 - SHEET.x0, 49);
    }
    for (let i = 0; i < 5200; i++) {
      c.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.5)' : 'rgba(140,185,225,0.35)';
      c.beginPath();
      c.arc(SHEET.x0 + rnd() * (SHEET.x1 - SHEET.x0), SHEET.y0 + rnd() * (SHEET.y1 - SHEET.y0), 0.7 + rnd() * 1.1, 0, 7);
      c.fill();
    }
    // Free-guard zone tint.
    c.fillStyle = 'rgba(46,125,205,0.07)';
    c.fillRect(HOG_FAR, SHEET.y0, TEE.x - HOG_FAR, SHEET.y1 - SHEET.y0);
    // House rings: 12ft blue, 8ft white, 4ft red, button.
    const ring = (r, fill) => { c.fillStyle = fill; c.beginPath(); c.arc(TEE.x, TEE.y, r, 0, 7); c.fill(); };
    ring(HOUSE_R, '#1c63b7'); ring(76, '#f4f9ff'); ring(40, '#d62828'); ring(13, '#f4f9ff');
    c.strokeStyle = 'rgba(20,60,110,0.35)'; c.lineWidth = 1.5;
    [HOUSE_R, 76, 40, 13].forEach((r) => { c.beginPath(); c.arc(TEE.x, TEE.y, r, 0, 7); c.stroke(); });
    // Painted lines.
    const vline = (x, color, width) => {
      c.strokeStyle = color; c.lineWidth = width;
      c.beginPath(); c.moveTo(x, SHEET.y0); c.lineTo(x, SHEET.y1); c.stroke();
    };
    c.strokeStyle = 'rgba(28,99,183,0.55)'; c.lineWidth = 3;      // centre line
    c.beginPath(); c.moveTo(SHEET.x0, CY); c.lineTo(SHEET.x1, CY); c.stroke();
    vline(HACK.x, 'rgba(28,99,183,0.5)', 3);
    vline(HOG_NEAR, '#d62828', 7); vline(HOG_FAR, '#d62828', 7);  // hog lines
    vline(TEE.x, 'rgba(20,50,90,0.65)', 3);                       // tee line
    vline(BACK_LINE, 'rgba(20,50,90,0.65)', 3);                   // back line
    // Line labels.
    c.fillStyle = 'rgba(18,52,96,0.75)';
    c.font = '700 11px "Segoe UI", system-ui, sans-serif'; c.textAlign = 'center';
    c.fillText('HOG LINE', HOG_FAR, SHEET.y0 + 16);
    c.fillText('TEE LINE', TEE.x, SHEET.y1 - 12);
    c.fillText('BACK LINE', BACK_LINE, SHEET.y0 + 16);
    c.fillText('HACK', HACK.x, SHEET.y1 - 12);
    // Hack footholds.
    c.fillStyle = '#274b73';
    [-16, 16].forEach((dy) => {
      c.beginPath(); c.roundRect(HACK.x - 26, CY + dy - 5, 30, 10, 4); c.fill();
    });
    // Soft vignette over the ice.
    const vg = c.createRadialGradient(TEE.x, CY, 200, 640, CY, 820);
    vg.addColorStop(0, 'rgba(255,255,255,0)'); vg.addColorStop(1, 'rgba(30,80,140,0.16)');
    c.fillStyle = vg; c.fillRect(SHEET.x0, SHEET.y0, SHEET.x1 - SHEET.x0, SHEET.y1 - SHEET.y0);
    c.restore();
    c.strokeStyle = 'rgba(10,40,80,0.55)'; c.lineWidth = 2;
    c.beginPath(); c.roundRect(SHEET.x0, SHEET.y0, SHEET.x1 - SHEET.x0, SHEET.y1 - SHEET.y0, 10); c.stroke();
  })();

  /* -------------------------------- drawing -------------------------------- */
  const FONT = '"Segoe UI", system-ui, -apple-system, sans-serif';
  function text(str, x, y, size, color, align = 'center', weight = 700) {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.fillText(str, x, y);
  }
  function panel(x, y, w, h, r, fill, stroke) {
    ctx.beginPath(); ctx.roundRect(x, y, w, h, r);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke(); }
  }
  function drawStone(s, highlight = false) {
    const t = TEAM[s.team];
    ctx.save();
    ctx.translate(s.x, s.y);
    // Shadow + granite body.
    ctx.fillStyle = 'rgba(15,45,85,0.30)';
    ctx.beginPath(); ctx.ellipse(3, 5, STONE_R + 1, STONE_R - 2, 0, 0, 7); ctx.fill();
    const g = ctx.createRadialGradient(-5, -6, 3, 0, 0, STONE_R + 2);
    g.addColorStop(0, '#c9d4de'); g.addColorStop(0.55, '#8fa2b3'); g.addColorStop(1, '#5d7185');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(0, 0, STONE_R, 0, 7); ctx.fill();
    for (const sp of s.speckles) {
      ctx.fillStyle = sp.dark ? 'rgba(40,58,76,0.5)' : 'rgba(235,244,252,0.55)';
      ctx.beginPath();
      ctx.arc(Math.cos(sp.a) * sp.r, Math.sin(sp.a) * sp.r, sp.s, 0, 7); ctx.fill();
    }
    // Coloured band + handle (rotates with the stone's turn).
    ctx.strokeStyle = t.color; ctx.lineWidth = 4.5;
    ctx.beginPath(); ctx.arc(0, 0, STONE_R - 3.4, 0, 7); ctx.stroke();
    ctx.rotate(s.angle);
    ctx.fillStyle = t.dark;
    ctx.beginPath(); ctx.roundRect(-11, -3.6, 22, 7.2, 3.6); ctx.fill();
    ctx.fillStyle = t.color;
    ctx.beginPath(); ctx.roundRect(-11, -3.6, 22, 4.6, 2.3); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.beginPath(); ctx.arc(0, 0, 2.6, 0, 7); ctx.fill();
    ctx.restore();
    if (highlight) {
      const pulse = 3 + Math.sin(G.time * 5) * 1.6;
      ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R + pulse, 0, 7); ctx.stroke();
      ctx.strokeStyle = TEAM[s.team].color; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R + pulse + 3.4, 0, 7); ctx.stroke();
    }
  }
  function drawTrail() {
    if (G.trail.length < 2) return;
    for (let i = 1; i < G.trail.length; i++) {
      const p = G.trail[i], q = G.trail[i - 1];
      const a = i / G.trail.length;
      // Frosted sweep streak: wider and brighter where the brooms were working.
      ctx.strokeStyle = `rgba(255,255,255,${0.10 + a * 0.30 + p.sweep * 0.30})`;
      ctx.lineWidth = 7 + p.sweep * 17;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      ctx.strokeStyle = `rgba(120,180,235,${a * 0.35})`;
      ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    }
  }
  function drawBrooms() {
    const a = G.active;
    if (!a || G.phase !== 'sliding' || G.sweepIntensity < 0.12) return;
    const sp = stoneSpeed(a); if (sp < 8) return;
    const ux = a.vx / sp, uy = a.vy / sp, px = -uy, py = ux;
    const wob = Math.sin(G.time * 26) * 13 * G.sweepIntensity;
    for (const side of [-1, 1]) {
      const bx = a.x + ux * 34 + px * (side * 15 + wob * side);
      const by = a.y + uy * 34 + py * (side * 15 + wob * side);
      // Handle sweeping back over the stone, brush head on the ice ahead of it.
      ctx.strokeStyle = 'rgba(90,60,30,0.9)'; ctx.lineWidth = 3.4; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(bx - ux * 46 + px * side * 10, by - uy * 46 + py * side * 10);
      ctx.lineTo(bx, by); ctx.stroke();
      ctx.save(); ctx.translate(bx, by); ctx.rotate(Math.atan2(uy, ux));
      ctx.fillStyle = side < 0 ? '#e33b3b' : '#f2b705';
      ctx.beginPath(); ctx.roundRect(-4, -13, 8, 26, 3); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (let i = -11; i <= 11; i += 4) ctx.fillRect(3, i, 4, 1.8);
      ctx.restore();
      if (Math.random() < 0.5) {
        G.particles.push({ x: bx, y: by, vx: -ux * 60 + (Math.random() - 0.5) * 60,
          vy: -uy * 60 + (Math.random() - 0.5) * 60, life: 0.35, t: 0, color: '#ffffff', r: 1.6 });
      }
    }
  }

  function drawHammerIcon(x, y, scale, color) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(-0.6); ctx.scale(scale, scale);
    ctx.fillStyle = '#b07a3f';
    ctx.beginPath(); ctx.roundRect(-2.4, -2, 4.8, 20, 2); ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.roundRect(-11, -11, 22, 10, 3); ctx.fill();
    ctx.restore();
  }
  function stonesLeftDots(team, x, y, alignRight) {
    const left = G.perEnd - G.thrown[team];
    for (let i = 0; i < G.perEnd; i++) {
      const cx = alignRight ? x - i * 19 : x + i * 19;
      ctx.beginPath(); ctx.arc(cx, y, 7, 0, 7);
      if (i < left) {
        ctx.fillStyle = TEAM[team].color; ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.9)';
        ctx.beginPath(); ctx.arc(cx, y, 2, 0, 7); ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 1.4; ctx.stroke();
      }
    }
  }
  function drawHUD() {
    panel(18, 14, W - 36, 78, 16, 'rgba(7,20,38,0.88)', 'rgba(140,190,240,0.35)');
    // Team score bugs.
    const bug = (team, x, alignRight) => {
      const t = TEAM[team];
      const turn = G.screen === 'play' && G.thrower === team;
      panel(x, 26, 252, 54, 12, turn ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)',
        turn ? t.light : 'rgba(255,255,255,0.16)');
      ctx.fillStyle = t.color;
      ctx.beginPath(); ctx.arc(x + 28, 53, 15, 0, 7); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.beginPath(); ctx.arc(x + 28, 53, 4, 0, 7); ctx.fill();
      text(t.name, x + 52, 44, 17, '#ffffff', 'left', 800);
      text(team === 'you' ? 'red stones' : `${DIFFICULTY[G.difficulty].label} skip`, x + 52, 65, 11.5, 'rgba(210,230,250,0.75)', 'left', 600);
      text(String(G.totals[team]), x + 238, 54, 40, '#ffffff', 'right', 900);
      if (G.hammer === team) {
        drawHammerIcon(x + 122, 42, 0.85, t.light);
        text('HAMMER', x + 138, 44, 11, t.light, 'left', 800);
      }
      stonesLeftDots(team, alignRight ? x + 238 : x + 14, 104, alignRight);
    };
    bug('you', 34, false);
    bug('cpu', W - 286, true);
    // Centre: end + message.
    const endLabel = G.end > G.format.ends ? 'EXTRA END' : `END ${G.end} / ${G.endsTotal}`;
    text(endLabel, W / 2, 40, 25, '#ffffff', 'center', 900);
    text(G.screen === 'play' ? G.message : 'HAMMER & HOUSE', W / 2, 68, 14.5, '#bcd9f5', 'center', 600);
    // Per-end mini score strip.
    const cellW = 30, totalW = cellW * Math.max(G.endsTotal, G.ends.length);
    const sx = W / 2 - totalW / 2;
    for (let i = 0; i < Math.max(G.endsTotal, G.ends.length); i++) {
      const x = sx + i * cellW;
      const done = G.ends[i];
      panel(x + 1.5, 84, cellW - 3, 20, 5,
        i + 1 === G.end && G.screen === 'play' ? 'rgba(255,217,77,0.30)' : 'rgba(255,255,255,0.07)',
        'rgba(255,255,255,0.14)');
      text(done ? `${done.you}–${done.cpu}` : String(i + 1), x + cellW / 2, 94.5, 11.5,
        done ? '#ffffff' : 'rgba(200,225,250,0.65)', 'center', 700);
    }
  }
  function drawBottomBar() {
    panel(18, 628, W - 36, 78, 16, 'rgba(7,20,38,0.88)', 'rgba(140,190,240,0.35)');
    const aiming = G.screen === 'play' && (G.phase === 'aiming' || G.phase === 'charging') && G.thrower === 'you';
    // Weight meter with draw-weight and takeout markers.
    text('WEIGHT', 44, 650, 12, '#bcd9f5', 'left', 800);
    const mx = 44, mw = 430, my = 664, mh = 18;
    panel(mx, my, mw, mh, 9, 'rgba(255,255,255,0.10)', 'rgba(255,255,255,0.22)');
    const grad = ctx.createLinearGradient(mx, 0, mx + mw, 0);
    grad.addColorStop(0, '#3fa7ff'); grad.addColorStop(0.52, '#37d67a');
    grad.addColorStop(0.78, '#ffd94d'); grad.addColorStop(1, '#ff5347');
    ctx.save();
    ctx.beginPath(); ctx.roundRect(mx, my, mw * clamp(G.power, 0, 100) / 100, mh, 9); ctx.clip();
    ctx.fillStyle = grad; ctx.fillRect(mx, my, mw, mh);
    ctx.restore();
    const marker = (p, label) => {
      const x = mx + mw * p / 100;
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, my - 4); ctx.lineTo(x, my + mh + 4); ctx.stroke();
      text(label, x, my + mh + 13, 10, 'rgba(220,238,255,0.85)', 'center', 700);
    };
    marker(drawPowerTo(TEE.x, TEE.y), 'DRAW');
    marker(drawPowerTo(TEE.x, TEE.y) + 17, 'HIT');
    text(`${Math.round(G.power)}`, mx + mw + 16, my + mh / 2, 21, '#ffffff', 'left', 900);
    // Turn (spin) dial.
    const dx = 648, dy = 667;
    text('TURN', dx - 52, 650, 12, '#bcd9f5', 'left', 800);
    for (let s = -2; s <= 2; s++) {
      const x = dx + s * 34;
      const active = G.spin === s;
      ctx.beginPath(); ctx.arc(x, dy + 6, 13.5, 0, 7);
      ctx.fillStyle = active ? '#e33b3b' : 'rgba(255,255,255,0.10)'; ctx.fill();
      ctx.strokeStyle = active ? '#ffffff' : 'rgba(255,255,255,0.30)'; ctx.lineWidth = 1.6; ctx.stroke();
      text(s === 0 ? '0' : s < 0 ? '↺'.repeat(-s) : '↻'.repeat(s), x, dy + 6.5, s === 0 ? 13 : 12, '#ffffff', 'center', 800);
    }
    text(G.spin === 0 ? 'straight' : G.spin < 0 ? 'in-turn · curls left' : 'out-turn · curls right',
      dx, 700, 10.5, 'rgba(220,238,255,0.8)', 'center', 600);
    // Context hint.
    let hint = '';
    if (G.screen === 'title') hint = 'Pick a format, then press ENTER or click START MATCH';
    else if (G.screen === 'endSummary') hint = 'Press ENTER for the next end';
    else if (G.screen === 'matchOver') hint = 'Press ENTER to play again';
    else if (aiming) hint = G.phase === 'charging'
      ? 'Release to deliver…'
      : 'Mouse aims · hold CLICK / SPACE to charge weight · Q/E turn · wheel = weight';
    else if (G.phase === 'sliding') hint = G.active && G.active.team === 'you'
      ? 'SWEEP: hold mouse or SPACE and shake — straighter & farther'
      : 'You may sweep the CPU stone once it passes the tee line';
    else if (G.phase === 'aiThinking') hint = 'CPU is choosing a shot — watch the house';
    text(hint, 770, 652, 14, '#e8f3ff', 'left', 650);
    text('H help · P pause · TAB scoreboard · R restart · M sound ' + (G.muted ? 'off' : 'on'),
      770, 680, 12, 'rgba(190,218,245,0.75)', 'left', 600);
    // Sweep meter while a stone slides.
    if (G.screen === 'play' && G.phase === 'sliding') {
      text('SWEEP', 770, 700, 10.5, '#bcd9f5', 'left', 800);
      panel(826, 693, 180, 13, 6, 'rgba(255,255,255,0.10)', 'rgba(255,255,255,0.22)');
      ctx.save();
      ctx.beginPath(); ctx.roundRect(826, 693, 180 * G.sweepIntensity, 13, 6); ctx.clip();
      ctx.fillStyle = '#7fd4ff'; ctx.fillRect(826, 693, 180, 13);
      ctx.restore();
    }
  }
  function drawAim() {
    if (G.screen !== 'play' || G.thrower !== 'you' ||
        (G.phase !== 'aiming' && G.phase !== 'charging') || G.paused || G.help) return;
    const { pts, rest, out } = predictPath(G.aimAngle, G.power, G.spin);
    // Aim line from the hack.
    ctx.strokeStyle = 'rgba(227,59,59,0.55)'; ctx.lineWidth = 2; ctx.setLineDash([7, 7]);
    ctx.beginPath(); ctx.moveTo(HACK.x, HACK.y);
    ctx.lineTo(HACK.x + Math.cos(G.aimAngle) * 300, HACK.y + Math.sin(G.aimAngle) * 300);
    ctx.stroke(); ctx.setLineDash([]);
    // Predicted curling path.
    pts.forEach((p, i) => {
      if (i === 0) return;
      const a = 0.25 + 0.65 * (i / pts.length);
      ctx.fillStyle = `rgba(227,59,59,${a})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, 3.4, 0, 7); ctx.fill();
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, 1.5, 0, 7); ctx.fill();
    });
    // Resting-place ghost.
    if (!out) {
      const inHouse = Math.hypot(rest.x - TEE.x, rest.y - TEE.y) - STONE_R <= HOUSE_R;
      ctx.strokeStyle = inHouse ? '#37d67a' : 'rgba(227,59,59,0.9)';
      ctx.lineWidth = 2.6; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.arc(rest.x, rest.y, STONE_R + 3, 0, 7); ctx.stroke(); ctx.setLineDash([]);
      text(inHouse ? 'in the house' : rest.x + STONE_R < HOG_FAR ? 'short of hog line!' : 'guard / through',
        rest.x, rest.y - STONE_R - 14, 12, inHouse ? '#137a3a' : '#a11f1f', 'center', 800);
    }
    // Stone waiting in the hack + broom target.
    drawStone({ team: 'you', x: HACK.x, y: HACK.y, angle: G.spin * 0.7, speckles: [] });
    const tx = clamp(G.mouse.x, SHEET.x0 + 10, SHEET.x1 - 10);
    const ty = clamp(G.mouse.y, SHEET.y0 + 10, SHEET.y1 - 10);
    ctx.strokeStyle = 'rgba(20,60,110,0.8)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(tx, ty, 10, 0, 7); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tx - 15, ty); ctx.lineTo(tx - 5, ty); ctx.moveTo(tx + 5, ty); ctx.lineTo(tx + 15, ty);
    ctx.moveTo(tx, ty - 15); ctx.lineTo(tx, ty - 5); ctx.moveTo(tx, ty + 5); ctx.lineTo(tx, ty + 15);
    ctx.stroke();
  }
  function drawBanner() {
    if (!G.banner) return;
    const b = G.banner;
    const a = shotMode ? 1 : clamp(Math.min(b.t / 0.25, (b.life - b.t) / 0.45), 0, 1);
    const scale = shotMode ? 1 : 1 + Math.max(0, 0.25 - b.t) * 0.9;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.translate(W / 2, 252); ctx.scale(scale, scale);
    panel(-300, -52, 600, b.sub ? 104 : 78, 20, 'rgba(6,18,36,0.82)', 'rgba(160,205,250,0.45)');
    text(b.title, 0, b.sub ? -18 : 0, 44, b.color, 'center', 900);
    if (b.sub) text(b.sub, 0, 26, 17, '#dceeff', 'center', 600);
    ctx.restore();
  }
  function makeButton(x, y, w, h, label, action, opts = {}) {
    G.buttons.push({ x, y, w, h, action });
    const hover = G.mouse.x >= x && G.mouse.x <= x + w && G.mouse.y >= y && G.mouse.y <= y + h;
    panel(x, y, w, h, 12,
      opts.active ? '#1c63b7' : hover ? 'rgba(70,140,215,0.85)' : 'rgba(16,44,80,0.92)',
      opts.active ? '#ffd94d' : 'rgba(160,205,250,0.55)');
    text(label, x + w / 2, y + h / 2 + 1, opts.size || 16, '#ffffff', 'center', 800);
  }
  function drawScoreboard(cx, cy, title) {
    const n = Math.max(G.endsTotal, G.ends.length);
    const cellW = Math.min(46, 560 / n), w = 120 + cellW * n + 64, h = 168;
    const x = cx - w / 2, y = cy - h / 2;
    panel(x, y, w, h, 18, 'rgba(6,18,36,0.94)', 'rgba(160,205,250,0.5)');
    text(title, cx, y + 30, 24, '#ffffff', 'center', 900);
    const rowY = { head: y + 66, you: y + 100, cpu: y + 134 };
    text('END', x + 58, rowY.head, 13, '#bcd9f5', 'center', 800);
    for (let i = 0; i < n; i++) {
      const cxCell = x + 120 + i * cellW + cellW / 2;
      const current = i + 1 === G.end && G.screen === 'play';
      if (current) panel(cxCell - cellW / 2 + 2, y + 52, cellW - 4, 104, 8, 'rgba(255,217,77,0.16)', null);
      text(String(i + 1), cxCell, rowY.head, 14, current ? '#ffd94d' : '#bcd9f5', 'center', 800);
      const done = G.ends[i];
      text(done ? String(done.you) : '·', cxCell, rowY.you, 19, '#ffffff', 'center', 800);
      text(done ? String(done.cpu) : '·', cxCell, rowY.cpu, 19, '#ffffff', 'center', 800);
    }
    const tx = x + 120 + n * cellW + 32;
    text('TOTAL', tx, rowY.head, 13, '#ffd94d', 'center', 800);
    text(String(G.totals.you), tx, rowY.you, 24, TEAM.you.light, 'center', 900);
    text(String(G.totals.cpu), tx, rowY.cpu, 24, TEAM.cpu.light, 'center', 900);
    for (const team of ['you', 'cpu']) {
      ctx.fillStyle = TEAM[team].color;
      ctx.beginPath(); ctx.arc(x + 34, rowY[team], 11, 0, 7); ctx.fill();
      text(TEAM[team].name, x + 52, rowY[team], 16, '#ffffff', 'left', 800);
      if (G.hammer === team) drawHammerIcon(x + 98, rowY[team] - 4, 0.8, TEAM[team].light);
    }
    return { x, y, w, h };
  }

  function drawTitle() {
    ctx.fillStyle = 'rgba(5,14,28,0.55)'; ctx.fillRect(0, 120, W, 500);
    text('HAMMER & HOUSE', W / 2, 196, 68, '#ffffff', 'center', 900);
    text('A full curling match against the computer skip — draw, guard, take out, sweep it home.',
      W / 2, 240, 17.5, '#cfe6fb', 'center', 600);
    const pw = 640, px = W / 2 - pw / 2, py = 272;
    panel(px, py, pw, 268, 20, 'rgba(6,18,36,0.92)', 'rgba(160,205,250,0.5)');
    text('MATCH FORMAT  (keys 1–3)', px + 36, py + 36, 13, '#bcd9f5', 'left', 800);
    FORMATS.forEach((f, i) => {
      makeButton(px + 36, py + 54 + i * 46, 360, 38, f.label,
        () => { G.format = f; }, { active: G.format === f, size: 15 });
    });
    text('CPU SKIP  (key D)', px + 428, py + 36, 13, '#bcd9f5', 'left', 800);
    ['club', 'pro', 'elite'].forEach((d, i) => {
      makeButton(px + 428, py + 54 + i * 46, 176, 38, DIFFICULTY[d].label,
        () => { G.difficulty = d; }, { active: G.difficulty === d, size: 15 });
    });
    makeButton(px + 150, py + 200, 340, 50, '▶  START MATCH', () => startMatch(), { size: 20 });
    text('Mouse aims · hold CLICK / SPACE charges weight, release to deliver · Q/E turn',
      W / 2, 574, 15.5, '#e8f3ff', 'center', 650);
    text('While your stone slides, hold mouse / SPACE and shake to sweep — straighter and farther.  H for full help.',
      W / 2, 600, 14, 'rgba(200,226,250,0.85)', 'center', 600);
  }
  function drawHelp() {
    ctx.fillStyle = 'rgba(4,12,24,0.72)'; ctx.fillRect(0, 0, W, H);
    const w = 860, h = 560, x = W / 2 - w / 2, y = H / 2 - h / 2;
    panel(x, y, w, h, 20, 'rgba(7,20,38,0.97)', 'rgba(160,205,250,0.55)');
    text('HOW TO PLAY', W / 2, y + 44, 32, '#ffffff', 'center', 900);
    const lines = [
      ['Goal', 'After each end, only the team with the stone closest to the button scores —'],
      ['', 'one point for every stone closer than the opponent\u2019s best. Most points wins.'],
      ['Aim', 'Move the mouse (or ←/→, A/D). The dotted line predicts the curling path.'],
      ['Weight', 'Hold CLICK or SPACE to charge, release to deliver. ↑/↓ or wheel fine-tunes.'],
      ['Turn', 'Q / E sets in-turn or out-turn. A turning stone curls sideways as it slows.'],
      ['Sweep', 'Hold mouse or SPACE and shake while a stone slides: less friction, less curl.'],
      ['', 'You may sweep your own stone any time, a CPU stone only past the tee line.'],
      ['Hammer', 'Last stone of the end. Score and you give it up; blank the end to keep it.'],
      ['Rules', 'Short of the far hog line untouched = hogged and removed. Stones crossing'],
      ['', 'the sideline, hitting the boards, or wholly past the back line are out.'],
      ['Keys', 'P pause · H help · TAB scoreboard · R restart match · M mute · ENTER confirm'],
    ];
    lines.forEach(([k, v], i) => {
      const ly = y + 96 + i * 34;
      if (k) text(k, x + 56, ly, 16, '#ffd94d', 'left', 800);
      text(v, x + 170, ly, 16, '#e8f3ff', 'left', 550);
    });
    makeButton(W / 2 - 110, y + h - 72, 220, 46, 'CLOSE  (H)', () => { G.help = false; }, { size: 16 });
  }
  function drawEndSummary() {
    ctx.fillStyle = 'rgba(4,12,24,0.45)'; ctx.fillRect(0, 120, W, 500);
    const s = G.lastEndScore || { team: null, points: 0 };
    const title = s.team
      ? `END ${G.end} — ${TEAM[s.team].name} SCORE${s.team === 'you' ? '' : 'S'} ${s.points}`
      : `END ${G.end} — BLANK END`;
    text(title, W / 2, 212, 42, s.team ? TEAM[s.team].light : '#ffffff', 'center', 900);
    text(s.team
      ? `${TEAM[G.hammer].name} takes the hammer into end ${G.end + 1}`
      : `${TEAM[G.hammer].name} keeps the hammer`,
      W / 2, 252, 17, '#dceeff', 'center', 600);
    if (G.extraEnd) text('Scores level — an extra end decides the match!', W / 2, 280, 16, '#ffd94d', 'center', 800);
    drawScoreboard(W / 2, 392, 'SCOREBOARD');
    makeButton(W / 2 - 150, 512, 300, 52,
      G.extraEnd ? '▶  EXTRA END' : `▶  END ${G.end + 1}`, () => nextEnd(), { size: 19 });
  }
  function drawMatchOver() {
    ctx.fillStyle = 'rgba(4,12,24,0.5)'; ctx.fillRect(0, 120, W, 500);
    const win = G.winner === 'you';
    text(win ? '🏆 YOU WIN THE MATCH' : 'CPU WINS THE MATCH', W / 2, 216, 48,
      win ? '#ffd94d' : TEAM.cpu.light, 'center', 900);
    text(`Final score  YOU ${G.totals.you} — ${G.totals.cpu} CPU`, W / 2, 262, 21, '#e8f3ff', 'center', 700);
    drawScoreboard(W / 2, 388, 'FINAL SCOREBOARD');
    makeButton(W / 2 - 170, 508, 330, 52, '▶  PLAY AGAIN', () => startMatch(), { size: 19 });
    makeButton(W / 2 + 190, 508, 200, 52, 'TITLE', () => { G.screen = 'title'; setupTitleDemo(); }, { size: 17 });
  }
  function drawPause() {
    ctx.fillStyle = 'rgba(4,12,24,0.62)'; ctx.fillRect(0, 0, W, H);
    text('PAUSED', W / 2, 300, 52, '#ffffff', 'center', 900);
    makeButton(W / 2 - 140, 348, 280, 50, '▶  RESUME  (P)', () => { G.paused = false; }, { size: 18 });
    makeButton(W / 2 - 140, 412, 280, 50, 'RESTART MATCH  (R)', () => { G.paused = false; startMatch(); }, { size: 17 });
    makeButton(W / 2 - 140, 476, 280, 50, 'HOW TO PLAY  (H)', () => { G.help = true; }, { size: 17 });
  }
  function drawCornerButtons() {
    if (G.screen !== 'play') return;
    const y = 116;
    makeButton(W - 316, y, 92, 34, G.paused ? '▶ Resume' : '❚❚ Pause',
      () => { G.paused = !G.paused; }, { size: 13.5 });
    makeButton(W - 214, y, 92, 34, '? Help', () => { G.help = true; }, { size: 13.5 });
    makeButton(W - 112, y, 92, 34, G.muted ? '🔇 Sound' : '🔊 Sound',
      () => { G.muted = !G.muted; sound.setMuted(G.muted); }, { size: 13.5 });
  }

  function render() {
    G.buttons = [];
    ctx.save();
    if (G.shake > 0.2) {
      ctx.translate((Math.random() - 0.5) * G.shake, (Math.random() - 0.5) * G.shake);
    }
    ctx.drawImage(iceCanvas, 0, 0);
    drawTrail();
    const shot = shotStone(G.stones);
    const shotInHouse = shot && distToTee(shot) - STONE_R <= HOUSE_R;
    for (const s of G.stones) {
      if (s.removed) continue;
      drawStone(s, shotInHouse && s.id === shot.id && G.phase !== 'sliding');
    }
    drawAim();
    drawBrooms();
    for (const p of G.particles) {
      ctx.globalAlpha = clamp(1 - p.t / p.life, 0, 1);
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    drawHUD();
    drawBottomBar();
    drawCornerButtons();
    if (G.screen === 'title') drawTitle();
    else if (G.screen === 'endSummary') drawEndSummary();
    else if (G.screen === 'matchOver') drawMatchOver();
    if (G.showBoard && G.screen === 'play') drawScoreboard(W / 2, 360, 'SCOREBOARD');
    drawBanner();
    if (G.paused && !G.help) drawPause();
    if (G.help) drawHelp();
  }

  /* ------------------------- deterministic shot states ------------------------ */
  function demoStones() {
    const put = (team, x, y, angle) => {
      const s = makeStone(team, x, y); s.angle = angle; return s;
    };
    return [
      put('you', 1031, 366, 0.6),     // shot stone, just off the button
      put('cpu', 1080, 404, 2.2),
      put('you', 1001, 432, 1.4),
      put('cpu', 1098, 342, 4.0),
      put('cpu', 884, 352, 0.2),      // centre guard
      put('you', 892, 428, 3.1),
    ];
  }
  function demoTrail(toX, toY) {
    const pts = [];
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      const x = HACK.x + (toX - HACK.x) * t;
      const y = HACK.y + (toY - HACK.y) * t + Math.sin(t * Math.PI) * -26 * t;
      pts.push({ x, y, sweep: t > 0.55 ? 0.85 : 0.25 });
    }
    return pts;
  }
  function setupTitleDemo() {
    G.stones = demoStones();
    G.trail = demoTrail(1031, 366);
    G.end = 1; G.endsTotal = G.format.ends; G.perEnd = G.format.stones;
    G.ends = []; G.totals = { you: 0, cpu: 0 }; G.hammer = 'cpu';
    G.thrown = { you: 0, cpu: 0 }; G.message = 'HAMMER & HOUSE';
  }
  function setupShot(name) {
    G.format = FORMATS[1]; G.endsTotal = 8; G.perEnd = 8; G.difficulty = 'pro';
    G.ends = [{ you: 2, cpu: 0 }, { you: 0, cpu: 1 }, { you: 2, cpu: 0 }, { you: 0, cpu: 2 }];
    G.totals = { you: 4, cpu: 3 }; G.end = 5; G.hammer = 'you';
    G.stones = demoStones();
    if (name === 'action') {
      G.screen = 'play'; G.phase = 'sliding'; G.thrower = 'you';
      G.thrown = { you: 6, cpu: 6 };
      const a = makeStone('you', 812, 396);
      a.vx = 205; a.vy = -14; a.spin = 1; a.angle = 2.4; a.moving = true;
      G.stones.push(a); G.active = a;
      G.trail = demoTrail(812, 396);
      G.sweepIntensity = 0.9; G.power = 57; G.spin = 1;
      G.message = 'Sweep! Hold mouse / SPACE and shake';
      banner('SWEEP! SWEEP!', 'Dragging it past the guard to the button', TEAM.you.light);
    } else if (name === 'aim') {
      G.screen = 'play'; G.phase = 'charging'; G.thrower = 'you';
      G.thrown = { you: 5, cpu: 6 };
      G.aimAngle = -0.028; G.power = 54; G.spin = 1;
      G.mouse.x = 1010; G.mouse.y = 352;
      G.trail = demoTrail(1001, 432);
      G.message = 'Hammer in hand — draw around the guard';
    } else if (name === 'score') {
      G.screen = 'endSummary'; G.phase = 'aiming'; G.thrower = 'cpu';
      G.thrown = { you: 8, cpu: 8 };
      G.ends.push({ you: 2, cpu: 0 }); G.totals = { you: 6, cpu: 3 };
      G.hammer = 'cpu'; G.lastEndScore = { team: 'you', points: 2 };
      G.trail = demoTrail(1031, 366);
      G.message = 'End 5 complete';
    } else { // title: the real opening state, demo stones on the sheet
      G.screen = 'title';
      G.ends = []; G.totals = { you: 0, cpu: 0 }; G.end = 1; G.hammer = 'cpu';
      G.thrown = { you: 0, cpu: 0 };
      G.trail = demoTrail(1031, 366);
      G.message = 'HAMMER & HOUSE';
    }
  }

  /* --------------------------------- boot ---------------------------------- */
  function fitCanvas() {
    const scale = Math.min(window.innerWidth / W, window.innerHeight / H);
    canvas.style.width = `${Math.floor(W * scale)}px`;
    canvas.style.height = `${Math.floor(H * scale)}px`;
  }
  window.addEventListener('resize', fitCanvas);
  canvas.width = W; canvas.height = H;
  fitCanvas();
  if (shotMode) setupShot(shotMode); else setupTitleDemo();
  say('Hammer and House curling. Press Enter to start a match, H for help.');

  let lastTs = performance.now();
  function frame(ts) {
    const dt = clamp((ts - lastTs) / 1000, 0, 0.05);
    lastTs = ts;
    update(dt);
    render();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
