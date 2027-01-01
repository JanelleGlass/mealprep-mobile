/* Week shopping math, the cooked ledger and fractional servings.
   Run: node --test tests/*.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { shoppingItems, weekUnits, cookUnits, mealUnit, cookedOn, weekDays, trackingOf, stockLevel,
         setCooked, isCooked, cookDebts, settleDebt, recordTook, splitShopping, sweepUndone, mergePlan, batchMeals, splitBatch, cookBatch, batchDays,
         undoBatch, setMealCooked, releaseExtras, dayUnits } from '../js/shopping.js';
import { computeForMeal } from '../js/nutrition.js';

const ING = [
  { id: 1, name: 'Eggs', unit: 'whole', category: 'Fridge' },
  { id: 2, name: 'Rice', unit: 'g', category: 'Dry Goods' },
  { id: 3, name: 'Cumin', unit: 'tsp', category: 'Spices & Seasonings' },
];
const RECIPES = [
  { id: 10, name: 'Curry', servings: 8, ingredients: [
    { ingredient_id: 1, quantity: 4 }, { ingredient_id: 2, quantity: 800 }, { ingredient_id: 3, quantity: 2 }] },
  { id: 11, name: 'Omelette', servings: 1, ingredients: [{ ingredient_id: 1, quantity: 3 }] },
];
const ingredientById = id => ING.find(i => i.id === id) || null;
const recipeById = id => RECIPES.find(r => r.id === id) || null;
const WEEK = '2026-12-27';               // a Sunday
const meal = (id, date, extra) => ({ id, date, meal_type: 1, servings: 1, recipe_id: null, ingredients: [], ...extra });

const list = (units, { plan = {}, pantry = [], got = {}, credit = {} } = {}) =>
  shoppingItems({ units, plan, ingredientById, pantry,
    tick: (id, total) => got[id] >= total, credit: id => credit[id] });
const item = (items, id) => items.find(x => x.ingredient_id === id);

/* what pantryledger.js does, against a plain array */
function settle(plan, pantry){
  for (const d of cookDebts(plan)){
    let row = pantry.find(p => p.ingredient_id === d.ingredient_id);
    const { to, took } = settleDebt(d, ingredientById(d.ingredient_id), row);
    if (!row && to > 0) pantry.push(row = { ingredient_id: d.ingredient_id, quantity: 0 });
    if (row) row.quantity = to;
    recordTook(plan, d, took);
  }
}

test('week days cross a year end and a daylight-saving change', () => {
  assert.deepEqual(weekDays(WEEK).slice(-3), ['2026-12-31', '2027-01-01', '2027-01-02']);
  assert.equal(weekDays('2027-03-14')[6], '2027-03-20');
});

test('week list: recipe meals scale by servings, ad-hoc ones as written, summed per ingredient', () => {
  const meals = [
    meal(1, '2026-12-28', { recipe_id: 10, servings: 2 }),                                  // 1 egg, 200 g
    meal(2, '2026-12-29', { servings: 3, ingredients: [{ ingredient_id: 1, quantity: 2 }] }), // 2 eggs
    meal(3, '2027-01-03', { recipe_id: 11 }),                                               // next week
  ];
  const items = list(weekUnits({}, WEEK, meals, recipeById), { pantry: [{ ingredient_id: 2, quantity: 200 }] });
  assert.equal(item(items, 1).need, 3);
  assert.equal(item(items, 1).covered, false);
  assert.equal(item(items, 2).need, 200);
  assert.equal(item(items, 2).covered, true);
});

test('two meals in one slot both count, and each is cooked on its own', () => {
  const plan = {}, pantry = [{ ingredient_id: 1, quantity: 5 }];
  const meals = [meal(1, '2026-12-28', { recipe_id: 11 }),
                 meal(2, '2026-12-28', { ingredients: [{ ingredient_id: 1, quantity: 2 }] })];
  const units = weekUnits(plan, WEEK, meals, recipeById);
  assert.equal(item(list(units, { pantry }), 1).need, 5);
  setCooked(plan, units[0], true);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 2);
  assert.equal(item(list(units, { plan, pantry }), 1).need, 2);
});

