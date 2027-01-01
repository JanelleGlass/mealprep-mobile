/* The pantry ledger end to end: the real store, sync, plan and ledger modules
   against a fake Supabase with slow writes, lost replies and a second device.
   Run: node --test tests/*.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* Each test imports the app fresh: a ?t=… on the first import is passed down to
   everything it imports. The Supabase library is swapped for the fake. */
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    if (spec.startsWith('https://')) return { url: 'data:text/javascript,export const createClient = () => globalThis.fakeClient;', shortCircuit: true };
    const r = await next(spec, ctx);
    const t = /\\?t=.*/.exec(ctx.parentURL || '');
    return t && spec.startsWith('.') ? { ...r, url: r.url + t[0] } : r;
  }`));

const WEEK = '2026-12-27', MON = '2026-12-28', TUE = '2026-12-29', THU = '2026-12-31', FRI = '2027-01-01';
const clone = x => structuredClone(x);
let run = 0;

/* Runs play(act) once for every moment a tap could fall in: act is handed to
   the app's n-th step with the server, for n = 0, 1, 2… until a run is over
   before its turn. Returns how many moments there were. */
async function everyMoment(play){
  for (let n = 0; ; n++){
    let i = 0, tap = null, tapped = false;
    const step = () => { if (tap && i++ === n && !tapped){ tapped = true; tap(); } };
    await play({ n, step, arm: f => { tap = f; } , done: () => tapped });
    if (!tapped) return n;
  }
}

/* db: table -> rows. fail(table, op) may return 'before' (never arrives) or
   'after' (lands, reply lost). step(table, op) runs twice per call: as it
   arrives, and once it has landed but before the reply. */
function fakeServer(db, { fail = () => null, step = () => {}, cap = 1000 } = {}){
  const srv = { db, fail, step, writes: 0 };
  const query = table => {
    let op = 'select', arg, where = () => true, range = null;
    const q = {
      select: () => q, order: () => q, or: () => q, gte: () => q,
      range: (a, b) => { range = [a, b]; return q; },
      eq: (k, v) => { const w = where; where = r => w(r) && r[k] === v; return q; },
      update: v => { op = 'update'; arg = v; return q; },
      insert: v => { op = 'insert'; arg = v; return q; },
      upsert: v => { op = 'upsert'; arg = v; return q; },
      delete: () => { op = 'delete'; return q; },
      then: (ok, bad) => exec().then(ok, bad),
    };
    async function exec(){
      await null;
      await srv.step(table, op);
      const how = srv.fail(table, op, arg);
      if (how === 'before') return { error: { message: 'network' } };
      const rows = db[table] ??= [];
      let data = null;
      if (op === 'select') data = clone(range ? rows.slice(range[0], Math.min(range[1] + 1, range[0] + cap)) : rows.slice(0, cap));
      else if (op === 'update'){ data = rows.filter(where); data.forEach(r => Object.assign(r, clone(arg))); data = clone(data); }
      else if (op === 'delete') db[table] = rows.filter(r => !where(r));
      else if (op === 'insert') data = [].concat(arg).map(r => { const n = { id: 1000 + rows.length, ...clone(r) }; rows.push(n); return clone(n); });
      else { const r = rows.find(x => x.key === arg.key); r ? Object.assign(r, arg) : rows.push({ ...arg }); }
      if (table === 'pantry_items' && op !== 'select') srv.writes++;
      await srv.step(table, op);
      return how === 'after' ? { error: { message: 'network' } } : { data, error: null };
    }
    return q;
  };
  globalThis.fakeClient = { from: query, auth: {} };
  return srv;
}

const INGREDIENTS = [
  { id: 1, name: 'Eggs', unit: 'whole', category: 'Fridge' },
  { id: 2, name: 'Milk', unit: 'oz', category: 'Fridge' },
  { id: 3, name: 'Rice', unit: 'g', category: 'Dry Goods' },
  { id: 4, name: 'Salt', unit: 'tsp', category: 'Spices & Seasonings' },
];
const three = [1, 2, 3].map(id => ({ ingredient_id: id, quantity: 3 }));
const RECIPES = [
  { id: 10, name: 'Curry', servings: 1, ingredients: three },
  { id: 11, name: 'Omelette', servings: 1, ingredients: [{ ingredient_id: 1, quantity: 3 }] },
  { id: 12, name: 'Brine', servings: 1, ingredients: [{ ingredient_id: 4, quantity: 1 }] },
];
const meal = (id, date, recipe_id, servings = 1) => ({ id, date, meal_type: 1, title: 'm' + id, servings, recipe_id, ingredients: [] });

async function app({ meals = [], pantry = {}, levels = {}, plan, local = {}, ...opts } = {}){
  const store = new Map(Object.entries({ mp_supa_cfg: '{"url":"https://x.supabase.co","anonKey":"k"}', ...local }));
  globalThis.localStorage = { getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const online = [];
  globalThis.window = { scrollY: 0, scrollTo(){}, addEventListener: (e, f) => { if (e === 'online') online.push(f); } };
  globalThis.document = { addEventListener(){}, getElementById: () => null, querySelectorAll: () => [] };
  const nav = { onLine: true };
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
  const rows = new Map();
  for (const [id, quantity] of Object.entries(pantry)) rows.set(+id, { id: 100 + +id, ingredient_id: +id, quantity, stock_level: null });
  for (const [id, l] of Object.entries(levels)) rows.set(+id, { id: 100 + +id, ingredient_id: +id, quantity: 0, stock_level: l });
  const srv = fakeServer({ ingredients: clone(INGREDIENTS), recipes: clone(RECIPES), meals, pantry_items: [...rows.values()],
    user_preferences: plan ? [{ key: 'CookPlan', value: JSON.stringify(plan) }] : [] }, opts);
  const t = '?t=' + (++run);
  const s = await import('../js/store.js' + t);
  const c = await import('../js/ui/cookplan.js' + t);
  const l = await import('../js/ui/pantryledger.js' + t);
  const { step } = srv; srv.step = () => {};
  for (const n of ['ingredients', 'recipes', 'meals', 'pantry_items', 'user_preferences']) await s.refresh(n);
  srv.step = step;
  return { ...s, ...c, ...l, srv, nav, store,
    goOnline(){ nav.onLine = true; online.forEach(f => f()); },
    qty: id => srv.db.pantry_items.find(p => p.ingredient_id === id)?.quantity,
    level: id => srv.db.pantry_items.find(p => p.ingredient_id === id)?.stock_level,
    remotePlan(){ const { _pushes, ...p } = JSON.parse(srv.db.user_preferences.find(p => p.key === 'CookPlan')?.value || '{}'); return p; },
    /* what another device would leave: the plan changed, earlier push ids kept */
    setRemote(p){ const old = JSON.parse(srv.db.user_preferences.find(x => x.key === 'CookPlan')?.value || '{}');
      if (old._pushes) p = { ...p, _pushes: old._pushes };
      const r = srv.db.user_preferences.find(x => x.key === 'CookPlan');
      r ? r.value = JSON.stringify(p) : srv.db.user_preferences.push({ key: 'CookPlan', value: JSON.stringify(p) }); },
    async settle(){ for (let i = 0; i < 3; i++){ await l.drainPantry(); await c.planPush(); } } };
}
/* a second window on the same device: same storage, same server, own memory */
async function secondWindow(){
  const t = '?t=' + (++run);
  return { ...await import('../js/store.js' + t), ...await import('../js/ui/cookplan.js' + t) };
}
const need = (a, id, ws = WEEK) => a.weekShoppingFor(ws).find(x => x.ingredient_id === id);

test('undo at any moment of a "mark cooked" gives everything back', async () => {
  const moments = await everyMoment(async ({ n, step, arm }) => {
    const m = meal(5, MON, 10), a = await app({ meals: [m], pantry: { 1: 10, 2: 10, 3: 10 }, step });
    arm(() => { a.markMealCooked(m, false); a.drainPantry(); });
    a.markMealCooked(m, true); await a.drainPantry();
    arm(null); await a.settle();
    if (a.cooked(MON, 'meal:5')) return;                  // over before its turn
    assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [10, 10, 10], `undo at step ${n}`);
    assert.deepEqual(a.remotePlan(), {}, `nothing left behind, step ${n}`);
  });
  assert.ok(moments > 15, `only ${moments} moments`);
});

test('mark cooked subtracts once, however often it drains', async () => {
  const m = meal(5, MON, 10), a = await app({ meals: [m], pantry: { 1: 10, 2: 2, 3: 10 } });
  a.markMealCooked(m, true);
  await Promise.all([a.drainPantry(), a.drainPantry(), a.drainPantry()]);
  await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [7, 0, 7]);
  a.markMealCooked(m, false); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [10, 2, 10]);
});

test('a lost reply is recognised, whether the next tap is undo or nothing', async () => {
  for (const undo of [false, true]){
    let lose = 1;
    const m = meal(5, MON, 11), a = await app({ meals: [m], pantry: { 1: 10 },
      fail: (t, op) => t === 'pantry_items' && op === 'update' && lose-- > 0 ? 'after' : null });
    a.markMealCooked(m, true); await a.drainPantry();
    assert.equal(a.qty(1), 7);
    assert.match(a.pantrySync.msg, /not fully updated/);
    if (undo) a.markMealCooked(m, false);
    await a.settle();
    assert.equal(a.qty(1), undo ? 10 : 7);
    assert.equal(a.pantrySync.msg, '');
  }
});

test('a failed write is not mistaken for another meal’s', async () => {
  let lose = 1;
  const ms = [meal(5, MON, 11), meal(6, TUE, 11)];
  const a = await app({ meals: ms, pantry: { 1: 10 },
    fail: (t, op) => t === 'pantry_items' && op === 'update' && lose-- > 0 ? 'before' : null });
  ms.forEach(m => a.markMealCooked(m, true));
  await a.drainPantry(); await a.settle();
  assert.equal(a.qty(1), 4);
});

test('items ticked at any moment of another one’s save all reach the pantry', async () => {
  const moments = await everyMoment(async ({ n, step, arm, done }) => {
    const a = await app({ pantry: { 1: 0, 2: 0, 3: 0 }, step, plan: { [FRI]: { cook: [{ r: 10, m: 1 }] } } });
    a.planReconcile();
    const ticked = new Set([1]), got = id => ticked.has(id);
    arm(() => { for (const id of [2, 3]){ ticked.add(id); a.drainPantry(FRI, got); } });
    await a.drainPantry(FRI, got);
    arm(null);
    assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], done() ? [3, 3, 3] : [3, 0, 0], `step ${n}`);
  });
  assert.ok(moments > 5, `only ${moments} moments`);
});

test('unticking a staple puts its old level back and keeps it on the list', async () => {
  for (const was of ['out', 'low']){
    const a = await app({ meals: [meal(5, MON, 12)], levels: { 4: was } });
    a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
    assert.equal(a.level(4), 'have');
    a.tickWeekItem(WEEK, need(a, 4));
    assert.equal(need(a, 4)?.stock, was, 'back on the list at once');
    await a.settle();
    assert.equal(a.level(4), was);
    assert.equal(need(a, 4).got, false);
    a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
    assert.equal(a.level(4), 'have');
  }
});

test('unticking a staple at any moment of its tick being saved', async () => {
  const moments = await everyMoment(async ({ n, step, arm, done }) => {
    const a = await app({ meals: [meal(5, MON, 12)], levels: { 4: 'out' }, step });
    const untick = { ...need(a, 4), got: true };
    arm(() => { a.tickWeekItem(WEEK, untick); a.drainPantry(); });
    a.tickWeekItem(WEEK, need(a, 4)); await a.drainPantry();
    arm(null); await a.settle();
    assert.equal(a.level(4), done() ? 'out' : 'have', `step ${n}`);
    assert.equal(need(a, 4)?.got, !done(), `step ${n}`);
  });
  assert.ok(moments > 5, `only ${moments} moments`);
});

test('a staple level changed by hand since the tick is left alone', async () => {
  const a = await app({ meals: [meal(5, MON, 12)], levels: { 4: 'out' } });
  a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
  a.srv.db.pantry_items[0].stock_level = 'low';
  a.tickWeekItem(WEEK, { ...need(a, 4), got: true, stock: 'have', ingredient_id: 4 }); await a.settle();
  assert.equal(a.level(4), 'low');
});

test('changing a cooked meal swaps the old amounts for the new', async () => {
  const m = meal(5, MON, 11), a = await app({ meals: [m], pantry: { 1: 10, 2: 10, 3: 10 } });
  a.markMealCooked(m, true); await a.settle();
  assert.equal(a.qty(1), 7);
  a.markMealCooked(meal(5, MON, 11, 2), true);
  assert.equal(a.cooked(MON, 'meal:5'), true, 'still reads as cooked meanwhile');
  await a.settle();
  assert.equal(a.qty(1), 4);
  a.markMealCooked(meal(5, MON, 10), true); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [7, 7, 7]);
  a.markMealCooked(meal(5, MON, 10), false); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [10, 10, 10]);
});

test('a new meal after a cooked one was deleted is not taken for bought', async () => {
  const mon = meal(5, MON, 11), a = await app({ meals: [mon, meal(6, TUE, 11)], pantry: { 1: 0 } });
  a.tickWeekItem(WEEK, need(a, 1)); await a.settle();
  assert.equal(a.qty(1), 6);
  a.markMealCooked(mon, true); await a.settle();
  await a.deleteRow('meals', 5);
  assert.equal(need(a, 1).got, true, 'deleting alone changes nothing');
  a.srv.db.meals.push(meal(7, FRI, 11)); await a.refresh('meals');
  const x = need(a, 1);
  assert.deepEqual([x.got, x.have, x.need], [false, 3, 6]);
  a.tickWeekItem(WEEK, x); await a.settle();
  assert.equal(a.qty(1), 6);
});

test('an edit made from an old copy keeps what another device did', async () => {
  const a = await app({ meals: [meal(5, MON, 11)], pantry: { 1: 10 }, plan: {} });
  a.planReconcile();
  const other = { [WEEK]: { week: { got: { 1: 3 }, applied: { 1: 3 } } },
    [MON]: { cooked: { 'meal:5': { on: true, m: 1, need: { 1: 3 }, took: { 1: 3 } } } } };
  a.setRemote(other);
  a.assignRecipe('2027-01-08', 'cook', 10, 1);
  await a.planPush();
  assert.deepEqual(a.remotePlan(), { ...other, '2027-01-08': { cook: [{ r: 10, m: 1 }] } });
  assert.equal(a.cooked(MON, 'meal:5'), true, 'and this device has it too');
  a.markMealCooked(meal(5, MON, 11), true); await a.settle();
  assert.equal(a.qty(1), 10, 'not subtracted a second time');
});

test('an undo after a push whose reply was lost is not brought back by the merge', async () => {
  let lose = 1;
  const m = meal(5, MON, 11), a = await app({ meals: [m], pantry: { 1: 10 },
    fail: (t, op) => t === 'user_preferences' && op === 'upsert' && lose-- > 0 ? 'after' : null });
  a.markMealCooked(m, true); await a.planPush();
  a.markMealCooked(m, false); await a.settle();
  assert.equal(a.cooked(MON, 'meal:5'), false);
  assert.deepEqual(a.remotePlan(), {});
  assert.equal(a.qty(1), 10);
});

test('offline: taps wait, settle on reconnect, and the note goes away', async () => {
  const m = meal(5, MON, 11), a = await app({ meals: [m], pantry: { 1: 10 } });
  a.nav.onLine = false;
  a.markMealCooked(m, true); await a.drainPantry();
  assert.match(a.pantrySync.msg, /^offline/);
  a.markMealCooked(m, false); await a.drainPantry();
  assert.equal(a.pantrySync.msg, '', 'nothing owed, nothing to say');
  a.markMealCooked(m, true); await a.drainPantry();
  assert.equal(a.qty(1), 10);
  a.goOnline(); await a.drainPantry(); await a.settle();
  assert.equal(a.qty(1), 7);
  assert.equal(a.pantrySync.msg, '');
});

test('more than 1000 meals: the newest ones still load', async () => {
  const a = await app({ meals: Array.from({ length: 2300 }, (_, i) => meal(i + 1, MON, null)) });
  assert.equal(a.cached('meals').length, 2300);
});

test('a slow read that started earlier does not replace a newer one', async () => {
  const a = await app({ pantry: { 1: 1 } });
  let release, calls = 0;
  const held = new Promise(r => { release = r; });
  a.srv.step = () => ++calls === 2 ? held : null;         // has read the rows, reply not sent
  const old = a.refresh('pantry_items');
  while (calls < 2) await new Promise(r => setImmediate(r));
  a.srv.db.pantry_items[0].quantity = 9;
  await a.refresh('pantry_items');
  release(); await old;
  assert.equal(a.cached('pantry_items')[0].quantity, 9);
});

test('what one undone meal gives back is there for the next one to take', async () => {
  /* Monday has an entry already, so it comes before Tuesday in the plan */
  const done = { [MON]: { cooked: { 'meal:4': { on: true, m: 1, need: {}, took: {} } } } };
  const moments = await everyMoment(async ({ n, step, arm, done: tapped }) => {
    const mon = meal(5, MON, 10), tue = meal(6, TUE, 10);
    const a = await app({ meals: [mon, tue], pantry: { 1: 3, 2: 3, 3: 3 }, step, plan: done });
    a.planReconcile();
    a.markMealCooked(tue, true); await a.settle();
    assert.equal(a.qty(3), 0);
    arm(() => { a.markMealCooked(mon, true); a.drainPantry(); });
    a.markMealCooked(tue, false); await a.drainPantry();
    arm(null); await a.settle();
    assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], tapped() ? [0, 0, 0] : [3, 3, 3], `step ${n}`);
  });
  assert.ok(moments > 15, `only ${moments} moments`);
});

test('a staple goes back to its old level even if the tick’s reply was lost', async () => {
  for (const how of ['after', 'before']){
    let lose = 1;
    const a = await app({ meals: [meal(5, MON, 12)], levels: { 4: 'out' },
      fail: (t, op) => t === 'pantry_items' && op === 'update' && lose-- > 0 ? how : null });
    a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
    assert.equal(a.level(4), 'have');
    a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
    assert.equal(a.level(4), 'out', how);
  }
});

test('notes left by the previous version: one write settles one meal', async () => {
  const c = () => ({ on: true, m: 1, need: { 1: 3 }, took: {} });
  const note = { to: 7, took: 3 };
  const a = await app({ meals: [meal(5, MON, 11), meal(6, TUE, 11)], pantry: { 1: 7 },
    plan: { [MON]: { cooked: { 'meal:5': c() } }, [TUE]: { cooked: { 'meal:6': c() } } },
    local: { 'pantry.pending': JSON.stringify({ [`${MON}|meal:5|1|take`]: note, [`${TUE}|meal:6|1|take`]: note }) } });
  a.planReconcile(); await a.settle();
  assert.equal(a.qty(1), 4);
});

test('a push whose reply was lost is recognised after another device built on it', async () => {
  const m = meal(5, MON, 11);
  for (const known of [true, false]){           // did the other side know of the meal being cooked before?
    let lose = false;
    const a = await app({ meals: [m], pantry: { 1: 10 }, fail: (t, op) => lose && t === 'user_preferences' && op === 'upsert' ? 'after' : null });
    if (known){ a.nav.onLine = false; a.markMealCooked(m, true); await a.planPush(); a.nav.onLine = true; }
    else a.markMealCooked(m, true);
    lose = true; await a.drainPantry(); await a.planPush(); lose = false;
    if (a.qty(1) === 10){ await a.drainPantry(); lose = true; a.assignRecipe(FRI, 'cook', 11, 1); await a.planPush(); lose = false; }
    assert.equal(a.qty(1), 7);
    a.setRemote({}); a.srv.db.pantry_items[0].quantity = 10;       // undone over there
    await a.settle();
    assert.equal(a.qty(1), 10);
    assert.deepEqual(a.remotePlan(), {});
  }
});

test('two windows on one device keep each other’s edits', async () => {
  const a = await app({ plan: {} });
  a.planReconcile();
  const b = await secondWindow();
  a.assignRecipe(FRI, 'cook', 10, 1); await a.planPush();
  b.assignRecipe(MON, 'prep', 11, 1); await b.planPush();
  assert.deepEqual(a.remotePlan(), { [FRI]: { cook: [{ r: 10, m: 1 }] }, [MON]: { prep: [{ r: 11, m: 1 }] } });
});

test('first run after the update: something removed offline stays removed', async () => {
  const server = { [FRI]: { cook: [{ r: 10, m: 1 }, { r: 11, m: 1 }] } };
  const a = await app({ plan: server, local: { 'cookplan.dirty': '1',
    'cookplan.data': JSON.stringify({ [FRI]: { cook: [{ r: 11, m: 1 }] } }),
    mp_tbl_user_preferences: JSON.stringify({ rows: [{ key: 'CookPlan', value: JSON.stringify(server) }] }) } });
  await a.planPush();
  assert.deepEqual(a.remotePlan(), { [FRI]: { cook: [{ r: 11, m: 1 }] } });
});

test('saving an edited cooked meal', async () => {
  const m = meal(5, MON, 11), a = await app({ meals: [m], pantry: { 1: 10, 2: 10, 3: 10 } });
  a.markMealCooked(m, true); await a.settle();
  assert.equal(a.recookMeal(m), false, 'nothing changed');
  assert.equal(a.recookMeal({ ...m, recipe_id: null }), false, 'its recipe was deleted');
  await a.settle();
  assert.equal(a.qty(1), 7);
  /* the meal was already saved with 2 servings by a save that then failed */
  assert.equal(a.recookMeal({ ...m, servings: 2 }), true); await a.settle();
  assert.equal(a.qty(1), 4);
  assert.equal(a.recookMeal({ ...m, recipe_id: 10 }), true); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [7, 7, 7]);
  a.assignRecipe(MON, 'prep', 11, 1);                     // that cook covers it now
  assert.equal(a.recookMeal(m), true); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [10, 10, 10]);
  assert.equal(a.cooked(MON, 'meal:5'), false);
});

test('a delete that landed counts, even if reading back fails', async () => {
  const a = await app({ meals: [meal(5, MON, 11), meal(6, TUE, 11)] });
  a.srv.fail = (t, op) => op === 'select' ? 'before' : null;
  await a.deleteRow('meals', 5);
  assert.deepEqual(a.cached('meals').map(m => m.id), [6]);
});

test('edited while being saved, then undone and marked again: the amount is right', async () => {
  for (const [from, to] of [[3, 1], [1, 3]]){
    let lose = 0, block = 0;
    const m = n => meal(5, MON, 11, n);
    const a = await app({ meals: [m(from)], pantry: { 1: 20 }, fail: (t, op) => {
      if (t !== 'pantry_items' || op !== 'update') return null;
      return lose-- > 0 ? 'after' : block-- > 0 ? 'before' : null; } });
    lose = 1; a.markMealCooked(m(from), true); await a.drainPantry();
    a.recookMeal(m(to));
    lose = 0; block = 1; await a.drainPantry();             // giving back fails
    a.markMealCooked(m(to), false); a.markMealCooked(m(to), true);
    await a.settle();
    assert.equal(a.qty(1), 20 - 3 * to, `${from} to ${to} servings`);
  }
});

test('bought offline, then the week needs more: what was bought still goes in', async () => {
  const a = await app({ meals: [meal(5, MON, 11)], pantry: { 1: 0 } });
  a.nav.onLine = false;
  a.tickWeekItem(WEEK, need(a, 1)); await a.drainPantry();
  a.srv.db.meals.push(meal(6, TUE, 11)); await a.refresh('meals');
  a.goOnline(); await a.settle();
  assert.equal(a.qty(1), 3);
  let x = need(a, 1);
  assert.deepEqual([x.got, x.have, x.need, x.due], [false, 3, 6, false]);
  a.tickWeekItem(WEEK, x); await a.settle();
  assert.equal(a.qty(1), 6);
});

test('ticked on a cook day offline, then that week gets a meal plan', async () => {
  const a = await app({ pantry: { 1: 0 }, plan: { [FRI]: { cook: [{ r: 11, m: 1 }] } } });
  a.planReconcile(); a.nav.onLine = false;
  const got = id => id === 1;
  await a.drainPantry(FRI, got);
  a.srv.db.meals.push(meal(6, MON, 10)); await a.refresh('meals');
  a.goOnline(); await a.settle();
  assert.equal(a.qty(1), 3);
  await a.drainPantry(FRI, got);
  assert.equal(a.qty(1), 3, 'once');
  assert.deepEqual([need(a, 1).got, need(a, 1).need], [false, 6]);
});

test('unticking a staple restores the level it had this time, not last time', async () => {
  const a = await app({ meals: [meal(5, MON, 12)], levels: { 4: 'low' } });
  a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
  a.srv.db.meals.push(meal(6, TUE, 12)); await a.refresh('meals');
  a.srv.db.pantry_items[0].stock_level = 'out'; await a.refresh('pantry_items');
  a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
  assert.equal(a.level(4), 'have');
  a.tickWeekItem(WEEK, need(a, 4)); await a.settle();
  assert.equal(a.level(4), 'out');
});

test('a second window looking at the plan keeps the first one’s unsent edit stored', async () => {
  const m = meal(5, MON, 11), a = await app({ meals: [m], plan: {} });
  a.planReconcile();
  const b = await secondWindow();
  a.srv.fail = () => 'before';
  a.markMealCooked(m, true); await a.planPush();
  b.planReconcile();
  const reopened = await secondWindow();
  assert.equal(reopened.cooked(MON, 'meal:5'), true);
});

test('undo at any moment of a whole batch being saved gives everything back', async () => {
  const moments = await everyMoment(async ({ n, step, arm }) => {
    const ms = [meal(5, FRI, 10), meal(6, '2027-01-03', 10), meal(7, '2027-01-04', 10)];
    const a = await app({ meals: ms, pantry: { 1: 20, 2: 20, 3: 20 }, step });
    arm(() => { a.undoWholeBatch(FRI, 'meal:5'); a.drainPantry(); });
    a.markBatchCooked(a.batchOffer(ms[0]), 4); await a.drainPantry();
    arm(null); await a.settle();
    if (a.cooked(FRI, 'meal:5')){ assert.equal(a.qty(1), 8); return; }
    assert.deepEqual([a.qty(1), a.qty(2), a.qty(3)], [20, 20, 20], `undo at step ${n}`);
    assert.deepEqual(a.remotePlan(), {}, `nothing left behind, step ${n}`);
  });
  assert.ok(moments > 15, `only ${moments} moments`);
});

test('bought offline for next week, then cooked this week as a batch: both reach the pantry', async () => {
  const ms = [meal(5, FRI, 11), meal(6, '2027-01-03', 11)], a = await app({ meals: ms, pantry: { 1: 4 } });
  a.nav.onLine = false;
  a.tickWeekItem('2027-01-03', { ...need(a, 1, '2027-01-03') });
  a.srv.db.pantry_items[0].quantity = 3;
  a.markBatchCooked(a.batchOffer(ms[0]), 2);
  a.goOnline(); await a.settle();
  assert.equal(a.qty(1), 0);
  assert.equal(need(a, 1, '2027-01-03').due, false);
});

/* ---------- random taps, failures and lost replies ----------
   More with: SEEDS=2000 FROM=0 node --test tests/pantryledger.test.mjs */
const SEEDS = +process.env.SEEDS || 60, FROM = +process.env.FROM || 0;
function randomFrom(seed){
  let x = seed * 2654435761 >>> 0 || 1;
  return n => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
}
const shaky = (rnd, on) => (t, op) => {
  if (!on.now || (t !== 'pantry_items' && t !== 'user_preferences')) return null;
  return [null, null, null, null, 'before', 'after'][rnd(6)];
};
/* let the app get a random number of steps further */
const aWhile = async rnd => { for (let i = rnd(40); i > 0; i--) await null; if (!rnd(3)) await new Promise(r => setImmediate(r)); };

test('editing a meal of a batch: it swaps its own share, and the extra goes with the last one', async () => {
  const ms = [meal(5, FRI, 11), meal(6, '2027-01-03', 11)], a = await app({ meals: ms, pantry: { 1: 30, 2: 30, 3: 30 } });
  a.markBatchCooked(a.batchOffer(ms[0]), 4); await a.settle();
  assert.equal(a.qty(1), 18);
  assert.equal(a.recookMeal({ ...ms[0], servings: 2 }), true); await a.settle();
  assert.equal(a.qty(1), 15);
  assert.equal(a.cookedTogether(FRI, 'meal:5').length, 2, 'still in the batch');
  a.recookMeal({ ...ms[0], recipe_id: 10 }); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2)], [18, 27]);
  assert.deepEqual(a.cookedTogether(FRI, 'meal:5'), [], 'another recipe is not');
  a.recookMeal({ ...ms[1], recipe_id: 10 }); await a.settle();
  assert.deepEqual([a.qty(1), a.qty(2)], [24, 24]);
});

test('random whole batches, undone and edited around: the pantry matches', async () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed++){
    const rnd = randomFrom(seed + 501), on = { now: false };
    const ms = [THU, FRI, '2027-01-02', '2027-01-03', '2027-01-04'].map((d, i) => meal(i + 1, d, 10));
    const a = await app({ meals: ms, pantry: { 1: 1000, 2: 1000, 3: 1000 }, fail: shaky(rnd, on) });
    on.now = true;
    const pots = [], did = [], key = m => `meal:${m.id}`;       // pots: { ids, extra }
    const drop = id => { for (const p of pots) p.ids = p.ids.filter(x => x !== id); };
    for (let i = 0; i < 14; i++){
      if (rnd(8) === 0) a.nav.onLine = !a.nav.onLine;
      const m = ms[rnd(ms.length)], mine = pots.find(p => p.ids.includes(m.id)), offer = a.batchOffer(m);
      assert.equal(a.cooked(m.date, key(m)), !!mine, `seed ${seed}: ${did.join('; ')}`);
      if (mine && rnd(2)){ a.undoWholeBatch(m.date, key(m)); if (mine.tied) mine.ids = []; did.push(`undo all from ${m.id}`); }
      else if (mine){ a.markMealCooked(m, false); drop(m.id); did.push(`undo ${m.id}`); }
      else if (rnd(3) && offer){
        const made = 1 + rnd(7), n = Math.min(made, offer.length);
        a.markBatchCooked(offer, made);
        pots.push({ ids: offer.slice(0, n).map(x => x.id), extra: made - n, tied: true }); did.push(`batch ${m.id} x${made}`);
      } else { a.markMealCooked(m, true); pots.push({ ids: [m.id], extra: 0 }); did.push(`cook ${m.id}`); }
      a.drainPantry();
      await aWhile(rnd);
    }
    on.now = false; a.nav.onLine = true;
    await a.settle();
    const servings = pots.filter(p => p.ids.length).reduce((n, p) => n + p.ids.length + p.extra, 0);
    assert.deepEqual([1, 2, 3].map(a.qty), [1, 2, 3].map(() => 1000 - 3 * servings), `seed ${seed}: ${did.join('; ')}`);
    const open = ms.filter(m => !a.cooked(m.date, key(m)));     // the lists ask for exactly these
    for (const ws of [WEEK, '2027-01-03'])
      assert.equal(need(a, 1, ws)?.need ?? 0, 3 * open.filter(m => (m.date >= '2027-01-03') === (ws !== WEEK)).length, `seed ${seed} ${ws}`);
  }
});

test('random cooking, undoing, editing and deleting: the pantry matches the plan', async () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed++){
    const rnd = randomFrom(seed + 1), on = { now: false };
    const meals = [meal(1, MON, 10), meal(2, MON, 11, 2), meal(3, TUE, 11), meal(4, FRI, 10, 1.5)];
    const a = await app({ meals, pantry: { 1: 1000, 2: 1000, 3: 1000 }, fail: shaky(rnd, on) });
    on.now = true;                       // once it has loaded
    const model = meals.map(m => ({ m: clone(m), cooked: false, gone: false })), did = [];
    for (let i = 0; i < 14; i++){
      const x = model[rnd(model.length)], what = rnd(6);
      if (rnd(8) === 0) a.nav.onLine = !a.nav.onLine;
      if (x.gone) continue;
      if (what < 3){ x.cooked = !x.cooked; a.markMealCooked(x.m, x.cooked); did.push(`${x.cooked ? 'cook' : 'undo'} ${x.m.id}`); }
      else if (what < 5){
        x.m = { ...x.m, servings: 1 + rnd(4) / 2, recipe_id: 10 + rnd(2) };
        a.recookMeal(x.m); did.push(`edit ${x.m.id} to ${x.m.servings} of ${x.m.recipe_id}`);
      } else {
        x.gone = true;
        if (x.cooked && rnd(2)){ x.cooked = false; a.markMealCooked(x.m, false); }
        did.push(`delete ${x.m.id}, ${x.cooked ? 'eaten' : 'not eaten'}`);
      }
      a.drainPantry();
      await aWhile(rnd);
    }
    on.now = false; a.nav.onLine = true;
    await a.settle();
    const want = id => 1000 - model.filter(x => x.cooked).reduce((sum, { m }) => sum
      + m.servings * (RECIPES.find(r => r.id === m.recipe_id).ingredients.find(l => l.ingredient_id === id)?.quantity || 0), 0);
    assert.deepEqual([1, 2, 3].map(a.qty), [1, 2, 3].map(want), `seed ${seed}: ${did.join('; ')}`);
    assert.deepEqual([a.planCookDebts().length, a.pantrySync.msg, a.store.get('pantry.pending') || '{}'], [0, '', '{}'], `seed ${seed}`);
  }
});

test('random ticks while the week grows: bought once, never more than was ticked for', async () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed++){
    const rnd = randomFrom(seed + 77), on = { now: false };
    const a = await app({ meals: [meal(1, MON, 10)], pantry: { 1: 0, 2: 0, 3: 0 }, fail: shaky(rnd, on) });
    on.now = true;                       // once it has loaded
    const ticked = { 1: 0, 2: 0, 3: 0 };
    for (let i = 0; i < 10; i++){
      if (rnd(6) === 0) a.nav.onLine = !a.nav.onLine;
      if (rnd(3) === 0){ a.srv.db.meals.push(meal(10 + i, TUE, 10 + rnd(2), 1 + rnd(3) / 2)); await a.refresh('meals'); }
      const x = need(a, 1 + rnd(3));
      if (x && !x.got){ a.tickWeekItem(WEEK, x); ticked[x.ingredient_id] = x.total; }
      a.drainPantry();
      await aWhile(rnd);
    }
    on.now = false; a.nav.onLine = true;
    await a.settle();
    assert.deepEqual([1, 2, 3].map(a.qty), [1, 2, 3].map(id => ticked[id]), `seed ${seed}`);
  }
});
