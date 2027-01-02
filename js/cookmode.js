/* Cook mode: one "what to do when" list for several recipes, and the session
   that follows it while you cook. Pure functions: no DOM, no store, and the
   clock is always passed in.

   The rules: one pair of hands, so hands-on time never overlaps and a step is
   never split; a step starts only once every step in its `after` has finished,
   waits included; waits run in the background.

   A session (times are epoch ms, so a closed app loses nothing):
     { id, made,
       recipes: [{ k, r, name, m, ref, steps | lines }],   // k: 'r12'
       order:   [uid],          // hands-on steps left, in the order to do them
       freeAt:  ms,             // when your hands were last (or will be) free
       done:    { uid: { at, end, from, v, ack } },   // end: when its wait is over
       asked:   { k: true },    // "mark cooked" was answered
       ended:   true }
   A uid is `${k}/${step id}`, or `${k}/${line number}` for a recipe without
   timed steps: those are a plain checklist beside the plan. */
import { checkSteps, stepDeps } from './recipesteps.js';

const MIN = 60000, EPS = 1e-6;
export const START = '*start';            // the wait until a "done by" start

/* ---------- what a recipe brings ---------- */
/* { steps } when every step can be timed, else { lines }. written: the steps
   parsed from the description. */
export function cookable(rawSteps, written = []){
  if (Array.isArray(rawSteps) && rawSteps.length){
    const { steps, errors } = checkSteps(rawSteps);
    if (!errors.length && steps.every(s => s.active != null))
      return { steps: steps.map((s, i) => ({ ...s, after: stepDeps(steps, i) })) };
    if (steps.every(s => s.text)) return { lines: steps.map(s => s.text) };
  }
  return { lines: written };
}

/* every timed step of the chosen recipes, recipe by recipe in written order */
export const tasksOf = recipes => recipes.flatMap(rec => (rec.steps || []).map(s => ({
  uid: `${rec.k}/${s.id}`, k: rec.k, step: s, active: s.active || 0, wait: s.wait || 0,
  deps: s.after.map(id => `${rec.k}/${id}`) })));

/* ---------- the order ----------
   Branch and bound over the orders worth trying. First for the soonest finish;
   then, allowing no later a finish than that, for the order closest to how the
   recipes are written. The budget caps the work on big cooks, where the answer
   is then good rather than proven best.
   free: when hands are free. ends: uid -> when a finished step's wait is over.
   Everything in minutes. */
const BUDGET = 20000;
export function bestOrder(tasks, { free = 0, ends = {}, budget = BUDGET } = {}){
  const n = tasks.length;
  if (!n) return [];
  const at = new Map(tasks.map((t, i) => [t.uid, i]));
  const deps = tasks.map(t => t.deps.filter(d => at.has(d)).map(d => at.get(d)));
  const ready = tasks.map(t => Math.max(free, ...t.deps.map(d => at.has(d) ? free : ends[d] ?? free)));
  const kids = tasks.map(() => []);
  deps.forEach((ds, i) => ds.forEach(d => kids[d].push(i)));
  const topo = [], left = deps.map(d => d.length);
  for (let i = 0; i < n; i++) if (!left[i]) topo.push(i);
  for (let q = 0; q < topo.length; q++) for (const c of kids[topo[q]]) if (!--left[c]) topo.push(c);
  /* from a step's start to the end of everything hanging on it */
  const tail = new Array(n).fill(0);
  for (const i of [...topo].reverse())
    tail[i] = tasks[i].active + tasks[i].wait + Math.max(0, ...kids[i].map(c => tail[c]));

  function search(rank, limit, first){
    let best = null, bestEnd = limit, nodes = budget;
    const fin = new Array(n).fill(null), seq = [], seen = new Map(), est = new Array(n);
    const go = (now, end) => {
      if (seq.length === n){ best = [...seq]; bestEnd = end; return first; }
      if (nodes-- <= 0) return false;
      /* earliest starts, and the least the finish can still be */
      let sum = 0, minEst = Infinity, minAfter = Infinity, bound = end;
      for (const i of topo){
        if (fin[i] !== null) continue;
        let e = Math.max(now, ready[i]);
        for (const d of deps[i]) e = Math.max(e, fin[d] ?? est[d] + tasks[d].active + tasks[d].wait);
        est[i] = e;
        sum += tasks[i].active;
        minEst = Math.min(minEst, e);
        minAfter = Math.min(minAfter, tail[i] - tasks[i].active);
        bound = Math.max(bound, e + tail[i]);
      }
      bound = Math.max(bound, minEst + sum + minAfter);
      if (first ? bound > limit + EPS : bound > bestEnd - EPS) return false;
      /* same steps done, no sooner in any way that matters: already tried */
      const key = fin.map(f => f === null ? 0 : 1).join('');
      const state = [now, end, ...fin.map((f, i) => f !== null && kids[i].some(c => fin[c] === null) ? Math.max(f, now) : 0)];
      const olds = seen.get(key) || [];
      if (olds.some(o => o.every((v, i) => v <= state[i] + EPS))) return false;
      olds.push(state); seen.set(key, olds);

      const open = [];
      for (let i = 0; i < n; i++) if (fin[i] === null && deps[i].every(d => fin[d] !== null)) open.push(i);
      /* leaving hands idle for a step is pointless if another fits before it */
      const cut = Math.min(...open.map(i => est[i] + tasks[i].active));
      const starts = new Map(open.map(i => [i, est[i]]));     // est is reused further down
      const tries = open.filter(i => starts.get(i) < cut - EPS || starts.get(i) + tasks[i].active <= cut + EPS)
        .sort((a, b) => rank(a, b, starts));
      for (const i of tries){
        const stop = starts.get(i) + tasks[i].active;
        fin[i] = stop + tasks[i].wait; seq.push(i);
        if (go(stop, Math.max(end, fin[i]))) return true;
        fin[i] = null; seq.pop();
      }
      return false;
    };
    go(free, free);
    return { seq: best, end: bestEnd };
  }

  const quick = search((a, b, s) => s.get(a) - s.get(b) || tail[b] - tail[a] || a - b, Infinity, false);
  const tidy = search((a, b, s) => s.get(a) - s.get(b) || a - b, quick.end, true);
  return (tidy.seq || quick.seq || topo).map(i => tasks[i].uid);
}