test('fractional servings reach the shopping list and the nutrition', () => {
  const u = mealUnit(meal(1, '2026-12-28', { recipe_id: 10, servings: 1.5 }), recipeById);
  assert.equal(item(list([u]), 1).need, 0.75);
  assert.equal(item(list([u]), 2).need, 150);
  const recipe = { servings: 8, ingredients: [{ quantity: 800,
    ingredient: { id: 2, name: 'Rice', unit: 'g', nutrition: { energy_kcal: 100 } } }] };
  assert.equal(computeForMeal({ servings: 1.5, recipe }).calories, 150);
  assert.equal(computeForMeal({ servings: 0.25, recipe }).calories, 25);
  assert.equal(computeForMeal({ servings: '1.25', recipe }).calories, 125);   // numeric sent as text
});

test('a recipe on a cook day and the Plan tab counts once, by its batches', () => {
  const plan = { '2026-12-28': { prep: [{ r: 10, m: 1 }] } };
  const meals = [meal(1, '2026-12-29', { recipe_id: 10 }), meal(2, '2026-12-30', { recipe_id: 10 })];
  assert.equal(item(list(weekUnits(plan, WEEK, meals, recipeById), { plan }), 1).need, 4);
});

test('a Friday cook covers meals up to 6 days later, across the week boundary', () => {
  const plan = { '2027-01-01': { cook: [{ r: 10, m: 1 }] } };
  const at = d => cookedOn(meal(1, d, { recipe_id: 10 }), plan);
  assert.equal(at('2027-01-01'), '2027-01-01');
  assert.equal(at('2027-01-07'), '2027-01-01');
  assert.equal(at('2027-01-08'), null);
  assert.equal(at('2026-12-31'), null);            // eaten before the cook: not from it
  assert.equal(cookedOn(meal(2, '2027-01-02', { recipe_id: 11 }), plan), null);
  const next = weekUnits(plan, '2027-01-03', [meal(1, '2027-01-04', { recipe_id: 10 })], recipeById);
  assert.deepEqual(next, []);
});

test('ticking adds only what is missing, once', () => {
  const units = [mealUnit(meal(1, '2026-12-28', { recipe_id: 11 }), recipeById)];     // 3 eggs
  const pantry = [{ ingredient_id: 1, quantity: 1 }];
  const got = { 1: 3 };
  assert.equal(item(list(units, { pantry, got }), 1).add, 2);
  const after = { pantry: [{ ingredient_id: 1, quantity: 3 }], credit: { 1: 3 } };
  const retick = item(list(units, { ...after, got }), 1);
  assert.equal(retick.due, false);
  assert.equal(retick.add, 0);
  // eaten straight from the pantry since: still settled, still adds nothing
  assert.equal(item(list(units, { pantry: [], credit: { 1: 3 }, got }), 1).add, 0);
  // already covered: a tick settles without adding
  const full = item(list(units, { pantry: [{ ingredient_id: 1, quantity: 9 }], got }), 1);
  assert.equal(full.due, true);
  assert.equal(full.add, 0);
});

test('planning more after ticking unticks the item, and re-ticking adds only the extra', () => {
  const meals = [meal(1, '2026-12-28', { recipe_id: 11 }), meal(2, '2026-12-30', { recipe_id: 11 })];
  const units = weekUnits({}, WEEK, meals, recipeById);
  const pantry = [{ ingredient_id: 1, quantity: 3 }], credit = { 1: 3 };
  assert.equal(item(list(units, { pantry, credit, got: { 1: 3 } }), 1).got, false);
  assert.equal(item(list(units, { pantry, credit, got: { 1: 6 } }), 1).add, 3);
});

test('mark cooked subtracts once; undo puts it back', () => {
  const plan = { '2027-01-01': { cook: [{ r: 11, m: 2 }] } };
  const pantry = [{ ingredient_id: 1, quantity: 10 }];
  const [u] = cookUnits(plan, '2027-01-01', recipeById);
  setCooked(plan, u, true);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 4);
  setCooked(plan, u, true);                        // second tap
  settle(plan, pantry);                            // second sync
  assert.equal(pantry[0].quantity, 4);
  assert.equal(isCooked(plan, u.dk, u.key), true);
  setCooked(plan, u, false);
  settle(plan, pantry);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 10);
  assert.equal(plan['2027-01-01'].cooked, undefined);
});

