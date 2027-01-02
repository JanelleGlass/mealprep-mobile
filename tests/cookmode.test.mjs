import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCook, bestOrder, tasksOf, timeline, cookable, newSession, tick, tickLine, undoTick, endWait, addWait, ackWait,
         doFirst, viewOf, timers, finished, settle, mergeSession, isLive, START } from '../js/cookmode.js';

const rec = (k, name, steps) => ({ k, name, m: 1, ...cookable(steps) });
const CURRY = rec('c', 'Seitan Golden Curry', [
  { id: 'dough', text: 'Mix the dough', active: 5, wait: 10, waitLabel: 'dough rests', after: [] },
  { id: 'broth', text: 'Heat the broth', active: 2, wait: 10, waitLabel: 'broth heats', after: [] },
  { id: 'rice', text: 'Start the rice', active: 3, wait: 40, waitLabel: 'rice cooks', after: [] },
  { id: 'seitan', text: 'Simmer the seitan', active: 5, wait: 45, waitMax: 60, waitLabel: 'seitan simmers', after: ['dough', 'broth'] },
  { id: 'chop', text: 'Chop', active: 15, after: [] },
  { id: 'onions', text: 'Soften the onions', active: 10, after: ['chop'] },
  { id: 'veg', text: 'Simmer the vegetables', active: 3, wait: 15, waitLabel: 'vegetables simmer', after: ['onions', 'seitan'] },
  { id: 'finish', text: 'Add the roux', active: 10, after: ['veg'] },
]);
const SLAW = rec('s', 'Red Cabbage & Carrot Slaw', [
  { id: 'slice', text: 'Slice', active: 12, after: [] },
  { id: 'dress', text: 'Dress', active: 3 },
]);

/* the rules every plan has to keep */
function checkPlan(recipes, plan){
  const steps = plan.rows.filter(r => !r.gap), at = new Map(steps.map(r => [r.uid, r]));
  const tasks = tasksOf(recipes);
  assert.equal(steps.length, tasks.length);
  steps.slice(1).forEach((r, i) => assert.ok(r.start >= steps[i].stop - 1e-6, 'hands-on overlaps'));
  for (const t of tasks){
    const r = at.get(t.uid);
    assert.ok(Math.abs(r.stop - r.start - t.active) < 1e-6, 'a step was split or cut');
    for (const d of t.deps) assert.ok(r.start >= at.get(d).end - 1e-6, `${t.uid} before ${d} was over`);
    assert.ok(r.end <= plan.finish + 1e-6);
  }
  /* no hole in the list that isn't shown as free time */
  plan.rows.slice(1).forEach((r, i) => assert.ok(Math.abs(r.start - plan.rows[i].stop) < 1e-6));
}

test('the curry and the slaw: 95 minutes, 68 hands-on', () => {
  const plan = planCook([CURRY, SLAW]);
  checkPlan([CURRY, SLAW], plan);
  assert.equal(plan.handsOn, 68);
  assert.equal(plan.finish, 95);
  const at = id => plan.rows.find(r => r.uid === id);
  /* inside the waits, not after them */
  for (const id of ['c/chop', 's/slice', 's/dress']) assert.ok(at(id).stop <= at('c/seitan').end, id);
  const gap = plan.rows.find(r => r.gap);
  assert.ok(gap && gap.waitFor);
});

test('one recipe with nothing to overlap keeps its written order', () => {
  const r = rec('a', 'A', [{ id: '1', text: 'x', active: 5, after: [] }, { id: '2', text: 'y', active: 5, after: [] }, { id: '3', text: 'z', active: 5, after: [] }]);
  assert.deepEqual(planCook([r]).order, ['a/1', 'a/2', 'a/3']);
  assert.deepEqual(planCook([]), { order: [], rows: [], finish: 0, handsOn: 0 });
});

test('a gap says what it is waiting for, also at the very end', () => {
  const r = rec('a', 'A', [{ id: '1', text: 'x', active: 5, wait: 7 }, { id: '2', text: 'y', active: 5, wait: 20 }]);
  const gaps = planCook([r]).rows.filter(x => x.gap);
  assert.deepEqual(gaps, [{ gap: true, start: 5, stop: 12, waitFor: 'a/1' }, { gap: true, start: 17, stop: 37, waitFor: 'a/2' }]);
});

