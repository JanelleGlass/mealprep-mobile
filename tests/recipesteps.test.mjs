import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSteps, readSteps, stepDeps, stepTimes, withoutStep, newStepId } from '../js/recipesteps.js';
import { parseRecipeJson, buildDescription, parseDescription, withStepsBlock } from '../js/recipeimport.js';

const CURRY = [
  { id: 'dough', text: 'Mix the dough.', active: 5, wait: 10, waitLabel: 'dough rests', after: [] },
  { id: 'broth', text: 'Heat the broth.', active: 2, wait: 10, waitLabel: 'broth heats', after: [] },
  { id: 'seitan', text: 'Simmer the seitan.', active: 5, wait: 45, waitMax: 60, waitLabel: 'seitan simmers', after: ['dough', 'broth'] },
  { id: 'finish', text: 'Add the roux.', active: 10 },
];
const errorsOf = steps => checkSteps(steps).errors;

test('checkSteps: a good list passes unchanged', () => {
  assert.deepEqual(checkSteps(CURRY), { steps: CURRY, errors: [], warnings: [] });
});

test('checkSteps: unknown id, itself, a loop', () => {
  assert.match(errorsOf([{ id: 'a', text: 'A' }, { id: 'b', text: 'B', after: ['zz'] }])[0], /step 2 comes after "zz"/);
  assert.deepEqual(errorsOf([{ id: 'a', text: 'A', after: ['a'] }]), ["step 1 can't come after itself"]);
  assert.deepEqual(errorsOf([{ id: 'x', text: 'X' }, { id: 'a', text: 'A', after: ['b'] }, { id: 'b', text: 'B', after: ['a'] }]),
    ['steps 2, 3 wait for each other in a loop']);
  /* a missing "after" means the previous step, so this is a loop too */
  assert.match(errorsOf([{ id: 'a', text: 'A', after: ['b'] }, { id: 'b', text: 'B' }])[0], /loop/);
  /* waiting for a later step is fine as long as it isn't a loop */
  assert.deepEqual(errorsOf([{ id: 'a', text: 'A', after: ['b'] }, { id: 'b', text: 'B', after: [] }]), []);
});

test('checkSteps: ids, text and minutes', () => {
  assert.match(errorsOf([{ id: 'a', text: 'A' }, { id: 'a', text: 'B' }])[0], /same id "a"/);
  assert.deepEqual(errorsOf([{ id: 'a', text: '  ' }]), ['step 1 has no text']);
  assert.match(errorsOf([{ id: 'a', text: 'A', active: -1 }])[0], /"active"/);
  assert.match(errorsOf([{ id: 'a', text: 'A', wait: 'soon' }])[0], /"wait"/);
  assert.match(errorsOf([{ id: 'a', text: 'A', wait: 20, waitMax: 10 }])[0], /less than/);
  assert.match(errorsOf([{ id: 'a', text: 'A', waitMax: 10 }])[0], /needs a "wait"/);
  assert.match(errorsOf([{ id: 'a', text: 'A', after: 'b' }])[0], /list of step ids/);
  assert.deepEqual(errorsOf([null]), ['step 1 must be text, or an object like { "id": ..., "text": ..., "active": ... }', 'step 1 has no text']);
});

test('checkSteps: fills in ids without colliding, takes strings and "5"', () => {
  const { steps, errors } = checkSteps(['1. Mix.', { id: 's3', text: 'Rest', active: '5' }, { text: 'Bake' }]);
  assert.deepEqual(errors, []);
  assert.equal(new Set(steps.map(s => s.id)).size, 3);
  assert.equal(steps[0].text, 'Mix.');
  assert.equal(steps[1].active, 5);
});

test('readSteps: falls back to null only when there is no text to show', () => {
  for (const bad of [null, undefined, [], 'x', {}, [{ id: 'a' }]]) assert.equal(readSteps(bad), null);
  assert.equal(readSteps([{ id: 'a', text: 'A', after: ['gone'] }])[0].text, 'A');
});

test('stepTimes', () => {
  assert.equal(stepTimes(CURRY[0]), '5 min hands-on, then 10 min: dough rests');
  assert.equal(stepTimes(CURRY[2]), '5 min hands-on, then 45 to 60 min: seitan simmers');
  assert.equal(stepTimes(CURRY[3]), '10 min hands-on');
  assert.equal(stepTimes({ wait: 10 }), '10 min waiting');
  assert.equal(stepTimes({ text: 'x' }), '');
});

