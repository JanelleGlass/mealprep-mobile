/* Shopping and cooking arithmetic: what a day or a week needs, what the pantry
   covers, and what a tick or a "mark cooked" still owes the pantry. Pure — no
   imports, no DB — so it can be tested in Node. cookplan.js feeds it the plan
   blob and the cached tables; ui/pantryledger.js writes the results.

   Quantities need no unit conversion: recipe_ingredients, meal_ingredients and
   pantry_items are all expressed in ingredients.unit.

   A "unit" here is one thing that gets cooked:
     { dk, key, scale, lines: [{ ingredient_id, quantity }] }
   a cook-day recipe (key 'cook:12', scale = batches) or a planned meal (key
   'meal:55', scale = meal servings / recipe servings; ad-hoc meals are 1). */

const EPS = 1e-6;
/* how far a total may drift (from stored, rounded amounts) before a tick made
   against it stops holding */
export const TOL = 1e-3;
/* keeps float dust out of stored quantities */
export const r4 = n => Math.round(n * 1e4) / 1e4;
const r2 = n => Math.round(n * 100) / 100;
/* what a list shows; a real need never rounds away to 0 */
const shown = n => r2(n) || r4(n);

/* ---------- staples ---------- */
/* Sections whose ingredients are have/low/out unless one says otherwise */
export const STOCK_CATEGORIES = ['Spices & Seasonings', 'Sauces & Oils', 'Baking'];
export const STOCK_LEVELS = ['have', 'low', 'out'];
export const defaultTracking = category => STOCK_CATEGORIES.includes(category) ? 'stock' : 'count';
export const trackingOf = ing =>
  ing.tracking === 'stock' || ing.tracking === 'count' ? ing.tracking : defaultTracking(ing.category);
export const stockLevel = row => STOCK_LEVELS.includes(row?.stock_level) ? row.stock_level
  : Number(row?.quantity) > 0 ? 'have' : 'out';

/* ---------- units ---------- */
const COOK_SLOTS = ['cook', 'prep'];
/* how long a cook-day recipe keeps feeding planned meals, in days after it */
export const LEFTOVER_DAYS = 6;

const dayNo = dk => Math.round(Date.parse(dk + 'T00:00:00Z') / 86400000);
const keyOf = n => new Date(n * 86400000).toISOString().slice(0, 10);
export const weekDays = ws => Array.from({ length: 7 }, (_, i) => keyOf(dayNo(ws) + i));

export function cookUnits(plan, dk, recipeById){
  const out = [];
  for (const slot of COOK_SLOTS){
    for (const e of (Array.isArray(plan[dk]?.[slot]) ? plan[dk][slot] : [])){
      const r = recipeById(+e.r);
      if (!r) continue;                          // deleted (or not yet synced) recipe
      out.push({ dk, key: `${slot}:${+e.r}`, scale: Number(e.m) || 1, lines: r.ingredients || [] });
    }
  }
  return out;
}

/* Same scaling as computeForMeal: servings scale a recipe, and an ad-hoc
   meal's ingredients count as written. */
export function mealUnit(meal, recipeById){
  const dk = (meal.date || '').slice(0, 10), key = `meal:${meal.id}`;
  const r = meal.recipe_id != null ? recipeById(meal.recipe_id) : null;
  if (r?.ingredients?.length){
    const makes = Number(r.servings) > 0 ? Number(r.servings) : 1;
    const eats = Number(meal.servings) > 0 ? Number(meal.servings) : 1;
    return { dk, key, r: r.id, scale: eats / makes, lines: r.ingredients };
  }
  return { dk, key, scale: 1, lines: meal.ingredients || [] };
}

/* The cook day a planned meal is fed from, or null. Its ingredients are that
   cook day's batches, so the meal must not be shopped for, or subtracted,
   again. Crosses week boundaries: Friday's cook feeds next week's lunches. */
export function cookedOn(meal, plan){
  if (meal.recipe_id == null) return null;
  const n = dayNo((meal.date || '').slice(0, 10));
  for (let back = 0; back <= LEFTOVER_DAYS; back++){
    const dk = keyOf(n - back);
    if (COOK_SLOTS.some(s => Array.isArray(plan[dk]?.[s]) && plan[dk][s].some(e => +e.r === +meal.recipe_id))) return dk;
  }
  return null;
}

/* Cooked, then deleted from the plan. What they used is gone from the pantry
   but was bought for this list, so they still count toward its totals:
   otherwise a new meal of the same size would pass for already bought. */
function removedUnits(plan, dk, units){
  const live = new Set(units.filter(u => u.dk === dk).map(u => u.key));
  return Object.entries(plan[dk]?.cooked || {})
    .filter(([key, c]) => c.on && Number(c.m) > 0 && !live.has(key))
    .map(([key, c]) => ({ dk, key, scale: c.m,
      lines: Object.entries(c.need).map(([id, q]) => ({ ingredient_id: +id, quantity: q / c.m })) }));
}