test('random cooks: rules kept, and never later than the best order there is', () => {
  let seed = 7;
  const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 120; round++){
    const recipes = [0, 1].map(k => rec('r' + k, 'R', Array.from({ length: 2 + rnd(2) }, (_, i) => ({
      id: 's' + i, text: 't', active: rnd(12), wait: rnd(2) ? rnd(40) : 0,
      ...(rnd(3) ? { after: Array.from({ length: i }, (_, j) => 's' + j).filter(() => rnd(2)) } : {}) }))));
    const plan = planCook(recipes), tasks = tasksOf(recipes);
    checkPlan(recipes, plan);
    let best = Infinity;
    const all = (order, left) => {
      if (!left.length) best = Math.min(best, timeline(tasks, order, { free: 0 }).finish);
      for (const t of left) if (t.deps.every(d => order.includes(d))) all([...order, t.uid], left.filter(x => x !== t));
    };
    all([], tasks);
    assert.ok(plan.finish <= best + 1e-6, `round ${round}: ${plan.finish} > ${best}`);
  }
});

test('a big cook still gets a valid plan quickly', () => {
  const big = Array.from({ length: 6 }, (_, k) => ({ ...CURRY, k: 'k' + k }));
  const t = Date.now(), plan = planCook(big);
  checkPlan(big, plan);
  assert.ok(Date.now() - t < 4000, `${Date.now() - t} ms`);
});

test('cookable: untimed or broken steps become a checklist', () => {
  assert.deepEqual(cookable(null, ['Mix.', 'Bake.']), { lines: ['Mix.', 'Bake.'] });
  assert.deepEqual(cookable([{ id: 'a', text: 'A' }], ['old']), { lines: ['A'] });
  assert.deepEqual(cookable([{ id: 'a', text: 'A', active: 1, after: ['x'] }]), { lines: ['A'] });
  assert.deepEqual(cookable([{ id: 'a', text: 'A', active: 1 }, { id: 'b', text: 'B', active: 1 }]).steps.map(s => s.after), [[], ['a']]);
});

/* ---------- the session ---------- */
const M = 60000, T0 = 1.8e12;
const start = (recipes = [CURRY, SLAW], over = {}) => newSession({ id: 'x', recipes, now: T0, ...over });
const mins = ms => Math.round((ms - T0) / M * 100) / 100;

test('on schedule, the session ends when the plan said', () => {
  const s = start();
  let now = T0;
  assert.equal(mins(viewOf(s, now).finish), 95);
  for (let guard = 0; s.order.length && guard < 50; guard++){
    const v = viewOf(s, now);
    if (v.cur){ now = v.cur.stop; tick(s, v.cur.uid, now); }
    else { assert.ok(v.free.waitFor); now = v.free.stop; }
  }
  assert.equal(mins(viewOf(s, now).finish), 95);
  assert.deepEqual(finished(s).map(r => r.k), ['c', 's']);
});

test('ticking starts the wait from that moment, and running late moves the rest', () => {
  const s = start([rec('a', 'A', [{ id: '1', text: 'x', active: 5, wait: 10, waitLabel: 'rests' }, { id: '2', text: 'y', active: 5 }])]);
  assert.equal(mins(viewOf(s, T0 + 8 * M).finish), 23);      // still on step 1 at minute 8
  tick(s, 'a/1', T0 + 9 * M);
  assert.equal(mins(timers(s)[0].end), 19);
  const v = viewOf(s, T0 + 9 * M);
  assert.equal(v.cur, null);
  assert.deepEqual([mins(v.free.stop), v.free.waitFor, v.next.uid], [19, 'a/1', 'a/2']);
  assert.equal(viewOf(s, T0 + 19 * M).cur.uid, 'a/2');
  assert.equal(mins(viewOf(s, T0 + 19 * M).finish), 24);
});