/* ---------- putting times on an order ----------
   -> { rows, finish, handsOn }. rows, in order:
     { uid, k, step, start, stop, end }          a step (end: its wait included)
     { gap: true, start, stop, waitFor: uid }    nothing to do */
export function timeline(tasks, order, { free, ends = {}, now = -Infinity }){
  const byUid = new Map(tasks.map(t => [t.uid, t]));
  const over = { ...ends }, rows = [];
  let t = free, handsOn = 0;
  const lastOf = uids => uids.reduce((a, b) => (over[b] ?? -Infinity) > (over[a] ?? -Infinity) ? b : a, uids[0]);
  order.forEach((uid, i) => {
    const task = byUid.get(uid);
    if (!task) return;
    const waitFor = lastOf(task.deps);
    const start = Math.max(t, over[waitFor] ?? -Infinity, i ? now : -Infinity);
    /* hands not free yet at the very start: that is a "done by" start */
    const from = !i && Number.isFinite(now) ? now : Math.max(t, now);
    if (start > from + EPS) rows.push({ gap: true, start: from, stop: start, waitFor: over[waitFor] >= start - EPS ? waitFor : START });
    /* running over: the step you're on ends now at the earliest */
    const stop = Math.max(start + task.active, now);
    over[uid] = stop + task.wait;
    handsOn += task.active;
    rows.push({ uid, k: task.k, step: task.step, start, stop, end: over[uid] });
    t = stop;
  });
  const all = Object.keys(over);
  const finish = Math.max(t, now, ...all.map(u => over[u]));
  const from = Math.max(t, now);
  if (finish > from + EPS) rows.push({ gap: true, start: from, stop: finish, waitFor: lastOf(all) });
  return { rows, finish, handsOn };
}

/* the whole plan before starting, in minutes from the start */
export function planCook(recipes, opts = {}){
  const tasks = tasksOf(recipes), order = bestOrder(tasks, opts);
  return { order, ...timeline(tasks, order, { free: 0 }) };
}

/* ---------- the session ---------- */
/* tasks and waits are in minutes; a session runs on ms */
const msTasks = s => tasksOf(s.recipes).map(t => ({ ...t, active: t.active * MIN, wait: t.wait * MIN }));
const endsOf = s => Object.fromEntries(Object.entries(s.done).filter(([u]) => u !== START).map(([u, d]) => [u, d.end]));
const leftOf = s => tasksOf(s.recipes).filter(t => !s.done[t.uid]).map(t => t.uid);

const startOf = (s, uid) => {
  const t = tasksOf(s.recipes).find(x => x.uid === uid);
  return Math.max(s.freeAt, ...t.deps.map(d => s.done[d]?.end ?? Infinity));
};
/* work out the order again from the real time. The step you're already on stays
   put: it must never change under your hands. */
function reorder(s, now){
  const left = new Set(leftOf(s));
  const cur = s.order.find(u => left.has(u));
  const pin = cur && cur === s.order[0] && startOf(s, cur) <= now ? cur : null;
  const ends = Object.fromEntries(Object.entries(endsOf(s)).map(([u, e]) => [u, (e - now) / MIN]));
  let free = Math.max(0, (s.freeAt - now) / MIN);
  const tasks = tasksOf(s.recipes).filter(t => left.has(t.uid));
  if (pin){
    const t = tasks.find(x => x.uid === pin);
    free = Math.max(0, (startOf(s, pin) - now) / MIN + t.active);
    ends[pin] = free + t.wait;
  }
  const rest = bestOrder(tasks.filter(t => t.uid !== pin), { free, ends });
  s.order = pin ? [pin, ...rest] : rest;
  return s;
}

/* startAt later than now: a "done by" start, kept as a wait of its own */
export function newSession({ id, recipes, now, startAt = now }){
  const s = { id, made: now, recipes, order: [], freeAt: Math.max(now, startAt), done: {}, asked: {} };
  if (startAt > now) s.done[START] = { at: now, end: startAt, v: now };
  s.order = bestOrder(tasksOf(recipes));
  return s;
}