test('never below 0, and undo returns only what was taken', () => {
  const plan = {}, pantry = [{ ingredient_id: 1, quantity: 1 }];
  const u = mealUnit(meal(5, '2026-12-28', { recipe_id: 11 }), recipeById);
  setCooked(plan, u, true);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 0);
  setCooked(plan, u, false);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 1);
  assert.deepEqual(plan, {});
});

test('cooked and undone while offline never touches the pantry', () => {
  const plan = {};
  const u = mealUnit(meal(5, '2026-12-28', { recipe_id: 11 }), recipeById);
  setCooked(plan, u, true);
  setCooked(plan, u, false);
  assert.deepEqual(cookDebts(plan), []);
  assert.equal(sweepUndone(plan), true);
  assert.deepEqual(plan, {});
});

test('bought and cooked offline: the tick still adds before the cook subtracts', () => {
  const plan = {}, pantry = [{ ingredient_id: 1, quantity: 1 }];
  const u = mealUnit(meal(5, '2026-12-28', { recipe_id: 11 }), recipeById);
  setCooked(plan, u, true);
  pantry[0].quantity += item(list([u], { plan, pantry, got: { 1: 3 } }), 1).add;
  assert.equal(pantry[0].quantity, 3);
  settle(plan, pantry);
  assert.equal(pantry[0].quantity, 0);
});

test('a cooked recipe stops asking for its ingredients; the rest of the week still does', () => {
  const plan = {}, meals = [meal(1, '2026-12-28', { recipe_id: 11 }), meal(2, '2026-12-30', { recipe_id: 11 })];
  const pantry = [{ ingredient_id: 1, quantity: 3 }];
  const units = weekUnits(plan, WEEK, meals, recipeById);
  setCooked(plan, units[0], true);
  settle(plan, pantry);
  assert.equal(item(list(units, { plan, pantry }), 1).need, 3);
  assert.equal(item(list(units, { plan, pantry }), 1).covered, false);
  setCooked(plan, units[1], true);
  settle(plan, pantry);
  assert.deepEqual(list(units, { plan, pantry }), []);
});

test('tracking: section default, overridden per ingredient', () => {
  assert.equal(trackingOf({ category: 'Baking' }), 'stock');
  assert.equal(trackingOf({ category: 'Baking', tracking: 'count' }), 'count');
  assert.equal(trackingOf({ category: 'Produce' }), 'count');
  assert.equal(trackingOf({ category: '', tracking: 'stock' }), 'stock');
  assert.equal(stockLevel({ quantity: 2, stock_level: null }), 'have');
  assert.equal(stockLevel({ quantity: 2, stock_level: 'low' }), 'low');
  assert.equal(stockLevel(undefined), 'out');
});

test('stock items: listed only when low or out, never subtracted', () => {
  const plan = {}, u = mealUnit(meal(1, '2026-12-28', { recipe_id: 10, servings: 8 }), recipeById);
  const at = stock_level => item(list([u], { pantry: [{ ingredient_id: 3, quantity: 5, stock_level }] }), 3);
  assert.equal(at('have'), undefined);
  assert.equal(at('low').optional, true);
  assert.equal(at('out').optional, false);
  const pantry = [{ ingredient_id: 3, quantity: 5, stock_level: 'have' }];
  setCooked(plan, u, true);
  settle(plan, pantry);
  assert.equal(pantry.find(p => p.ingredient_id === 3).quantity, 5);
  assert.deepEqual(cookDebts(plan), []);
});

test('week list splits into buy, running low and already have, in order', () => {
  const s = splitShopping([
    { name: 'A', covered: true }, { name: 'B', covered: false },
    { name: 'C', covered: false, optional: true }, { name: 'D', covered: true, got: true },
    { name: 'E', covered: false },
  ]);
  const names = k => s[k].map(x => x.name).join('');
  assert.deepEqual([names('buy'), names('low'), names('have')], ['BDE', 'C', 'A']);
});

