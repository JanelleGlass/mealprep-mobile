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
    return { dk, key, scale: eats / makes, lines: r.ingredients };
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

/* everything one week needs bought, each ingredient counted once */
export function weekUnits(plan, ws, meals, recipeById){
  const days = weekDays(ws), inWeek = new Set(days);
  return days.flatMap(dk => cookUnits(plan, dk, recipeById)).concat(
    meals.filter(m => inWeek.has((m.date || '').slice(0, 10)) && !cookedOn(m, plan))
      .map(m => mealUnit(m, recipeById)));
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
     add              how much to add now. Only what's missing: never more than
                      the unsettled part, never past what's still needed.
     due              ticked and not settled yet (add can be 0 when covered) */
export function shoppingItems({ units, plan, ingredientById, pantry, tick, credit }){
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
    const due = got && !(settled >= total - EPS);
    const item = { ingredient_id, name: ing.name, unit: ing.unit, total, have, got, due,
      need: shown(got ? total : left) };
    if (trackingOf(ing) === 'stock'){
      const level = stockLevel(row);
      if (!got && level === 'have') continue;
      out.push({ ...item, stock: level, optional: level === 'low', covered: false, add: 0 });
    } else {
      out.push({ ...item, stock: null, optional: false, covered: have >= left - 0.005,
        add: due ? r4(Math.max(0, Math.min(total - (Number(settled) || 0), left - have))) : 0 });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* ---------- cooked ledger ----------
   plan[dk].cooked[key] = { on, m, need: {id: qty}, took: {id: qty} }
   `on` is what you asked for, `took` is what has really left the pantry. They
   differ while offline; cookDebts() is the difference. Each ingredient is
   settled at most once, and undo returns exactly what was taken. */
export function setCooked(plan, unit, on){
  const day = plan[unit.dk] || (plan[unit.dk] = {});
  const all = day.cooked || (day.cooked = {});
  const c = all[unit.key];
  if (on){
    if (c){ c.on = true; return; }
    const need = {};
    for (const l of unit.lines)
      need[l.ingredient_id] = r4((need[l.ingredient_id] || 0) + (Number(l.quantity) || 0) * unit.scale);
    all[unit.key] = { on: true, m: unit.scale, need, took: {} };
  } else if (c){
    c.on = false;
    dropIfUndone(plan, unit.dk, unit.key);
  }
}

function dropIfUndone(plan, dk, key){
  const c = plan[dk]?.cooked?.[key];
  if (!c || c.on || Object.keys(c.took).length) return;
  delete plan[dk].cooked[key];
  if (!Object.keys(plan[dk].cooked).length) delete plan[dk].cooked;
  dropIfEmpty(plan, dk);
}

export const isCooked = (plan, dk, key) => !!plan[dk]?.cooked?.[key]?.on;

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

export function recordTook(plan, debt, took){
  const c = plan[debt.dk]?.cooked?.[debt.key];
  if (!c) return;
  if (took === undefined) delete c.took[debt.ingredient_id];
  else c.took[debt.ingredient_id] = took;
  dropIfUndone(plan, debt.dk, debt.key);
}

/* forget a day once nothing hangs off it */
export function dropIfEmpty(plan, dk){
  const d = plan[dk];
  if (d && !d.cook?.length && !d.prep?.length && !Object.keys(d.applied || {}).length
      && !Object.keys(d.cooked || {}).length && !d.week) delete plan[dk];
}

/* The week list in shopping order: what to buy (ticked ones stay put), then
   staples running low, then what the pantry already covers. */
export function splitShopping(items){
  const out = { buy: [], low: [], have: [] };
  for (const x of items) out[x.got ? 'buy' : x.covered ? 'have' : x.optional ? 'low' : 'buy'].push(x);
  return out;
}
