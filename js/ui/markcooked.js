/* "mark cooked" for a planned meal, with its questions. Shared by the Plan tab
   and cook mode; the ledger itself is in cookplan.js / shopping.js. */
import { cached } from '../store.js';
import { MEAL_TYPES, recipeById } from './common.js';
import { askBatch, askUndoBatch } from './pickers.js';
import { cooked, markMealCooked, batchOffer, markBatchCooked, cookedTogether, undoWholeBatch } from './cookplan.js';

export const mealKey = m => `meal:${m.id}`;

/* a batch reaches less than a week, so a weekday is enough */
const weekday = dk => new Date(dk + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short' });
const eats = m => Number(m.servings) > 0 ? Number(m.servings) : 1;
const batchLabels = meals => meals.map(m => {
  const dk = m.date.slice(0, 10), twice = meals.filter(x => x.date.slice(0, 10) === dk).length > 1;
  return { label: weekday(dk) + (twice ? ' ' + MEAL_TYPES[m.meal_type] : ''), servings: eats(m) };
});

/* Marks the meal cooked, or undoes it. Resolves true when something changed:
   the caller redraws either way, and then lets the pantry settle. */
export async function toggleMealCooked(mealId){
  const find = () => (cached('meals') || []).find(m => m.id === mealId);
  const asked = find();
  if (!asked) return false;
  const dk = (asked.date || '').slice(0, 10), key = mealKey(asked), on = !cooked(dk, key);
  const offer = on ? batchOffer(asked) : null, mates = on ? [] : cookedTogether(dk, key);
  const say = offer ? await askBatch(asked.title, batchLabels(offer), Number(recipeById(asked.recipe_id)?.servings) || 1)
    : mates.length ? await askUndoBatch(asked.title, [...new Set(mates)].map(d => { const n = mates.filter(x => x === d).length; return weekday(d) + (n > 1 ? ` ×${n}` : ''); }).join(', ')) : 'one';
  /* another device may have got here while the question was open */
  const meal = find(), same = xs => JSON.stringify((xs || []).map(m => [m.id, eats(m)]));
  if (say === null || !meal || cooked(dk, key) === on || (offer && say !== 'one' && same(batchOffer(meal)) !== same(offer))) return false;
  if (say === 'one') markMealCooked(meal, on);
  else if (on) markBatchCooked(offer, say);
  else undoWholeBatch(dk, key);
  return true;
}
