/* Plan tab: the week's shopping list, week view with per-slot planning, mark
   cooked, meal editor sheet (recipe-backed or ad-hoc), edit/delete of existing
   meals. */
import { cached, upsertRow, deleteRow, replaceChildren, refresh, S } from '../store.js';
import { computeForMeal } from '../nutrition.js';
import { esc, dateKey, isToday, addDays, startOfWeek, MEAL_TYPES, ingredientById,
         recipeById, openSheet, closeSheet, macroLine, collapsibleSection } from './common.js';
import { plannedMealHtml, bindPlannedButtons, mealsForDate } from './log.js';
import { pickIngredient, confirmDialog, askPutBack, askBatch, askUndoBatch } from './pickers.js';
import { shopText, pantryNote } from './shoplist.js';
import { splitShopping } from '../shopping.js';
import { drainPantry } from './pantryledger.js';
import { weekIsPlanned, weekShoppingFor, tickWeekItem, mealCookDay, cooked, markMealCooked, recookMeal,
         batchOffer, markBatchCooked, cookedTogether, undoWholeBatch,
         planReconcile, planIsDirty, planPush } from './cookplan.js';

export const planState = { weekStart: startOfWeek(new Date()), shopOpen: false, haveOpen: false };

/* on tab open: send any unsent plan edits, pull the latest, settle what's owed */
export async function planTabOpen(){
  renderPlan();
  try {
    if (planIsDirty()) await planPush();
    await Promise.all(['user_preferences', 'meals', 'pantry_items'].map(refresh));
  } catch { /* offline — local copy stands */ }
  if (document.getElementById('tab-plan').classList.contains('active')){
    const y = window.scrollY;
    S.onChange();
    window.scrollTo(0, y);
  }
  drainPantry();
}

/* Back in the app with this tab still showing: pick up what another device did
   while it was asleep. Waking fires both events, hence the guard. */
let waking = false;
async function planResume(){
  if (waking || !navigator.onLine || document.visibilityState !== 'visible'
      || !document.getElementById('tab-plan').classList.contains('active')) return;
  waking = true;
  try { await planTabOpen(); } finally { waking = false; }
}
document.addEventListener('visibilitychange', planResume);
window.addEventListener('focus', planResume);

/* jump here from a cook day, with the week's list open */
export function openPlanWeek(weekStart){
  planState.weekStart = weekStart;
  planState.shopOpen = true;
  document.querySelector('.tabBtn[data-tab="plan"]').click();
  window.scrollTo(0, 0);
}