/* everything one cook day's own list needs */
export function dayUnits(plan, dk, recipeById){
  const units = cookUnits(plan, dk, recipeById);
  return units.concat(removedUnits(plan, dk, units).filter(u => !u.key.startsWith('meal:')));
}

/* everything one week needs bought, each ingredient counted once */
export function weekUnits(plan, ws, meals, recipeById){
  const days = weekDays(ws), inWeek = new Set(days);
  const units = days.flatMap(dk => cookUnits(plan, dk, recipeById)).concat(
    meals.filter(m => inWeek.has((m.date || '').slice(0, 10)) && !cookedOn(m, plan))
      .map(m => mealUnit(m, recipeById)));
  return units.concat(days.flatMap(dk => removedUnits(plan, dk, units)));
}

/* ---------- the list ---------- */
/* total: everything the units need. left: the same, less what "mark cooked" has
   already taken out of the pantry — that part isn't needed from it any more. */
function tally(units, plan){
  const sum = new Map();
  for (const u of units){
    const c = plan[u.dk]?.cooked?.[u.key];
    for (const l of u.lines){
      const q = Number(l.quantity) || 0;
      const t = sum.get(l.ingredient_id) || { total: 0, left: 0 };
      const gone = c?.took?.[l.ingredient_id] !== undefined ? Math.min(Number(c.m) || 0, u.scale) : 0;
      t.total += q * u.scale;
      t.left += q * (u.scale - gone);
      sum.set(l.ingredient_id, t);
    }
  }
  return sum;
}

/* One row per ingredient, including what ticking it still owes the pantry, so
   what's displayed and what's written can never disagree.
     tick(id, total)  is it ticked?
     credit(id)       the total already settled with the pantry, or undefined
     back(id)         the level an unticked staple is going back to, if any
     add              how much to add now. Only what's missing: never more than
                      the unsettled part, never past what was still needed
                      when it was ticked (so a write that landed without a
                      reply isn't repeated).
     bought(id, total) how much of the total has been ticked. Less than all of it
                      once the list needs more than it did then: the item is
                      back unticked, but what was bought still goes in.
     due              bought and not settled yet (add can be 0 when covered) */