export const isLive = (s, now) => !!s?.id && !s.ended && now - Math.max(s.freeAt, s.made) < 18 * 60 * MIN;

/* after a merge the order may not match what is left */
export function settle(s, now){
  const left = leftOf(s);
  if (left.length === s.order.length && left.every(u => s.order.includes(u))) return false;
  reorder(s, now);
  return true;
}

export function tick(s, uid, now){
  const task = msTasks(s).find(t => t.uid === uid);
  if (!task || s.done[uid]) return;
  s.done[uid] = { at: now, end: now + task.wait, from: s.freeAt, v: now };
  s.order = s.order.filter(u => u !== uid);
  s.freeAt = now;
  reorder(s, now);
}
/* a checklist line: no times, and it can be unticked */
export function tickLine(s, uid, now){
  if (s.done[uid]) delete s.done[uid];
  else s.done[uid] = { at: now, end: now, v: now, ack: true };
}
export function lastTicked(s){
  const timed = new Set(tasksOf(s.recipes).map(t => t.uid));
  return Object.keys(s.done).filter(u => timed.has(u)).sort((a, b) => s.done[b].at - s.done[a].at)[0] ?? null;
}
export function undoTick(s, now){
  const uid = lastTicked(s);
  if (!uid) return;
  s.freeAt = s.done[uid].from ?? s.freeAt;
  delete s.done[uid];
  s.order = [uid, ...s.order];
  reorder(s, now);
}
/* do a step that could start now ahead of the one the plan chose */
export function doFirst(s, uid, now){
  if (startOf(s, uid) > now || s.done[uid]) return;
  s.order = [uid, ...s.order.filter(u => u !== uid)];
  s.freeAt = now;
  reorder(s, now);
}
export const canStart = (s, uid, now) => startOf(s, uid) <= now;

export function endWait(s, uid, now){
  const d = s.done[uid];
  if (!d) return;
  Object.assign(d, { end: Math.min(d.end, now), ack: true, v: now });
  if (uid === START) s.freeAt = Math.min(s.freeAt, now);
  reorder(s, now);
}
export function addWait(s, uid, minutes, now){
  const d = s.done[uid];
  if (!d) return;
  Object.assign(d, { end: Math.max(d.end, now) + minutes * MIN, ack: false, v: now });
  if (uid === START) s.freeAt = d.end;
  reorder(s, now);
}
export function ackWait(s, uid, now){ if (s.done[uid]) Object.assign(s.done[uid], { ack: true, v: now }); }

/* waits still running, or over and not yet acknowledged, soonest first */
export function timers(s){
  const steps = new Map(tasksOf(s.recipes).map(t => [t.uid, t]));
  return Object.entries(s.done)
    .filter(([u, d]) => !d.ack && (u === START || steps.get(u)?.wait > 0 || d.end > d.at))
    .map(([uid, d]) => ({ uid, end: d.end, k: steps.get(uid)?.k ?? null, step: steps.get(uid)?.step ?? null }))
    .sort((a, b) => a.end - b.end);
}

/* what to show right now: cur (the step you're on) or free (the gap you're in),
   and the rest of the list with real times */
export function viewOf(s, now){
  const { rows, finish } = timeline(msTasks(s), s.order, { free: s.freeAt, ends: endsOf(s), now });
  const first = rows[0];
  return { rows, finish, cur: first && !first.gap ? first : null, free: first?.gap ? first : null,
           next: rows.slice(1).find(r => !r.gap) ?? null };
}

/* recipes with every step ticked */
export const finished = s => s.recipes.filter(rec =>
  rec.steps ? rec.steps.every(x => s.done[`${rec.k}/${x.id}`]) : rec.lines.every((_, i) => s.done[`${rec.k}/${i}`]));

/* ---------- two devices ---------- */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/* keeps what each side changed since the copy both had */
export function mergeSession(base, mine, theirs){
  if (!theirs?.id) return mine;
  if (!mine?.id) return theirs;
  if (mine.id !== theirs.id) return mine.made >= theirs.made ? mine : theirs;
  if (mine.ended || theirs.ended) return mine.ended ? mine : theirs;
  const b = base?.id === mine.id ? base : {};
  const done = {};
  for (const u of new Set([...Object.keys(mine.done), ...Object.keys(theirs.done)])){
    const was = b.done?.[u], m = mine.done[u], t = theirs.done[u];
    const pick = same(m, was) ? t : same(t, was) ? m : !m ? t : !t ? m : m.v >= t.v ? m : t;
    if (pick) done[u] = pick;
  }
  const mineFree = mine.freeAt !== b.freeAt, theirFree = theirs.freeAt !== b.freeAt;
  return structuredClone({ ...theirs, done, asked: { ...theirs.asked, ...mine.asked },
    order: same(mine.order, b.order) ? theirs.order : mine.order,
    freeAt: mineFree && theirFree ? Math.max(mine.freeAt, theirs.freeAt) : mineFree ? mine.freeAt : theirs.freeAt });
}
