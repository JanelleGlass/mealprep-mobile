/* Cook plan: which recipes you're cooking on a given Friday (Sabbath cook) or
   Monday (meal prep), plus the shopping list those recipes imply.

   Stored as one JSON blob synced through user_preferences, keyed by date:

     { "2026-08-07": { cook:    [{ r: 12, m: 2 }],     // recipe id, batches
                       prep:    [],
                       applied: { "5": 3 },            // ingredient id -> total
                                                       // settled with the pantry
                       cooked:  { "cook:12": … },      // see shopping.js
                       week:    { got, applied } } }   // Sundays: the week list

   'applied' and 'cooked' are ledgers, not caches. They are what makes ticking a
   shopping item or marking a recipe cooked idempotent (doing it again changes
   nothing), and offline-tolerant (the debt survives until you reconnect —
   pantryledger.js settles it).

   Quantities need no unit conversion: recipe_ingredients.quantity and
   pantry_items.quantity are both expressed in ingredients.unit — the same
   contract buildRecipeCalc relies on. Don't "fix" this by converting. */
import { cached } from '../store.js';
import { createSyncedBlob } from '../syncblob.js';
import { dateKey, startOfDay, startOfWeek, ingredientById, recipeById } from './common.js';
import { shoppingItems, cookUnits, dayUnits, mealUnit, weekUnits, weekDays, cookedOn, setCooked, setMealCooked, isCooked,
         batchMeals, batchDays, cookBatch, undoBatch, releaseExtras, cookedDiffers,
         cookDebts, settleDebt, recordTook, sweepUndone, dropIfEmpty, mergePlan, TOL,
         noteStockTick, untickStock, retickStock, stockBacks, settleBack } from '../shopping.js';

const plan = createSyncedBlob({
  prefKey: 'CookPlan', localKey: 'cookplan.data', dirtyKey: 'cookplan.dirty', merge: mergePlan,
});

export const SLOTS = { cook: { dow: 5, label: 'cook for Sabbath' },
                       prep: { dow: 1, label: 'meal prep' } };

/* ---------- dates ---------- */
/* The next date with this day-of-week. A delta of 0 means today counts, so on a
   Friday "add to Friday" lands on today rather than a week out. */
export function nextDowDate(dow, from = new Date()){
  const d = startOfDay(from);
  d.setDate(d.getDate() + ((dow - d.getDay() + 7) % 7));
  return d;
}
export const nextCookDate = () => nextDowDate(SLOTS.cook.dow);
export const nextPrepDate = () => nextDowDate(SLOTS.prep.dow);

/* ---------- read ---------- */
export function entriesFor(dk, slot){
  const day = plan.get()[dk];
  return (day && Array.isArray(day[slot])) ? day[slot] : [];
}

/* every day this recipe is assigned to, soonest first */
export function assignedSummary(recipeId){
  const out = [];
  for (const [dk, day] of Object.entries(plan.get())){
    for (const slot of Object.keys(SLOTS)){
      const e = (day[slot] || []).find(x => +x.r === recipeId);
      if (e) out.push({ dk, slot, m: Number(e.m) || 1 });
    }
  }
  return out.sort((a, b) => a.dk.localeCompare(b.dk));
}

/* ---------- write ---------- */
export function assignRecipe(dk, slot, recipeId, batches){
  const m = Math.max(0.5, Number(batches) || 1);
  const day = plan.get()[dk] || (plan.get()[dk] = {});
  const list = day[slot] || (day[slot] = []);
  /* dedupe by recipe: a second add tops up the batch count. Two entries would
     render two rows sharing one data-check id, which checks both at once. */
  const existing = list.find(x => +x.r === recipeId);
  if (existing) existing.m = (Number(existing.m) || 1) + m;
  else list.push({ r: recipeId, m });
  plan.save();
  return existing ? existing.m : m;
}

export function removeRecipe(dk, slot, recipeId){
  const day = plan.get()[dk];
  if (!day || !Array.isArray(day[slot])) return;
  day[slot] = day[slot].filter(x => +x.r !== recipeId);
  dropIfEmpty(plan.get(), dk);
  plan.save();
}