export function shoppingItems({ units, plan, ingredientById, pantry, tick, credit, back = () => undefined,
    bought = (id, total) => tick(id, total) ? total : 0 }){
  const out = [];
  for (const [ingredient_id, sum] of tally(units, plan)){
    const ing = ingredientById(ingredient_id);
    if (!ing) continue;                          // deleted ingredient
    const total = r4(sum.total), left = r4(sum.left);
    if (total <= EPS) continue;
    const row = pantry.find(p => p.ingredient_id === ingredient_id);
    const have = Number(row?.quantity) || 0;
    const got = !!tick(ingredient_id, total);
    if (!got && left <= EPS) continue;           // all cooked
    const settled = credit(ingredient_id);
    const paid = Number(settled) || 0, inCart = r4(Math.min(bought(ingredient_id, total), total));
    const due = inCart > paid + TOL;
    const item = { ingredient_id, name: ing.name, unit: ing.unit, total, have, got, due, bought: inCart,
      need: shown(got ? total : left) };
    if (trackingOf(ing) === 'stock'){
      const level = back(ingredient_id) ?? stockLevel(row);
      if (!got && level === 'have') continue;
      out.push({ ...item, stock: level, optional: level === 'low', covered: false, add: 0 });
    } else {
      out.push({ ...item, stock: null, optional: false, covered: have >= left - 0.005,
        add: due ? r4(Math.max(0, Math.min(inCart - paid, inCart - (total - left) - have))) : 0 });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* ---------- ticked staples ----------
   Ticking a staple sets it to 'have'. The level it had is kept in `was`, so
   unticking can put it back; `back` is that, until the pantry has been told.
   h is whatever holds the list's ledger: a cook day, or a week. */
export function noteStockTick(h, id, level){
  if (level !== 'have') (h.was ??= {})[id] = level;
}
export function untickStock(h, id){
  (h.applied ??= {})[id] = 0;            // ticking it again may set it again
  if (h.was?.[id] === undefined) return;
  (h.back ??= {})[id] = h.was[id];
  delete h.was[id];
}
export function retickStock(h, id){
  if (h.back?.[id] === undefined) return;
  (h.was ??= {})[id] = h.back[id];
  delete h.back[id];
}
/* every level still to be put back */
export function stockBacks(plan){
  return Object.entries(plan).flatMap(([dk, day]) => [[day, false], [day.week, true]].flatMap(([h, week]) =>
    Object.entries(h?.back || {}).map(([id, level]) => ({ dk, week, ingredient_id: +id, level }))));
}
export function settleBack(plan, { dk, week, ingredient_id }){
  const h = week ? plan[dk]?.week : plan[dk];
  if (!h?.back) return;
  delete h.back[ingredient_id];
  if (!Object.keys(h.back).length) delete h.back;
  dropIfEmpty(plan, dk);
}

/* ---------- cooked ledger ----------
   plan[dk].cooked[key] = { on, m, r?, need: {id: qty}, took: {id: qty}, next? }
   m is the unit's scale and r a planned meal's recipe.
   `on` is what you asked for, `took` is what has really left the pantry. They
   differ while offline; cookDebts() is the difference. Each ingredient is
   settled at most once, and undo returns exactly what was taken.
   `next` ({ m, r, need }) is a cooked meal that was changed afterwards: what was
   taken goes back first, then the new amounts come out. */
const empty = o => !Object.keys(o || {}).length;

export function setCooked(plan, unit, on){
  const was = plan[unit.dk]?.cooked?.[unit.key];
  if (!on){
    /* kept even when nothing was taken yet: a write may be on its way right
       now, and has to find its entry to be given back. sweepUndone() clears it */
    if (was){ was.on = false; delete was.next; }
    return;
  }
  const need = needOf(unit), uses = { m: unit.scale, need };
  if (unit.r !== undefined) uses.r = unit.r;
  const all = ((plan[unit.dk] ??= {}).cooked ??= {});
  if (!was || empty(was.took)) all[unit.key] = { on: true, ...uses, took: {} };
  else if (sameNeed(was.need, need)){ Object.assign(was, uses, { on: true }); delete was.next; }
  else { was.on = false; was.next = uses; }
}
function needOf(unit){
  const need = {};
  for (const l of unit.lines)
    need[l.ingredient_id] = r4((need[l.ingredient_id] || 0) + (Number(l.quantity) || 0) * unit.scale);
  return need;
}
/* Is this unit marked cooked with something other than it uses now? A changed
   recipe or serving count says so; a recipe edited since it was cooked
   doesn't. One with no ingredients (its recipe was deleted) never does. */
export function cookedDiffers(plan, unit){
  if (!isCooked(plan, unit.dk, unit.key) || !unit.lines.length) return false;
  const c = plan[unit.dk].cooked[unit.key], uses = c.next || c, need = needOf(unit);
  if (unit.r === undefined) return !sameNeed(uses.need, need);
  const sameRecipe = uses.r !== undefined ? uses.r === unit.r
    : Object.keys(need).every(id => id in uses.need) && Object.keys(uses.need).every(id => id in need);
  return !sameRecipe || Math.abs(uses.m - unit.scale) > EPS;
}
const sameNeed = (a, b) => Object.keys(a).length === Object.keys(b).length
  && Object.keys(a).every(k => Math.abs(a[k] - b[k]) < EPS);

function dropEntry(plan, dk, key){
  delete plan[dk].cooked[key];
  if (empty(plan[dk].cooked)) delete plan[dk].cooked;
  dropIfEmpty(plan, dk);
}
const undone = c => !c.on && !c.next && empty(c.took);

/* forget entries that were undone with nothing left to give back. Only safe
   when no pantry write is in flight or unaccounted for. */
export function sweepUndone(plan){
  let changed = false;
  for (const [dk, day] of Object.entries(plan))
    for (const [key, c] of Object.entries(day.cooked || {}))
      if (undone(c)){ dropEntry(plan, dk, key); changed = true; }
  return changed;
}

export const isCooked = (plan, dk, key) => {
  const c = plan[dk]?.cooked?.[key];
  return !!c && (!!c.on || !!c.next);
};

/* what still has to be taken out ('take') or put back ('give') */
export function cookDebts(plan){
  const out = [];
  for (const [dk, day] of Object.entries(plan)){
    for (const [key, c] of Object.entries(day.cooked || {})){
      if (c.on){
        for (const [id, qty] of Object.entries(c.need))
          if (c.took[id] === undefined) out.push({ dk, key, kind: 'take', ingredient_id: +id, qty });
      } else {
        for (const [id, qty] of Object.entries(c.took))
          out.push({ dk, key, kind: 'give', ingredient_id: +id, qty });
      }
    }
  }
  return out;
}

/* The pantry quantity a debt leads to, and what the ledger should record.
   Never below 0: cooking with more than the pantry knew about takes what's
   there, and undo gives back only that. Stock items aren't counted. */
export function settleDebt(debt, ing, row){
  const have = Number(row?.quantity) || 0;
  if (debt.kind === 'give') return { to: ing ? r4(have + debt.qty) : have, took: undefined };
  const take = !ing || trackingOf(ing) === 'stock' ? 0 : r4(Math.min(Math.max(have, 0), debt.qty));
  return { to: r4(have - take), took: take };
}

/* The plan may have changed while the write was on its way: undone, edited, or
   the entry dropped by another device. What left the pantry is recorded all
   the same, so it can be given back. */
export function recordTook(plan, debt, took){
  const { dk, key, ingredient_id: id, qty } = debt;
  const c = plan[dk]?.cooked?.[key];
  if (!c){
    if (took) ((plan[dk] ??= {}).cooked ??= {})[key] = { on: false, m: 0, need: {}, took: { [id]: took } };
    return;
  }
  if (took !== undefined){
    c.took[id] = took;
    if (qty === undefined || Math.abs(c.need[id] - qty) < EPS) return;
    /* edited while this was on its way: what was taken was for the old need */
    if (c.on){
      c.next = { m: c.m, need: c.need, ...(c.r !== undefined && { r: c.r }) };
      c.on = false;
    }
    c.need = { ...c.need, [id]: qty };
    return;
  }
  delete c.took[id];
  if (c.on || !empty(c.took)) return;
  if (c.next) plan[dk].cooked[key] = { on: true, ...c.next, took: {} };
  else dropEntry(plan, dk, key);
}

/* ---------- two devices ----------
   Three-way merge of the plan: base is what both last agreed on. Whatever only
   one side changed is kept; where both changed the same thing, mine wins. */
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => a === b || (isObj(a) && isObj(b)
  ? Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => same(a[k], b[k]))
  : Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i])));

