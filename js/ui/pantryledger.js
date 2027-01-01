/* Writes what the plan still owes the pantry: ticked shopping goes in, cooked
   recipes come out. What is owed is worked out in shopping.js and recorded in
   the plan blob (cookplan.js), so a tap while offline is just a debt that
   settles here on the next connection.

   One run at a time: two overlapping runs would both read an item as unsettled
   and write it twice. */
import { S, cached, refresh, upsertRow } from '../store.js';
import { ingredientById } from './common.js';
import { r4, stockLevel, trackingOf } from '../shopping.js';
import { dayOwed, markApplied, tickDayStock, weekShoppingFor, markWeekApplied, weeksWithTicks,
         planCookDebts, previewDebt, planSettleDebt, planSweep, planStockBacks, planSettleBack, planNoteStock, planIsDirty, planPush, planReconcile } from './cookplan.js';

/* inline note for the lists, '' when there's nothing to say */
export const pantrySync = { msg: '' };

const rowFor = id => (cached('pantry_items') || []).find(p => p.ingredient_id === id);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-4;

/* A write can land and its reply get lost (one bar of signal in the shop). The
   quantity each cook write leads to is noted first. The next run compares it
   with the pantry before writing anything else, and records the ones that did
   land instead of subtracting again. */
const PENDING = 'pantry.pending';
const pending = () => { try { return JSON.parse(localStorage.getItem(PENDING)) || {}; } catch { return {}; } };
function setPending(tag, v){
  const p = pending();
  if (v) p[tag] = v; else delete p[tag];
  try { localStorage.setItem(PENDING, JSON.stringify(p)); } catch { /* private mode */ }
}

/* Returns false when the write landed but reading it back didn't: the cached
   pantry is then behind, and working anything further out from it would undo
   this write. The caller records what it did and the run stops. */
async function write(id, fields){
  const row = rowFor(id);
  await upsertRow('pantry_items', row ? { id: row.id, ...fields } : { ingredient_id: id, quantity: 0, ...fields });
  const now = rowFor(id);
  return !!now && Object.entries(fields).every(([k, v]) => k === 'quantity' ? near(now[k], v) : now[k] === v);
}

const lost = st => { st.stop = true; st.error = new Error('connection dropped'); };

/* settle what an earlier run couldn't tell: did its last write land? */
function resolvePending(){
  const seen = new Set();                // one write explains one amount
  for (const [tag, n] of Object.entries(pending())){
    const [dk, key, id, kind] = tag.split('|');
    const row = rowFor(+id);
    if (row && !seen.has(id) && near(row.quantity, n.to)) seen.add(id), planSettleDebt({ dk, key, kind, ingredient_id: +id, qty: n.qty }, n.took);
    setPending(tag, null);
  }
}

/* unticked staples go back to the level they had, unless someone has changed
   it since */
async function settleBacks(st){
  for (const b of planStockBacks()){
    if (st.stop) return;
    const row = rowFor(b.ingredient_id), ing = ingredientById(b.ingredient_id);
    try {
      const seen = row && ing && trackingOf(ing) === 'stock' && stockLevel(row) === 'have'
        ? await write(b.ingredient_id, { stock_level: b.level }) : true;
      planSettleBack(b);
      if (!seen) lost(st);
    } catch (err) { st.error = err; }
  }
}

/* ticked items in one list; list() is re-read per item because each write
   changes what the pantry has */
async function settleList(list, mark, st, note){
  for (const id of list().filter(x => x.due).map(x => x.ingredient_id)){
    if (st.stop) return;
    const x = list().find(i => i.ingredient_id === id);
    if (!x?.due) continue;
    const level = x.stock ? stockLevel(rowFor(id)) : undefined;
    try {
      if (x.stock) note(id, level);      // before the write: its reply may get lost
      const seen = x.stock ? await write(id, { stock_level: 'have' })
        : x.add > 0 ? await write(id, { quantity: r4(x.have + x.add) }) : true;
      mark(id, x.bought, level);
      if (!seen) lost(st);
    } catch (err) { st.error = err; }
  }
}