/* ---------- two devices ---------- */
const entry = (on, took, extra) => ({ on, m: 1, need: { 1: 3, 2: 5 }, took, ...extra });
const withCooked = c => c ? { '2026-12-28': { cooked: { 'meal:5': c } } } : {};

test('merge keeps what each side changed', () => {
  const base = { '2026-12-27': { week: { got: { 1: 3 }, applied: { 1: 3 } } },
    '2027-01-01': { cook: [{ r: 10, m: 1 }, { r: 11, m: 1 }] } };
  const mine = structuredClone(base), theirs = structuredClone(base);
  mine['2026-12-27'].week.got[2] = 5;
  mine['2027-01-01'].cook = [{ r: 11, m: 1 }];           // removed 10
  theirs['2026-12-27'].week.got[1] = false;
  theirs['2027-01-01'].cook.push({ r: 12, m: 2 });
  const out = mergePlan(base, mine, theirs);
  assert.deepEqual(out['2026-12-27'].week, { got: { 1: false, 2: 5 }, applied: { 1: 3 } });
  assert.deepEqual(out['2027-01-01'].cook, [{ r: 11, m: 1 }, { r: 12, m: 2 }]);
});

test('merge: a day cleared here stays cleared, unless the other side added to it', () => {
  const base = { '2027-01-01': { cook: [{ r: 10, m: 1 }] } };
  assert.deepEqual(mergePlan(base, {}, base), {});
  assert.deepEqual(mergePlan(base, {}, { '2027-01-01': { cook: [{ r: 10, m: 1 }], applied: { 1: 4 } } }),
    { '2027-01-01': { cook: [], applied: { 1: 4 } } });
});

test('merge: undone here while the other device was taking it out gives that back, once', () => {
  const base = withCooked(entry(true, {}));
  assert.deepEqual(cookDebts(mergePlan(base, {}, withCooked(entry(true, { 1: 3 })))).map(d => [d.kind, d.ingredient_id, d.qty]),
    [['give', 1, 3]]);
  /* both undid it; the other one already gave back what the base knew about */
  const taken = withCooked(entry(true, { 1: 3 }));
  assert.deepEqual(mergePlan(taken, withCooked(entry(false, { 1: 3 })), {}), {});
});

test('merge: undo here and amounts recorded there both count', () => {
  const out = mergePlan(withCooked(entry(true, {})), withCooked(entry(false, {})), withCooked(entry(true, { 1: 3, 2: 5 })));
  assert.equal(isCooked(out, '2026-12-28', 'meal:5'), false);
  assert.equal(cookDebts(out).length, 2);
});

test('merge with no common copy keeps both sides', () => {
  const out = mergePlan({}, { a: { applied: { 1: 1 } } }, { b: { applied: { 2: 2 } } });
  assert.deepEqual(out, { a: { applied: { 1: 1 } }, b: { applied: { 2: 2 } } });
});

/* ---------- one pot over several days ---------- */
const SAT = '2027-01-02', NEXT = '2027-01-03', MON2 = '2027-01-04', TUE2 = '2027-01-05';
const pot = days => days.map((d, i) => meal(20 + i, d, { recipe_id: 10 }));
const shelf = () => [{ ingredient_id: 1, quantity: 10 }, { ingredient_id: 2, quantity: 1000 }];
const left = pantry => pantry.slice(0, 2).map(p => p.quantity);
const on = (plan, meals) => meals.filter(m => isCooked(plan, m.date, `meal:${m.id}`)).map(m => m.id);
const week = (plan, ws, meals, pantry = [], got = {}) => list(weekUnits(plan, ws, meals, recipeById), { plan, pantry, got });
const start = (plan, m, meals, servings) => cookBatch(plan, batchMeals(m, plan, meals), servings, recipeById);

test('a batch covers the planned days across a week end, and leaves both lists', () => {
  const meals = pot([SAT, NEXT, MON2, TUE2]), plan = {}, pantry = shelf();
  assert.equal(item(week(plan, NEXT, meals), 2).need, 300);
  start(plan, meals[0], meals, 4); settle(plan, pantry);
  assert.deepEqual(left(pantry), [8, 600]);
  assert.deepEqual(on(plan, meals), [20, 21, 22, 23]);
  for (const ws of [WEEK, NEXT]) assert.deepEqual(week(plan, ws, meals, pantry), []);
  assert.deepEqual(batchDays(plan, MON2, 'meal:22'), [SAT, NEXT, MON2, TUE2]);
  undoBatch(plan, MON2, 'meal:22'); settle(plan, pantry);
  assert.deepEqual(left(pantry), [10, 1000]);
  assert.deepEqual(plan, {});
});