test('withoutStep: what waited for it waits for what it waited for', () => {
  const out = withoutStep([CURRY[0], CURRY[1], { ...CURRY[2] }, { ...CURRY[3], after: ['seitan'] }], 2);
  assert.deepEqual(out.at(-1).after, ['dough', 'broth']);
  assert.deepEqual(checkSteps(out).errors, []);
  /* "finish" has no after: it must not end up waiting for the broth alone */
  assert.deepEqual(stepDeps(withoutStep(CURRY, 2), 2), ['dough', 'broth']);
  const plain = ['a', 'b', 'c'].map(id => ({ id, text: id }));
  assert.deepEqual(withoutStep(plain, 1), [plain[0], plain[2]]);
  assert.deepEqual(withoutStep(plain, 0), [plain[1], plain[2]]);
  assert.ok(!CURRY.some(s => s.id === newStepId(CURRY)));
});

/* ---------- import ---------- */
const OPTS = { units: ['g'], categories: ['Main'], pantryCategories: ['Other'] };
const parse = extra => parseRecipeJson(JSON.stringify({
  name: 'Curry', servings: 8, ingredients: [{ name: 'Gluten', quantity: 567, unit: 'g' }], ...extra }), OPTS);

test('import: step objects are kept, and their text becomes the STEPS block', () => {
  const { draft, errors, warnings } = parse({ steps: CURRY, notes: ['Freezes well.'] });
  assert.deepEqual([errors, warnings], [[], []]);
  assert.deepEqual(draft.timedSteps, CURRY);
  assert.deepEqual(parseDescription(buildDescription(draft)).steps, CURRY.map(s => s.text));
});

test('import: plain strings stay untimed', () => {
  const { draft, errors } = parse({ steps: ['Mix.', 'Bake.'] });
  assert.deepEqual(errors, []);
  assert.equal(draft.timedSteps, null);
  assert.deepEqual(draft.steps, ['Mix.', 'Bake.']);
  assert.ok(parse({ steps: ['Mix.', 3] }).errors.length);
});

test('import: a bad "after" is an error, missing minutes only a warning', () => {
  assert.ok(parse({ steps: [{ id: 'a', text: 'A', active: 1, after: ['nope'] }] }).errors.some(e => e.includes('"nope"')));
  const out = parse({ steps: [{ id: 'a', text: 'A' }] });
  assert.deepEqual(out.errors, []);
  assert.ok(out.warnings.some(w => w.includes('step 1 has no "active"')));
});

test('import: with a verbatim description, timed steps still write its STEPS block', () => {
  const { draft } = parse({ description: 'Hi.\n\nSTEPS\n1. Old.\n\nNOTES\nN.', steps: [{ id: 'a', text: 'New.', active: 1 }] });
  assert.equal(buildDescription(draft), 'Hi.\n\nSTEPS\n1. New.\n\nNOTES\nN.');
});

/* ---------- keeping the written recipe in step ---------- */
test('withStepsBlock: rewrites only the STEPS block', () => {
  const text = 'A  curry.\n\nINGREDIENTS\nSeitan\n567 g gluten\n\nRice\n0.8 lb rice\n\nSTEPS\n1. Old.\n2. Older.\n\nNOTES\nOne.\n\nTwo.';
  const out = withStepsBlock(text, ['New.', '1.5 cups go in.']);
  assert.equal(out, text.replace('1. Old.\n2. Older.', '1. New.\n2. 1.5 cups go in.'));
  assert.equal(withStepsBlock(out, ['Old.', 'Older.']), text);
  /* out and back in, the way the editor does it */
  const rest = withStepsBlock(text, []);
  assert.ok(!rest.includes('STEPS'));
  assert.equal(withStepsBlock(rest, ['Old.', 'Older.']), text);
});

test('withStepsBlock: no STEPS block yet', () => {
  assert.equal(withStepsBlock('Hi.\n\nNOTES\nN.', ['A.']), 'Hi.\n\nSTEPS\n1. A.\n\nNOTES\nN.');
  assert.equal(withStepsBlock('Hi.', ['A.']), 'Hi.\n\nSTEPS\n1. A.');
  assert.equal(withStepsBlock(null, ['A.']), 'STEPS\n1. A.');
  assert.equal(withStepsBlock('', []), '');
});