test('a wait can end early or run longer', () => {
  const s = start([rec('a', 'A', [{ id: '1', text: 'x', active: 5, wait: 10 }, { id: '2', text: 'y', active: 5 }])]);
  tick(s, 'a/1', T0 + 5 * M);
  addWait(s, 'a/1', 5, T0 + 6 * M);
  assert.equal(mins(viewOf(s, T0 + 6 * M).free.stop), 20);
  endWait(s, 'a/1', T0 + 8 * M);
  assert.equal(viewOf(s, T0 + 8 * M).cur.uid, 'a/2');
  assert.deepEqual(timers(s), []);
  /* added after it ran out: counts from now, and it rings again */
  addWait(s, 'a/1', 5, T0 + 30 * M);
  assert.equal(mins(timers(s)[0].end), 35);
  ackWait(s, 'a/1', T0 + 36 * M);
  assert.deepEqual(timers(s), []);
});

test('the step you are on never changes under your hands', () => {
  const s = start();
  const cur = viewOf(s, T0 + 2 * M).cur.uid;
  tick(s, cur, T0 + 2 * M);
  const next = viewOf(s, T0 + 3 * M).cur.uid;
  addWait(s, cur, 30, T0 + 3 * M);
  assert.equal(viewOf(s, T0 + 3 * M).cur.uid, next);
});

test('undo puts the step back as the current one; doFirst swaps', () => {
  const s = start(), cur = viewOf(s, T0).cur.uid;
  tick(s, cur, T0 + 4 * M);
  undoTick(s, T0 + 5 * M);
  assert.equal(viewOf(s, T0 + 5 * M).cur.uid, cur);
  assert.deepEqual(s.done, {});
  assert.equal(s.freeAt, T0);
  doFirst(s, 's/slice', T0 + 5 * M);
  assert.equal(viewOf(s, T0 + 5 * M).cur.uid, 's/slice');
  doFirst(s, 'c/seitan', T0 + 5 * M);                       // can't start yet
  assert.equal(viewOf(s, T0 + 5 * M).cur.uid, 's/slice');
});

test('"done by": a start later on is a wait you can cut short', () => {
  const s = start(undefined, { startAt: T0 + 30 * M });
  const v = viewOf(s, T0);
  assert.deepEqual([v.free.waitFor, mins(v.free.stop), mins(v.finish)], [START, 30, 125]);
  assert.equal(timers(s)[0].uid, START);
  endWait(s, START, T0 + 10 * M);
  assert.ok(viewOf(s, T0 + 10 * M).cur);
  assert.equal(mins(viewOf(s, T0 + 10 * M).finish), 105);
});

test('an untimed recipe is a checklist that moves no times', () => {
  const s = start([SLAW, { k: 'u', name: 'Old one', m: 1, lines: ['Mix.', 'Bake.'] }]);
  const before = viewOf(s, T0).finish;
  tickLine(s, 'u/0', T0); tickLine(s, 'u/1', T0);
  assert.deepEqual(finished(s).map(r => r.k), ['u']);
  assert.equal(viewOf(s, T0).finish, before);
  assert.deepEqual(timers(s), []);
  tickLine(s, 'u/1', T0);
  assert.deepEqual(finished(s), []);
});

test('two devices: ticks from both survive, an end wins, a newer session wins', () => {
  const base = start(), mine = structuredClone(base), theirs = structuredClone(base);
  tick(mine, 'c/dough', T0 + 5 * M);
  tick(theirs, 's/slice', T0 + 6 * M);
  const out = mergeSession(base, mine, theirs);
  assert.deepEqual(Object.keys(out.done).sort(), ['c/dough', 's/slice']);
  assert.equal(out.freeAt, T0 + 6 * M);
  settle(out, T0 + 6 * M);
  assert.ok(!out.order.includes('c/dough') && !out.order.includes('s/slice'));
  assert.equal(out.order.length, 8);

  const undone = structuredClone(mine);
  undoTick(undone, T0 + 7 * M);
  assert.deepEqual(mergeSession(mine, undone, mine).done, {});      // an undo isn't brought back

  assert.ok(mergeSession(base, mine, { ...theirs, ended: true }).ended);
  const newer = newSession({ id: 'y', recipes: [SLAW], now: T0 + M });
  assert.equal(mergeSession(base, newer, { ...theirs, ended: true }).id, 'y');
  assert.equal(mergeSession({}, {}, theirs), theirs);
  assert.ok(isLive(base, T0 + 60 * M) && !isLive({}, T0) && !isLive({ ...base, ended: true }, T0));
});