test('who a batch covers: the tapped meal first, then the days in order, and what is over', () => {
  const ids = ({ fed, unfed, extra }) => [fed.map(m => m.id), unfed.map(m => m.id), extra];
  const lunch = meal(1, SAT, { recipe_id: 10 }), dinner = meal(2, SAT, { recipe_id: 10, meal_type: 2, servings: 2 });
  const sun = meal(3, NEXT, { recipe_id: 10, servings: 2 }), all = [sun, dinner, lunch];
  assert.deepEqual(batchMeals(dinner, {}, all).map(m => m.id), [2, 1, 3]);
  assert.deepEqual(ids(splitBatch(batchMeals(dinner, {}, all), 2)), [[2], [1, 3], 0]);
  assert.deepEqual(ids(splitBatch(batchMeals(dinner, {}, all), 4)), [[2, 1], [3], 1]);
  assert.deepEqual(ids(splitBatch(batchMeals(dinner, {}, all), 8)), [[2, 1, 3], [], 3]);
});

test('extra servings leave the pantry too, and come back with the last of the batch', () => {
  const meals = pot([SAT, NEXT]), plan = {}, pantry = shelf();
  start(plan, meals[0], meals, 8); settle(plan, pantry);
  assert.deepEqual(left(pantry), [6, 200]);
  for (const ws of [WEEK, NEXT]) assert.deepEqual(week(plan, ws, meals, pantry), []);
  assert.deepEqual(dayUnits(plan, SAT, recipeById), [], 'not on a cook day’s own list');
  setMealCooked(plan, mealUnit(meals[0], recipeById), false); settle(plan, pantry);
  assert.deepEqual(left(pantry), [6.5, 300], 'just that day');
  setMealCooked(plan, mealUnit(meals[1], recipeById), false); settle(plan, pantry);
  assert.deepEqual(left(pantry), [10, 1000]);
  assert.deepEqual(plan, {});
});

test('what the whole-batch question offers', () => {
  const meals = pot([SAT, NEXT, MON2]), ids = (m, plan = {}, ms = meals) => batchMeals(m, plan, ms)?.map(x => x.id) ?? null;
  assert.equal(ids(meals[2]), null, 'nothing after it');
  assert.deepEqual(ids(meals[1]), [21, 22], 'only from that day on');
  assert.equal(ids(meal(40, SAT)), null, 'an ad-hoc meal');
  const one = {}; setCooked(one, mealUnit(meals[1], recipeById), true);
  assert.deepEqual(ids(meals[0], one), [20, 22], 'not one already cooked');
  assert.equal(ids(meals[0], { [NEXT]: { cook: [{ r: 10, m: 1 }] } }), null, 'not ones a cook day covers');
  assert.equal(ids(meals[0], {}, [meals[0], meal(41, '2027-01-09', { recipe_id: 10 })]), null, 'not a week later');
});

test('a batch meal deleted after cooking still counts in the week it was bought for', () => {
  const meals = pot([SAT, NEXT]), plan = {}, pantry = [{ ingredient_id: 2, quantity: 200 }];
  start(plan, meals[0], meals, 2); settle(plan, pantry);
  const now = [meals[0], meal(50, TUE2, { recipe_id: 10 })];
  const x = item(week(plan, NEXT, now, pantry, { 2: 100 }), 2);
  assert.deepEqual([x.got, x.have, x.need], [false, 0, 100]);
});

test('changing the recipe’s servings afterwards changes nothing about a cooked batch', () => {
  const meals = pot([SAT, NEXT]), plan = {}, pantry = shelf();
  start(plan, meals[0], meals, 2); settle(plan, pantry);
  const half = id => ({ ...recipeById(id), servings: 4 });
  assert.deepEqual(on(plan, meals), [20, 21]);
  assert.ok(!list(weekUnits(plan, NEXT, meals, half), { plan, pantry }).some(x => x.ingredient_id === 2 && !x.covered));
  settle(plan, pantry); assert.deepEqual(left(pantry), [9, 800]);
});