const mealKey = m => `meal:${m.id}`;
const shortDay = dk => new Date(dk + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/* a batch reaches less than a week, so a weekday is enough */
const weekday = dk => new Date(dk + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short' });
const eats = m => Number(m.servings) > 0 ? Number(m.servings) : 1;
const batchLabels = meals => meals.map(m => {
  const dk = m.date.slice(0, 10), twice = meals.filter(x => x.date.slice(0, 10) === dk).length > 1;
  return { label: weekday(dk) + (twice ? ' ' + MEAL_TYPES[m.meal_type] : ''), servings: eats(m) };
});

/* under a recipe-backed meal: its "mark cooked", or the cook day it's eaten
   from — that day's batches already carry these ingredients */
function cookedFoot(m){
  const on = cooked((m.date || '').slice(0, 10), mealKey(m));
  if (!on){
    if (m.recipe_id == null || !recipeById(m.recipe_id)) return '';
    const from = mealCookDay(m);
    if (from) return `<div class="cSub">from the ${esc(shortDay(from))} cook</div>`;
  }
  return `<div class="quickRow cookedRow"><button type="button" class="quickChip${on ? ' on' : ''}" data-mealcooked="${m.id}" aria-pressed="${on}">${
    on ? `✓ cooked${cookedTogether((m.date || '').slice(0, 10), mealKey(m)).length ? ' in a batch' : ''} · undo` : 'mark cooked'}</button></div>`;
}

function weekShopHtml(ws){
  if (!weekIsPlanned(ws)) return '';
  const { buy, low, have } = splitShopping(weekShoppingFor(ws));
  const got = buy.filter(x => x.got).length;
  const row = x => {
    const { t, d, flag } = shopText(x);
    return `<button type="button" class="taskRow${x.got ? ' done' : ''}${flag ? ' ' + flag : ''}" data-shop="${x.ingredient_id}" aria-pressed="${x.got}">
        <span class="box"></span>
        <span class="tText"><span class="tTitle">${esc(t)}</span>${d ? `<span class="tDesc">${esc(d)}</span>` : ''}</span>
      </button>`;
  };
  return collapsibleSection('weekshop', 'Shopping this week', planState.shopOpen,
    `<div class="card taskList">${[...buy, ...low].map(row).join('')
      || '<div class="empty">Nothing to buy for this week</div>'}${pantryNote()}</div>${
      have.length ? collapsibleSection('weekhave', 'Already have', planState.haveOpen,
        `<div class="card taskList">${have.map(row).join('')}</div>`, { count: `${have.length}` }) : ''}`,
    { count: buy.length ? `${got} / ${buy.length}` : '✓' });
}

export function renderPlan(){
  planReconcile();
  const start = planState.weekStart, ws = dateKey(start);
  const end = addDays(start, 6);
  document.getElementById('planWeekLabel').textContent =
    start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' – ' +
    end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const root = document.getElementById('planDays');
  let html = weekShopHtml(ws);
  for (let i = 0; i < 7; i++){
    const d = addDays(start, i);
    const key = dateKey(d);
    const meals = mealsForDate(key);
    /* always all of them: a slot can hold several meals (curry + slaw) */
    const addBtns = MEAL_TYPES.map((t, ti) =>
      `<button class="quickChip" data-add="${key}|${ti}">+ ${t}</button>`).join('');
    html += `<div class="planDay">
      <div class="planDayHead">${d.toLocaleDateString(undefined, { weekday: 'long' })}<span class="sub">${key}${isToday(d) ? ' · today' : ''}</span></div>
      ${meals.map(m => plannedMealHtml(m, { editable: true, foot: cookedFoot(m) })).join('')}
      <div class="quickRow">${addBtns}</div>
    </div>`;
  }
  root.innerHTML = html;
  bindPlannedButtons(root, renderPlan);
  /* repaint without moving the page under the thumb */
  const redraw = () => { const y = window.scrollY; renderPlan(); window.scrollTo(0, y); };
  root.querySelector('[data-sec="weekshop"]')?.addEventListener('click', () => {
    planState.shopOpen = !planState.shopOpen;
    redraw();
  });
  root.querySelector('[data-sec="weekhave"]')?.addEventListener('click', () => {
    planState.haveOpen = !planState.haveOpen;
    redraw();
  });
  root.querySelectorAll('[data-shop]').forEach(b => b.addEventListener('click', () => {
    const item = weekShoppingFor(ws).find(x => x.ingredient_id === +b.getAttribute('data-shop'));
    if (!item) return;
    tickWeekItem(ws, item);
    redraw();
    drainPantry();
  }));
  root.querySelectorAll('[data-mealcooked]').forEach(b => b.addEventListener('click', async () => {
    const find = () => (cached('meals') || []).find(m => m.id === +b.getAttribute('data-mealcooked'));
    const asked = find();
    if (!asked) return;
    const dk = (asked.date || '').slice(0, 10), key = mealKey(asked), on = !cooked(dk, key);
    const offer = on ? batchOffer(asked) : null, mates = on ? [] : cookedTogether(dk, key);
    const say = offer ? await askBatch(asked.title, batchLabels(offer), Number(recipeById(asked.recipe_id)?.servings) || 1)
      : mates.length ? await askUndoBatch(asked.title, [...new Set(mates)].map(d => { const n = mates.filter(x => x === d).length; return weekday(d) + (n > 1 ? ` ×${n}` : ''); }).join(', ')) : 'one';
    /* another device may have got here while the question was open */
    const meal = find(), same = xs => JSON.stringify((xs || []).map(m => [m.id, eats(m)]));
    if (say === null || !meal || cooked(dk, key) === on || (offer && say !== 'one' && same(batchOffer(meal)) !== same(offer))){ redraw(); return; }
    if (say === 'one') markMealCooked(meal, on);
    else if (on) markBatchCooked(offer, say);
    else undoWholeBatch(dk, key);
    redraw();
    drainPantry();
  }));
  root.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => {
    const [date, type] = b.getAttribute('data-add').split('|');
    openMealSheet(null, date, +type);
  }));
  root.querySelectorAll('[data-editmeal]').forEach(b => b.addEventListener('click', () => {
    const meal = (cached('meals') || []).find(m => m.id === +b.getAttribute('data-editmeal'));
    if (meal) openMealSheet(meal, (meal.date || '').slice(0, 10), meal.meal_type);
  }));
}