/* The next debt is looked up after every write, so an undo or an edit made
   while one is on its way counts from then on. A failed write ends the run:
   until it's known whether it landed, nothing else may be worked out. */
async function settleCooked(st){
  const tagOf = d => `${d.dk}|${d.key}|${d.ingredient_id}|${d.kind}`;
  const tried = new Set();
  while (!st.stop){
    /* what's going back in first: another meal may be about to take it out */
    const open = planCookDebts().filter(d => !tried.has(tagOf(d)));
    const debt = open.find(d => d.kind === 'give') || open[0];
    if (!debt) break;
    const tag = tagOf(debt);
    tried.add(tag);
    const row = rowFor(debt.ingredient_id);
    const { to, took } = previewDebt(debt, ingredientById(debt.ingredient_id), row);
    try {
      if (!near(Number(row?.quantity) || 0, to)){
        setPending(tag, { to, took, qty: debt.qty });
        if (!(await write(debt.ingredient_id, { quantity: to }))) lost(st);
      }
      planSettleDebt(debt, took);
      setPending(tag, null);
    } catch (err) { st.error = err; st.stop = true; }
  }
  if (!st.error) planSweep();
}

const daysAsked = new Map();             // day key -> isShopChecked for that day's list
const anythingOwed = () => planCookDebts().length > 0 || planStockBacks().length > 0
  || Object.keys(pending()).length > 0
  || weeksWithTicks().some(ws => weekShoppingFor(ws).some(x => x.due))
  || [...daysAsked].some(([dk, got]) => dayOwed(dk, got).length);

async function run(){
  if (!anythingOwed()){
    daysAsked.clear();
    planSweep();
    pantrySync.msg = '';
    return;
  }
  /* start from what the server has: another device, or Claude, may have
     changed the pantry or settled some of this already */
  try {
    if (!navigator.onLine) throw new Error('offline');
    for (let i = 0; i < 3 && planIsDirty(); i++) await planPush();   // again if you tapped meanwhile
    if (planIsDirty()) throw new Error('plan not sent');
    await Promise.all([refresh('pantry_items'), refresh('user_preferences')]);
    planReconcile();
  } catch {
    pantrySync.msg = 'offline — pantry updates will apply when you reconnect';
    return;                              // daysAsked is kept for the next run
  }
  const st = { error: null, stop: false };
  resolvePending();
  await settleBacks(st);
  /* shopping first: what was bought has to be in before cooking takes it out */
  for (const [dk, got] of daysAsked)
    await settleList(() => dayOwed(dk, got), (id, total, level) => {
      markApplied(dk, id, total, level);
      if (level && !got(id)) tickDayStock(dk, id, false);      // unticked meanwhile
    }, st, (id, level) => planNoteStock(dk, false, id, level));
  for (const ws of weeksWithTicks())
    await settleList(() => weekShoppingFor(ws), (id, total, level) => markWeekApplied(ws, id, total, level), st,
      (id, level) => planNoteStock(ws, true, id, level));
  if (!st.error) await settleCooked(st);
  /* a day asked for during this run may have items it never saw */
  if (!st.error && !again) daysAsked.clear();
  pantrySync.msg = st.error ? `pantry not fully updated yet: ${st.error.message}` : '';
}

let running = null, again = false;
/* dk and isShopChecked: a day whose own Shopping list should settle too */
export function drainPantry(dk, isShopChecked){
  if (dk) daysAsked.set(dk, isShopChecked);
  if (running){ again = true; return running; }
  running = (async () => {
    const before = pantrySync.msg, owed = anythingOwed();
    do { again = false; await run(); } while (again);
    if (!owed && before === pantrySync.msg) return;
    const y = window.scrollY;
    S.onChange();
    window.scrollTo(0, y);
  })().finally(() => { running = null; });
  return running;
}

window.addEventListener('online', () => drainPantry());