test('a second pot started from the same meal is kept apart from what is left of the first', () => {
  const meals = pot([SAT, NEXT]), plan = {}, pantry = shelf();
  start(plan, meals[0], meals, 3); settle(plan, pantry);
  setMealCooked(plan, mealUnit(meals[0], recipeById), false); settle(plan, pantry);
  meals.push(meal(30, MON2, { recipe_id: 10 }));
  start(plan, meals[0], meals, 4); settle(plan, pantry);
  assert.equal(left(pantry)[1], 1000 - 200 - 400);
  undoBatch(plan, SAT, 'meal:20'); settle(plan, pantry);
  assert.equal(left(pantry)[1], 800);
  assert.deepEqual(on(plan, meals), [21]);
});

test('two devices: a batch marked on both with different amounts ends at one of them', () => {
  for (const [a, b] of [[8, 3], [3, 8]]){
    const meals = pot([SAT, NEXT]), mine = {}, theirs = {}, pantry = shelf();
    start(theirs, meals[0], meals, a); settle(theirs, pantry);
    start(mine, meals[0], meals, b);
    const plan = mergePlan({}, mine, theirs); settle(plan, pantry); settle(plan, pantry);
    assert.equal(left(pantry)[1], 1000 - 100 * b, `${a} then ${b}`);
    assert.equal(batchDays(plan, SAT, 'meal:20').length, 2);
    undoBatch(plan, SAT, 'meal:20'); settle(plan, pantry);
    assert.deepEqual([left(pantry)[1], plan], [1000, {}]);
  }
});

test('undone one day each on two devices: the extra comes back too', () => {
  const meals = pot([SAT, NEXT]), base = {}, pantry = shelf();
  start(base, meals[0], meals, 6); settle(base, pantry);
  const a = structuredClone(base), b = structuredClone(base);
  setMealCooked(a, mealUnit(meals[0], recipeById), false);
  setMealCooked(b, mealUnit(meals[1], recipeById), false);
  const plan = mergePlan(base, a, b);
  assert.equal(releaseExtras(plan), true); settle(plan, pantry);
  assert.deepEqual([left(pantry), plan], [[10, 1000], {}]);
});

test('an older version lost the batch ids: the extra stays until the last meal goes', () => {
  const meals = pot([SAT, NEXT]), plan = {}, pantry = shelf();
  start(plan, meals[0], meals, 6); settle(plan, pantry);
  for (const m of meals) delete plan[m.date].cooked[`meal:${m.id}`].b;
  setMealCooked(plan, mealUnit(meals[0], recipeById), false); settle(plan, pantry);
  assert.equal(left(pantry)[1], 500);
  setMealCooked(plan, mealUnit(meals[1], recipeById), false); settle(plan, pantry);
  assert.deepEqual([left(pantry), plan], [[10, 1000], {}]);
});

test('two devices, amounts that cover different days: one of them stands', () => {
  for (const [a, b] of [[5, 6], [6, 5], [2, 9], [9, 2]]){
    const meals = pot([SAT, NEXT, MON2]).map(m => ({ ...m, servings: 2 })), mine = {}, theirs = {};
    const pantry = [{ ingredient_id: 1, quantity: 50 }, { ingredient_id: 2, quantity: 5000 }];
    start(theirs, meals[0], meals, a); settle(theirs, pantry);
    start(mine, meals[0], meals, b);
    const plan = mergePlan({}, mine, theirs); settle(plan, pantry); settle(plan, pantry);
    assert.equal(left(pantry)[1], 5000 - 100 * b, `${a} then ${b}`);
  }
});

test('extra servings marked offline do not untick what was bought', () => {
  const meals = pot([WEEK, '2026-12-28']), plan = {}, pantry = [{ ingredient_id: 2, quantity: 200 }];
  start(plan, meals[0], meals, 4);
  const x = item(week(plan, WEEK, meals, pantry, { 2: 200 }), 2);
  assert.deepEqual([x.got, x.need], [true, 200]);
});