/* servings go in quarter steps; blank or nonsense is 1 */
const quarter = v => Math.max(0.25, Math.round((parseFloat(v) || 1) * 4) / 4);

/* draft: { id?, date, meal_type, title, servings, recipe_id, rows:[{ingredient_id, quantity}] } */
function openMealSheet(meal, date, mealType){
  const draft = meal ? {
    id: meal.id, date, meal_type: mealType, title: meal.title, servings: meal.servings,
    recipe_id: meal.recipe_id,
    rows: (meal.ingredients || []).map(mi => ({ ingredient_id: mi.ingredient_id, quantity: +mi.quantity })),
  } : { date, meal_type: mealType, title: '', servings: 1, recipe_id: null, rows: [] };

  const body = openSheet(`${meal ? 'Edit' : 'Plan'} ${MEAL_TYPES[mealType]} · ${date}`, '');
  const recipes = (cached('recipes') || []);

  function draw(){
    const mode = draft.recipe_id != null ? 'recipe' : 'adhoc';
    body.innerHTML = `
      <div class="segRow">
        <button class="segBtn ${mode === 'recipe' ? 'active' : ''}" data-mode="recipe">From recipe</button>
        <button class="segBtn ${mode === 'adhoc' ? 'active' : ''}" data-mode="adhoc">Ad-hoc</button>
      </div>
      ${mode === 'recipe' ? `
        <span class="miniLabel">recipe</span>
        <select id="msRecipe">
          <option value="">-- choose --</option>
          ${recipes.map(r => `<option value="${r.id}" ${draft.recipe_id === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
        </select>
        <span class="miniLabel">servings you'll eat</span>
        <input type="number" id="msServings" min="0.25" step="0.25" value="${draft.servings}">`
      : `
        <span class="miniLabel">title</span>
        <input type="text" id="msTitle" value="${esc(draft.title)}" placeholder="e.g. leftovers bowl">
        <span class="miniLabel">servings</span>
        <input type="number" id="msServings" min="0.25" step="0.25" value="${draft.servings}">
        <span class="miniLabel">ingredients</span>
        <div id="msRows">${draft.rows.map((r, i) => {
          const ing = ingredientById(r.ingredient_id);
          return `<div class="listRow"><span>${esc(ing ? ing.name : '#' + r.ingredient_id)}</span>
            <span class="qty"><input type="number" class="qtyIn" data-i="${i}" step="0.25" value="${r.quantity}"> ${esc(ing ? ing.unit : '')}
            <button class="del" data-rm="${i}">✕</button></span></div>`;
        }).join('')}</div>
        <button class="quickChip" id="msAddIng">+ add ingredient</button>`}
      <div class="macros" id="msPreview" style="margin-top:10px;"></div>
      <div class="btnRow">
        ${meal ? '<button class="cancel" id="msDelete" style="color:var(--iron);">delete</button>' : '<button class="cancel" id="msCancel">cancel</button>'}
        <button class="save" id="msSave">save</button>
      </div>`;

    const preview = () => {
      const calc = computeForMeal({
        servings: draft.servings,
        recipe: draft.recipe_id != null ? (() => {
          const r = recipeById(draft.recipe_id);
          return r ? { servings: r.servings, ingredients: (r.ingredients || []).map(ri => ({ ingredient: ingredientById(ri.ingredient_id), quantity: +ri.quantity })).filter(x => x.ingredient) } : null;
        })() : null,
        ingredients: draft.rows.map(r => ({ ingredient: ingredientById(r.ingredient_id), quantity: r.quantity })).filter(x => x.ingredient),
      });
      document.getElementById('msPreview').innerHTML = macroLine(calc) +
        (calc.uncountedNote ? `<div class="warn">⚠ ${esc(calc.uncountedNote)}</div>` : '');
    };
    preview();

    body.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => {
      if (b.getAttribute('data-mode') === 'recipe'){ draft.recipe_id = draft.recipe_id ?? (recipes[0]?.id ?? null); }
      else draft.recipe_id = null;
      draw();
    }));
    body.querySelector('#msRecipe')?.addEventListener('change', e => {
      draft.recipe_id = e.target.value ? +e.target.value : null;
      const r = recipeById(draft.recipe_id);
      if (r) draft.title = r.name;
      preview();
    });
    body.querySelector('#msServings').addEventListener('change', e => { draft.servings = quarter(e.target.value); e.target.value = draft.servings; preview(); });
    body.querySelector('#msTitle')?.addEventListener('input', e => { draft.title = e.target.value; });
    body.querySelectorAll('.qtyIn').forEach(inp => inp.addEventListener('change', () => {
      draft.rows[+inp.getAttribute('data-i')].quantity = parseFloat(inp.value) || 0;
      preview();
    }));
    body.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => {
      draft.rows.splice(+b.getAttribute('data-rm'), 1); draw();
    }));
    body.querySelector('#msAddIng')?.addEventListener('click', async () => {
      const ing = await pickIngredient({ allowCreate: true });
      if (ing) draft.rows.push({ ingredient_id: ing.id, quantity: 1 });
      /* creating an ingredient takes over the sheet, so re-open ours */
      openSheet(`${meal ? 'Edit' : 'Plan'} ${MEAL_TYPES[mealType]} · ${date}`, '');
      draw();
    });
    body.querySelector('#msCancel')?.addEventListener('click', closeSheet);
    body.querySelector('#msDelete')?.addEventListener('click', async () => {
      if (!(await confirmDialog(`Delete "${draft.title}" from the plan? Logged entries keep their macros.`))) return;
      const wasCooked = cooked(date, mealKey(meal));
      const putBack = wasCooked && await askPutBack(draft.title);
      /* first, and whatever becomes of the delete: it wasn't cooked */
      if (putBack) markMealCooked(meal, false);
      try { await deleteRow('meals', draft.id); }
      catch (err) { document.getElementById('msPreview').textContent = 'delete failed: ' + err.message; return; }
      finally { if (putBack) drainPantry(); }
      closeSheet(); renderPlan();
    });
    body.querySelector('#msSave').addEventListener('click', async () => {
      try {
        const isRecipe = draft.recipe_id != null;
        const title = isRecipe ? (recipeById(draft.recipe_id)?.name ?? draft.title) : draft.title.trim();
        if (!title){ document.getElementById('msPreview').textContent = 'give it a title first'; return; }
        const saved = await upsertRow('meals', {
          ...(draft.id ? { id: draft.id } : {}),
          date: draft.date, meal_type: draft.meal_type, title,
          servings: quarter(draft.servings), recipe_id: draft.recipe_id,
        });
        const mealId = draft.id ?? saved.id;
        if (meal && recookMeal({ ...meal, servings: quarter(draft.servings), recipe_id: draft.recipe_id,
          ingredients: isRecipe ? [] : draft.rows.filter(r => r.quantity > 0) })) drainPantry();
        await replaceChildren('meal_ingredients', 'meal_id', mealId,
          isRecipe ? [] : draft.rows.filter(r => r.quantity > 0).map(r => ({ ingredient_id: r.ingredient_id, quantity: r.quantity })));
        await refresh('meals');
        S.onChange();
        closeSheet(); renderPlan();
      } catch (err) {
        document.getElementById('msPreview').textContent = 'save failed: ' + err.message;
      }
    });
  }
  draw();
}

export function wirePlanTab(){
  document.getElementById('planPrevWeek').addEventListener('click', () => { planState.weekStart = addDays(planState.weekStart, -7); renderPlan(); });
  document.getElementById('planNextWeek').addEventListener('click', () => { planState.weekStart = addDays(planState.weekStart, 7); renderPlan(); });
}
