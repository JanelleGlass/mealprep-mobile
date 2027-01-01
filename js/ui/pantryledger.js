/* Writes what the plan still owes the pantry: ticked shopping goes in, cooked
   recipes come out. What is owed is worked out in shopping.js and recorded in
   the plan blob (cookplan.js), so a tap while offline is just a debt that
   settles here on the next connection.

   One run at a time: two overlapping runs would both read an item as unsettled
   and write it twice. */
import { S, cached, refresh, upsertRow } from '../store.js';
import { ingredientById } from './common.js';
import { r4 } from '../shopping.js';
import { shoppingFor, markApplied, weekShoppingFor, markWeekApplied, weeksWithTicks,
         planCookDebts, previewDebt, planSettleDebt, planIsDirty, planPush, planReconcile } from './cookplan.js';

/* inline note for the lists, '' when there's nothing to say */
export const pantrySync = { msg: '' };

const rowFor = id => (cached('pantry_items') || []).find(p => p.ingredient_id === id);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-4;

/* A write can land and its reply get lost (one bar of signal in the shop). The
   quantities each cook write goes from and to are noted first, so a retry that
   finds the pantry already there records it instead of subtracting again. */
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

/* ticked items in one list; list() is re-read per item because each write
   changes what the pantry has */
async function settleList(list, mark, st){
  for (const id of list().filter(x => x.due).map(x => x.ingredient_id)){
    if (st.stop) return;
    const x = list().find(i => i.ingredient_id === id);
    if (!x?.due) continue;
    try {
      const seen = x.stock ? await write(id, { stock_level: 'have' })
        : x.add > 0 ? await write(id, { quantity: r4(x.have + x.add) }) : true;
      mark(id, x.total);
      if (!seen) lost(st);
    } catch (err) { st.error = err; }
  }
}

async function settleCooked(st){
  for (const debt of planCookDebts()){
    if (st.stop) return;
    const ing = ingredientById(debt.ingredient_id), row = rowFor(debt.ingredient_id);
    const tag = `${debt.dk}|${debt.key}|${debt.ingredient_id}|${debt.kind}`;
    const was = pending()[tag];
    try {
      if (was && row && near(row.quantity, was.to)) planSettleDebt(debt, was.took);
      else {
        const { to, took } = previewDebt(debt, ing, row);
        const from = Number(row?.quantity) || 0;
        if (!near(from, to)){
          setPending(tag, { to, took });
          if (!(await write(debt.ingredient_id, { quantity: to }))) lost(st);
        }
        planSettleDebt(debt, took);
      }
      if (was || pending()[tag]) setPending(tag, null);
    } catch (err) { st.error = err; }
  }
}

const daysAsked = new Map();             // day key -> isShopChecked for that day's list
const anythingOwed = () => planCookDebts().length > 0
  || weeksWithTicks().some(ws => weekShoppingFor(ws).some(x => x.due))
  || [...daysAsked].some(([dk, got]) => shoppingFor(dk, got).some(x => x.due));

async function run(){
  if (!anythingOwed()){ daysAsked.clear(); return; }
  /* start from what the server has: another device, or Claude, may have
     changed the pantry or settled some of this already */
  try {
    if (!navigator.onLine) throw new Error('offline');
    if (planIsDirty()) await planPush();
    await Promise.all([refresh('pantry_items'), refresh('user_preferences')]);
    planReconcile();
  } catch {
    pantrySync.msg = 'offline — pantry updates will apply when you reconnect';
    return;                              // daysAsked is kept for the next run
  }
  const st = { error: null, stop: false };
  /* shopping first: what was bought has to be in before cooking takes it out */
  for (const [dk, got] of daysAsked)
    await settleList(() => shoppingFor(dk, got), (id, total) => markApplied(dk, id, total), st);
  for (const ws of weeksWithTicks())
    await settleList(() => weekShoppingFor(ws), (id, total) => markWeekApplied(ws, id, total), st);
  if (!st.error) await settleCooked(st);
  if (!st.error) daysAsked.clear();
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