/* drop plan entries older than `days` so the blob can't grow without bound */
export function prunePlan(days = 60){
  const cutoff = startOfDay(new Date());
  cutoff.setDate(cutoff.getDate() - days);
  const key = dateKey(cutoff);
  const data = plan.get();
  let changed = false;
  for (const dk of Object.keys(data)) if (dk < key){ delete data[dk]; changed = true; }
  if (changed) plan.save();
}

/* ---------- shopping ----------
   Every quantity comes from shoppingItems() in shopping.js; these only choose
   which recipes and meals go in and which ledger the result settles against.

   A week with planned meals has one list, on the Plan tab, covering its cook
   days too; the cook days' own lists then stand down. */
const mealRows = () => cached('meals') || [];
const pantryRows = () => cached('pantry_items') || [];
export const weekKeyOf = dk => dateKey(startOfWeek(new Date(dk + 'T00:00:00')));
export function weekIsPlanned(ws){
  const days = new Set(weekDays(ws));
  return mealRows().some(m => days.has((m.date || '').slice(0, 10)));
}

/* isShopChecked(ingredientId) -> bool, supplied by the routines log */
export function shoppingFor(dk, isShopChecked = () => false){
  return weekIsPlanned(weekKeyOf(dk)) ? [] : dayItems(dk, isShopChecked);
}
/* what that list still owes the pantry. Also once the week has been planned and
   its own list took over, for whatever was ticked before that */
export function dayOwed(dk, isShopChecked){
  const ws = weekKeyOf(dk), planned = weekIsPlanned(ws), got = plan.get()[ws]?.week?.got || {};
  return dayItems(dk, isShopChecked).filter(x => x.due && !(planned && got[x.ingredient_id] !== undefined));
}
function dayItems(dk, isShopChecked){
  const data = plan.get();
  if (!data[dk]) return [];
  return shoppingItems({ units: dayUnits(data, dk, recipeById), plan: data, ingredientById,
    pantry: pantryRows(), tick: isShopChecked, credit: id => data[dk].applied?.[id],
    back: id => data[dk].back?.[id] });
}

/* week ticks live in the plan blob, under the week's Sunday:
     week: { got: { id: total when ticked | false }, applied: { id: total } }
   A tick holds for the total it was made against, so planning another meal
   that needs more brings the item back unticked. */
export function weekShoppingFor(ws){
  const data = plan.get(), week = data[ws]?.week || {};
  /* ticked on a cook day's list before this week had planned meals */
  const carried = id => {
    const xs = weekDays(ws).map(dk => data[dk]?.applied?.[id]).filter(v => v !== undefined);
    return xs.length ? xs.reduce((a, b) => a + Number(b), 0) : undefined;
  };
  const credit = id => week.applied?.[id] ?? carried(id);
  return shoppingItems({ units: weekUnits(data, ws, mealRows(), recipeById), plan: data, ingredientById,
    pantry: pantryRows(), credit, back: id => week.back?.[id],
    bought: id => Number(week.got?.[id]) || 0,
    tick: (id, total) => Number(week.got?.[id] ?? credit(id) ?? 0) >= total - TOL && week.got?.[id] !== false });
}

function weekOf(ws){
  const data = plan.get();
  const day = data[ws] || (data[ws] = {});
  const week = day.week || (day.week = {});
  week.got ??= {};
  week.applied ??= {};
  return week;
}

export function tickWeekItem(ws, item){
  const week = weekOf(ws), id = item.ingredient_id;
  week.got[id] = item.got ? false : item.total;
  if (item.stock){
    if (item.got){
      /* ticked on a cook day's list before this week had planned meals */
      const day = weekDays(ws).map(dk => plan.get()[dk]).find(d => d?.was?.[id] !== undefined);
      if (day){ if (week.was?.[id] === undefined) noteStockTick(week, id, day.was[id]); delete day.was[id]; }
      untickStock(week, id);
    } else retickStock(week, id);
  }
  plan.save();
}

