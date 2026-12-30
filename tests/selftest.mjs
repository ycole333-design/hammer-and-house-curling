// Headless checks for Hammer & House's simulation core (no browser needed):
//   node tests/selftest.mjs
// Exits non-zero on the first failed assertion.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const core = require('../game/src/game.js');
const {
  TEE, CY, HACK, HOUSE_R, STONE_R, HOG_FAR,
  makeStone, simulateShot, predictPath, scoreEnd, cleanupAfterShot,
  drawPowerTo, chooseAiShot, stepPhysics, allStopped, distToTee,
} = core;

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; console.log('ok -', msg); };
const put = (team, x, y) => makeStone(team, x, y);

// 1. Draw weight reaches the button; a light stone is hogged and removed.
{
  const p = drawPowerTo(TEE.x, TEE.y);
  ok(p > 45 && p < 60, `draw weight to the button is a sane power (${p.toFixed(1)})`);
  const { delivered } = simulateShot([], 'you', 0, p, 0);
  ok(distToTee(delivered) < 12, `straight draw stops on the button (${distToTee(delivered).toFixed(1)}px away)`);
  const light = simulateShot([], 'you', 0, 30, 0);
  ok(light.delivered.removed && light.delivered.x + STONE_R < HOG_FAR,
    'a stone short of the far hog line is hogged and removed');
  const heavy = simulateShot([], 'you', 0, 100, 0);
  ok(heavy.delivered.removed, 'full weight through the house leaves play');
}

// 2. Turn curls the stone, late and in the right direction; sweeping straightens it.
{
  const straight = predictPath(0, drawPowerTo(TEE.x, TEE.y), 0).rest;
  const outTurn = predictPath(0, drawPowerTo(TEE.x, TEE.y), 1).rest;
  const inTurn = predictPath(0, drawPowerTo(TEE.x, TEE.y), -1).rest;
  ok(Math.abs(straight.y - CY) < 1, 'no turn, no curl');
  ok(outTurn.y - CY > 12, `out-turn curls right (${(outTurn.y - CY).toFixed(0)}px)`);
  ok(CY - inTurn.y > 12, `in-turn curls left (${(CY - inTurn.y).toFixed(0)}px)`);
  const swept = simulateShot([], 'you', 0, drawPowerTo(TEE.x, TEE.y), 1, 1).delivered;
  ok(swept.x > outTurn.x + 60, `sweeping carries the stone farther (${(swept.x - outTurn.x).toFixed(0)}px)`);
  ok(Math.abs(swept.y - CY) < Math.abs(outTurn.y - CY),
    'sweeping also straightens the curl');
}

// 3. Collisions transfer momentum: a hit stone moves, the shooter slows.
{
  const target = put('cpu', TEE.x, TEE.y);
  const { stones, delivered } = simulateShot([target], 'you', 0, drawPowerTo(TEE.x, TEE.y) + 17, 0);
  const moved = stones.find((s) => s.team === 'cpu');
  ok(moved.removed || distToTee(moved) > HOUSE_R, 'takeout weight removes the shot stone from the house');
  ok(!delivered.removed && distToTee(delivered) < HOUSE_R + STONE_R,
    'the shooter stays in/near the house after the hit');
}

// 4. Scoring: only shot stone's team scores; blanks score nothing.
{
  ok(scoreEnd([]).points === 0 && scoreEnd([]).team === null, 'empty house is a blank end');
  const stones = [put('you', TEE.x - 10, CY), put('you', TEE.x + 40, CY), put('cpu', TEE.x + 70, CY)];
  const s = scoreEnd(stones);
  ok(s.team === 'you' && s.points === 2, 'two reds closer than the best yellow scores 2');
  const edge = [put('cpu', TEE.x - HOUSE_R - STONE_R + 1, CY)]; // just biting the ring
  ok(scoreEnd(edge).points === 1, 'a stone biting the 12-foot ring counts');
  const outside = [put('cpu', TEE.x - HOUSE_R - STONE_R - 2, CY)];
  ok(scoreEnd(outside).points === 0, 'a stone wholly outside the house does not count');
  const guardOnly = [put('you', 880, CY)];
  ok(scoreEnd(guardOnly).team === null, 'a lone guard scores nothing (blank end)');
}

// 5. Cleanup: wholly past the back line is out; biting it stays.
{
  const a = put('you', 1158 + STONE_R + 2, CY);
  const b = put('cpu', 1158 + STONE_R - 4, CY);
  cleanupAfterShot([a, b], null);
  ok(a.removed && !b.removed, 'back-line rule removes only wholly-past stones');
}

// 6. A full simulated end: alternate deliveries with the AI choosing every shot.
{
  let stones = [];
  for (let i = 0; i < 16; i++) {
    const team = i % 2 === 0 ? 'cpu' : 'you';
    const shot = chooseAiShot(stones, team, 15 - i, 'pro');
    ok(Number.isFinite(shot.angle) && shot.power >= 8 && shot.power <= 100,
      `AI shot ${i + 1}/16 is well-formed (power ${shot.power.toFixed(0)})`);
    stones = simulateShot(stones, team, shot.angle, shot.power, shot.spin).stones;
  }
  const live = stones.filter((s) => !s.removed);
  const s = scoreEnd(stones);
  ok(live.length >= 4, `a full AI-vs-AI end leaves ${live.length} stones in play`);
  console.log(`   AI-vs-AI end result: ${s.team ? `${s.team} scores ${s.points}` : 'blank'}, ` +
    `${live.length} stones live, shot stone ${s.shot ? distToTee(s.shot).toFixed(0) + 'px from button' : 'none'}`);
}

// 7. Physics settles: no stone keeps moving forever, none ends inside another.
{
  const stones = [put('you', TEE.x, CY), put('cpu', TEE.x - 60, CY + 20), put('cpu', 880, CY)];
  const sim = simulateShot(stones, 'you', 0.01, 78, 1).stones;
  ok(allStopped(sim), 'all stones come to rest');
  const live = sim.filter((s) => !s.removed);
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const d = Math.hypot(live[i].x - live[j].x, live[i].y - live[j].y);
      assert.ok(d >= STONE_R * 2 - 1.5, `stones ${i}/${j} overlap by ${(STONE_R * 2 - d).toFixed(1)}px`);
    }
  }
  checks++; console.log('ok - no resting stones overlap');
  // Step function is stable at frame dt with a fast stone.
  const fast = put('you', HACK.x, CY); fast.vx = 550; fast.moving = true;
  for (let t = 0; t < 600 && !allStopped([fast]); t++) stepPhysics([fast], 1 / 60, { activeId: fast.id });
  ok(allStopped([fast]), 'a full-weight stone settles under 60fps stepping');
}

console.log(`\nAll ${checks} checks passed.`);