const keysOf = (...os) => new Set(os.flatMap(o => Object.keys(o || {})));
function mergeMap(base, mine, theirs, each){
  const out = {};
  for (const k of keysOf(theirs, mine)){
    const v = each(base?.[k], mine?.[k], theirs?.[k], k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
const pick = (b, m, t) => same(m, b) ? t : m;

/* One cooked entry. A side that dropped it had given back everything the base
   knew was taken, so only what the other side took since is still owed back. */
function mergeCooked(b, m, t){
  if (same(m, t) || same(t, b)) return m;
  if (same(m, b)) return t;
  if (!m || !t){
    const c = m || t;
    if (!b) return c;
    const took = Object.fromEntries(Object.entries(c.took || {}).filter(([id]) => b.took?.[id] === undefined));
    return empty(took) ? undefined : { on: false, m: c.m, need: c.need, took };
  }
  const shape = c => c && { on: c.on, m: c.m, r: c.r, need: c.need, next: c.next };
  const s = same(shape(m), shape(b)) ? t : m;
  const out = { on: s.on, m: s.m, need: s.need, took: mergeMap(b?.took, m.took, t.took, pick) };
  if (s.r !== undefined) out.r = s.r;
  if (s.next) out.next = s.next;
  return out;
}

/* recipes on a cook day, matched by recipe */
function mergeList(b, m, t){
  const by = xs => Object.fromEntries((xs || []).map(e => [+e.r, e]));
  const out = mergeMap(by(b), by(m), by(t), pick);
  const order = [...(t || []), ...(m || [])].map(e => +e.r);
  return [...new Set(order)].filter(r => out[r]).map(r => out[r]);
}

const mergeDeep = (b, m, t) => {
  if (!isObj(m) && !isObj(t)) return pick(b, m, t);
  const out = mergeMap(b, m, t, mergeDeep);
  return empty(out) ? undefined : out;
};

export function mergePlan(base, mine, theirs){
  const out = mergeMap(base, mine, theirs, (b, m, t) => mergeMap(b, m, t, (bv, mv, tv, k) => {
    if (COOK_SLOTS.includes(k)) return mergeList(bv, mv, tv);
    if (k === 'cooked'){
      const c = mergeMap(bv, mv, tv, mergeCooked);
      return empty(c) ? undefined : c;
    }
    return mergeDeep(bv, mv, tv);
  }));
  for (const dk of Object.keys(out)) dropIfEmpty(out, dk);
  return structuredClone(out);           // shares nothing with the copies it came from
}

/* forget a day once nothing hangs off it */
export function dropIfEmpty(plan, dk){
  const d = plan[dk];
  if (d && !d.cook?.length && !d.prep?.length && !Object.keys(d.applied || {}).length
      && !Object.keys(d.cooked || {}).length && !Object.keys(d.back || {}).length && !d.week) delete plan[dk];
}

/* The week list in shopping order: what to buy (ticked ones stay put), then
   staples running low, then what the pantry already covers. */
export function splitShopping(items){
  const out = { buy: [], low: [], have: [] };
  for (const x of items) out[x.got ? 'buy' : x.covered ? 'have' : x.optional ? 'low' : 'buy'].push(x);
  return out;
}