/* the same for a staple on a cook day's own list (the tick itself lives in the
   routines log) */
export function tickDayStock(dk, ingredientId, on){
  (on ? retickStock : untickStock)((plan.get()[dk] ??= {}), ingredientId);
  plan.save();
}

/* weeks on the plan that hold any ticks */
export const weeksWithTicks = () => Object.keys(plan.get()).filter(k => plan.get()[k].week);

/* ---------- pantry ledger ---------- */
/* level: for a staple, the one the tick replaced */
export function markApplied(dk, ingredientId, total, level){
  const day = plan.get()[dk] || (plan.get()[dk] = {});
  const applied = day.applied || (day.applied = {});
  applied[ingredientId] = total;
  if (level) noteStockTick(day, ingredientId, level);
  plan.save();
}
export function markWeekApplied(ws, ingredientId, total, level){
  const week = weekOf(ws);
  week.applied[ingredientId] = total;
  if (level){
    noteStockTick(week, ingredientId, level);
    if (week.got[ingredientId] === false) untickStock(week, ingredientId);   // unticked meanwhile
  }
  plan.save();
}

/* ---------- mark cooked ---------- */
export const cookKey = (slot, recipeId) => `${slot}:${recipeId}`;
export const cooked = (dk, key) => isCooked(plan.get(), dk, key);
/* the cook day a planned meal is eaten from, or null */
export const mealCookDay = meal => cookedOn(meal, plan.get());

export function markRecipeCooked(dk, key, on){
  const unit = cookUnits(plan.get(), dk, recipeById).find(u => u.key === key)
    || { dk, key, scale: 0, lines: [] };   // undo still works once the recipe is gone
  setCooked(plan.get(), unit, on);
  plan.save();
}
export function markMealCooked(meal, on){
  setMealCooked(plan.get(), mealUnit(meal, recipeById), on);
  plan.save();
}
/* the planned meals this one could be cooked together with, itself first, or null */
export const batchOffer = meal => batchMeals(meal, plan.get(), mealRows());
/* meals: from batchOffer. servings: how much was made */
export function markBatchCooked(meals, servings){
  cookBatch(plan.get(), meals, servings, recipeById);
  plan.save();
}
export const cookedTogether = (dk, key) => batchDays(plan.get(), dk, key);
export function undoWholeBatch(dk, key){
  undoBatch(plan.get(), dk, key);
  plan.save();
}

/* After a cooked meal was edited: if it now uses something else, the pantry
   gets the old amounts back and gives the new ones, unless a cook day already
   covers it. Compared with what was recorded, not with the meal as it was, so
   a save that failed halfway is caught up by the next one. */
export function recookMeal(meal){
  const unit = mealUnit(meal, recipeById);
  if (!cookedDiffers(plan.get(), unit)) return false;
  setMealCooked(plan.get(), unit, !mealCookDay(meal));
  plan.save();
  return true;
}

export const planCookDebts = () => cookDebts(plan.get());
export const previewDebt = settleDebt;
export function planSettleDebt(debt, took){
  recordTook(plan.get(), debt, took);
  plan.save();
}
export function planSweep(){ if (sweepUndone(plan.get())) plan.save(); }

/* remember the level a staple's tick is about to replace */
export function planNoteStock(dk, week, ingredientId, level){
  noteStockTick(week ? weekOf(dk) : (plan.get()[dk] ??= {}), ingredientId, level);
  plan.save();
}
export const planStockBacks = () => stockBacks(plan.get());
export function planSettleBack(b){
  settleBack(plan.get(), b);
  plan.save();
}

/* ---------- sync surface for routines.js ---------- */
export function planReconcile(){
  const changed = plan.reconcile();
  if (releaseExtras(plan.get())) plan.save();
  return changed;
}
export const planChangedRemotely = () => plan.changedRemotely();
export const planPush = () => plan.push();
export const planIsDirty = () => plan.isDirty();
