/* Parsing, validation, and resolution for "import recipe from JSON"
   (format: RECIPE-JSON.md). Pure functions — no DOM, no store — so node can
   test them without the Supabase CDN import chain behind ui/common.js. The
   unit/category lists are passed in by the caller for the same reason; the
   test file carries its own copies. */
import { checkSteps, stripNumber } from './recipesteps.js';

/* Common ways a human (or a chat model) writes a unit, mapped onto the app's
   canonical short forms. Plurals are handled generically below. */
const UNIT_ALIASES = {
  teaspoon: 'tsp', tablespoon: 'tbsp', tbs: 'tbsp',
  'fluid ounce': 'fl oz', 'fluid oz': 'fl oz', floz: 'fl oz',
  ounce: 'oz', pound: 'lb', gram: 'g', gramme: 'g', kilogram: 'kg', kilo: 'kg',
  milliliter: 'ml', millilitre: 'ml', liter: 'L', litre: 'L',
  pint: 'pt', quart: 'qt', gallon: 'gal',
};

/* Returns the matching entry from unitList (the app's own casing) or null. */
export function normalizeUnit(raw, unitList){
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const inList = t => unitList.find(x => x.toLowerCase() === t) || null;
  /* own-property check: a bare UNIT_ALIASES[t] resolves Object.prototype keys,
     so "constructor" as a unit would throw instead of parsing as unknown */
  const alias = t => Object.prototype.hasOwnProperty.call(UNIT_ALIASES, t) ? UNIT_ALIASES[t] : null;
  const resolve = t => inList(t) || (alias(t) ? inList(alias(t).toLowerCase()) : null);
  const u = raw.trim().toLowerCase().replace(/\.+$/, '');
  let hit = resolve(u);
  if (!hit && u.endsWith('s')) hit = resolve(u.slice(0, -1));   // cups, cloves, tablespoons
  if (!hit && u.endsWith('es')) hit = resolve(u.slice(0, -2));  // pinches, dashes
  return hit;
}

const normCategory = (raw, list) => list.find(c => c.toLowerCase() === raw.trim().toLowerCase()) || null;

function stringArray(raw, field, errors){
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.some(s => typeof s !== 'string')){
    errors.push(`"${field}" must be an array of strings`);
    return [];
  }
  return raw.map(s => s.trim()).filter(Boolean);
}

const KNOWN_KEYS = ['name', 'servings', 'category', 'variationOf', 'summary', 'description',
                    'ingredients', 'ingredientLines', 'steps', 'notes'];
const KNOWN_ING_KEYS = ['name', 'quantity', 'unit', 'nutrition', 'section'];

/* -> { draft, errors, warnings }. draft is best-effort; only act on it when
   errors is empty. Ingredient rows come out as { name, quantity, unit (as
   written), unitCanonical, nutrition, section }. */
export function parseRecipeJson(text, { units, categories, pantryCategories }){
  const errors = [], warnings = [];
  const draft = { name: '', servings: 0, category: null, variationOf: null,
                  summary: null, description: null, ingredients: [],
                  ingredientLines: [], steps: [], timedSteps: null, notes: [] };
  let raw;
  try { raw = JSON.parse(text); }
  catch (e){ return { draft, errors: ['not valid JSON — ' + e.message], warnings }; }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { draft, errors: ['expected a single JSON object, {...}'], warnings };

  Object.keys(raw).filter(k => !KNOWN_KEYS.includes(k))
    .forEach(k => warnings.push(`ignored unknown field "${k}"`));

  if (typeof raw.name === 'string' && raw.name.trim()) draft.name = raw.name.trim();
  else errors.push('"name" is required');

  /* Number() alone would quietly accept true (1) or [2] (2) */
  const num = v => (typeof v === 'number' || typeof v === 'string') ? Number(v) : NaN;

  const sv = num(raw.servings);
  if (Number.isFinite(sv) && sv >= 1) draft.servings = Math.round(sv);
  else errors.push('"servings" must be a number of at least 1');

  if (raw.category != null){
    if (typeof raw.category !== 'string') errors.push('"category" must be a string');
    else {
      draft.category = normCategory(raw.category, categories);
      if (!draft.category)
        warnings.push(`unknown category "${raw.category.trim()}" — the recipe will file under Other (sections: ${categories.join(', ')})`);
    }
  }

  if (raw.variationOf != null){
    if (typeof raw.variationOf === 'string' && raw.variationOf.trim()) draft.variationOf = raw.variationOf.trim();
    else errors.push('"variationOf" must be a recipe name');
  }

  for (const f of ['summary', 'description']){
    if (raw[f] == null) continue;
    if (typeof raw[f] === 'string') draft[f] = raw[f].trim() || null;
    else errors.push(`"${f}" must be a string`);
  }

  draft.ingredientLines = stringArray(raw.ingredientLines, 'ingredientLines', errors);
  /* plain strings stay a written list; any object makes them timed steps, and
     draft.steps is then just their text */
  if (Array.isArray(raw.steps) && raw.steps.some(s => typeof s === 'object' && s !== null)){
    const checked = checkSteps(raw.steps);
    errors.push(...checked.errors);
    warnings.push(...checked.warnings);
    checked.steps.forEach((s, i) => {
      if (s.active == null) warnings.push(`step ${i + 1} has no "active" minutes`);
    });
    draft.timedSteps = checked.steps;
    draft.steps = checked.steps.map(s => s.text);
  } else draft.steps = stringArray(raw.steps, 'steps', errors);
  draft.notes = stringArray(raw.notes, 'notes', errors);

  if (!Array.isArray(raw.ingredients) || !raw.ingredients.length){
    errors.push('"ingredients" must be a non-empty array');
    return { draft, errors, warnings };
  }
  raw.ingredients.forEach((ri, idx) => {
    const label = `ingredient ${idx + 1}`;
    if (typeof ri !== 'object' || ri === null || Array.isArray(ri)){
      errors.push(`${label} must be an object like { "name": ..., "quantity": ..., "unit": ... }`);
      return;
    }
    Object.keys(ri).filter(k => !KNOWN_ING_KEYS.includes(k))
      .forEach(k => warnings.push(`${label}: ignored unknown field "${k}"`));
    const row = { name: '', quantity: 0, unit: null, unitCanonical: null, nutrition: null, section: null };
    if (typeof ri.name === 'string' && ri.name.trim()) row.name = ri.name.trim();
    else errors.push(`${label} needs a "name"`);
    const q = num(ri.quantity);
    if (Number.isFinite(q) && q > 0) row.quantity = q;
    else errors.push(`${label}${row.name ? ` ("${row.name}")` : ''}: "quantity" must be a number above 0`);
    if (ri.unit != null){
      if (typeof ri.unit !== 'string') errors.push(`${label}${row.name ? ` ("${row.name}")` : ''}: "unit" must be a string`);
      else { row.unit = ri.unit.trim() || null; row.unitCanonical = normalizeUnit(ri.unit, units); }
    }
    if (ri.nutrition != null){
      if (typeof ri.nutrition === 'string') row.nutrition = ri.nutrition.trim() || null;
      else errors.push(`${label}${row.name ? ` ("${row.name}")` : ''}: "nutrition" must be a USDA description string`);
    }
    if (ri.section != null && typeof ri.section === 'string' && ri.section.trim()){
      row.section = normCategory(ri.section, pantryCategories);
      if (!row.section) warnings.push(`${label}${row.name ? ` ("${row.name}")` : ''}: unknown pantry section "${ri.section.trim()}" — a new ingredient files under Other`);
    }
    draft.ingredients.push(row);
  });

  /* The DB stores one row per ingredient, so a name used twice merges — same
     convention as the bulk-add SQL files, which sum repeated ingredients. */
  const byName = new Map();
  const merged = [];
  const unitKey = r => (r.unitCanonical || r.unit || '').toLowerCase();
  for (const row of draft.ingredients){
    const key = row.name.toLowerCase();
    const prev = byName.get(key);
    if (!prev){ byName.set(key, row); merged.push(row); continue; }
    if (unitKey(prev) !== unitKey(row)){
      errors.push(`"${row.name}" appears twice with different units (${prev.unit ?? '—'} vs ${row.unit ?? '—'}) — convert one and sum them yourself`);
      continue;
    }
    prev.quantity = +(prev.quantity + row.quantity).toFixed(4);
    if (!prev.nutrition) prev.nutrition = row.nutrition;  // whichever occurrence
    if (!prev.section) prev.section = row.section;        // carried them wins
    warnings.push(`"${row.name}" appears more than once — quantities summed to ${prev.quantity}`);
  }
  draft.ingredients = merged;

  return { draft, errors, warnings };
}

/* Match each parsed row against the existing ingredient rows (by name,
   case-insensitive — the same rule as pg_temp.mp_ing in the bulk-add SQL).
   status: 'existing' | 'unit-mismatch' | 'new' | 'new-no-unit'.
   An existing match keeps its own unit, so a differing written unit only warns;
   a brand-new ingredient can't be created without a unit the app knows. */
export function resolveIngredients(rows, existing){
  return rows.map(r => {
    const match = existing.find(i => (i.name || '').trim().toLowerCase() === r.name.toLowerCase()) || null;
    if (match){
      /* fall back to the raw written unit — "stick" (unknown to the app) against
         a butter stored in tbsp needs the warning more than "cups" does */
      const written = (r.unitCanonical || r.unit || '').trim().toLowerCase();
      const mismatch = written && match.unit && written !== match.unit.trim().toLowerCase();
      return { ...r, match, status: mismatch ? 'unit-mismatch' : 'existing' };
    }
    return { ...r, match: null, status: r.unitCanonical ? 'new' : 'new-no-unit' };
  });
}

/* Assemble the written-recipe description in the INGREDIENTS/STEPS/NOTES shape
   the bulk-add SQL files established. An explicit "description" wins verbatim,
   except that timed steps always write its STEPS block. */
const stepsBlock = steps => 'STEPS\n' + steps.map((s, i) => `${i + 1}. ${stripNumber(s)}`).join('\n');

export function buildDescription(draft){
  if (draft.description)
    return draft.timedSteps ? withStepsBlock(draft.description, draft.steps) : draft.description;
  const parts = [];
  if (draft.summary) parts.push(draft.summary);
  if (draft.ingredientLines.length || draft.steps.length){
    const lines = draft.ingredientLines.length
      ? draft.ingredientLines
      : draft.ingredients.map(r => `${r.quantity}${r.unit ? ' ' + r.unit : ''} ${r.name}`);
    parts.push('INGREDIENTS\n' + lines.join('\n'));
  }
  if (draft.steps.length) parts.push(stepsBlock(draft.steps));
  if (draft.notes.length) parts.push('NOTES\n' + draft.notes.join('\n\n'));
  return parts.join('\n\n') || null;
}

/* a line that is nothing but a block's heading */
const headingOf = line => /^\s*(ingredients|steps|notes)\s*:?\s*$/i.exec(line)?.[1].toLowerCase() ?? null;

/* `text` with its STEPS block rewritten from `steps` (their texts), and nothing
   else touched. Without a STEPS block one goes in above NOTES, or at the end;
   an empty list takes the block out. */
export function withStepsBlock(text, steps){
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const rest = [];
  let at = -1, skipping = false;
  for (const line of lines){
    const h = headingOf(line);
    if (h) skipping = h === 'steps';
    if (skipping){ if (at < 0) at = rest.length; }
    else rest.push(line);
  }
  if (at < 0) at = rest.findIndex(l => headingOf(l) === 'notes');
  if (at < 0) at = rest.length;
  return [rest.slice(0, at).join('\n').trimEnd(), steps.length ? stepsBlock(steps) : '',
          rest.slice(at).join('\n').trim()].filter(Boolean).join('\n\n');
}

/* The inverse of buildDescription: split a stored description back into
   { summary, ingredientLines, steps, notes }. Text before the first heading is
   the summary, so a description with no headings comes back whole, as written.
   Nothing is ever dropped — anything unrecognised stays with the block it's in.
   ingredientLines keeps '' between groups (see groupIngredientLines). */
export function parseDescription(text){
  const blocks = { summary: [], ingredients: [], steps: [], notes: [] };
  let cur = blocks.summary;
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')){
    const h = headingOf(line);
    if (h){
      cur = blocks[h];
      if (cur.length) cur.push('');   // a repeated heading adds to its block
    } else cur.push(line.trimEnd());
  }
  const body = lines => lines.join('\n').replace(/^(\s*\n)+/, '').trimEnd();
  const paragraphs = s => s.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);

  const stepText = body(blocks.steps);
  const STEP_NO = /^\s*\d+[.)]\s+/;
  let steps = [];
  if (STEP_NO.test(stepText)){
    /* a number starts a step; an unnumbered line belongs to the step above */
    for (const line of stepText.split('\n')){
      if (STEP_NO.test(line)) steps.push(line.replace(STEP_NO, ''));
      else steps[steps.length - 1] += '\n' + line;
    }
    steps = steps.map(s => s.trim());
  } else steps = stepText.split('\n').map(s => s.trim()).filter(Boolean);

  const ingText = body(blocks.ingredients);
  return {
    summary: body(blocks.summary) || null,
    ingredientLines: ingText
      ? ingText.split('\n').map(l => l.trim()).filter((l, i, a) => l || a[i - 1])
      : [],
    steps,
    notes: paragraphs(body(blocks.notes)),
  };
}

/* -> [{ heading, lines }]. Blank lines separate groups. With several groups, a
   first line that doesn't read as an ingredient ("Seitan", "Curry") is that
   group's heading; a line ending in ":" always starts a group. */
export function groupIngredientLines(lines){
  const groups = [];
  let cur = null;
  const open = (heading = null) => groups.push(cur = { heading, lines: [] });
  for (const l of lines){
    if (!l) cur = null;
    else if (l.endsWith(':')) open(l.slice(0, -1).trim());
    else { if (!cur) open(); cur.lines.push(l); }
  }
  const readsAsAmount = l => /[\d¼-¾⅐-⅞,]|\bto taste\b|^(an?|pinch|dash|handful)\b/i.test(l);
  if (groups.length > 1)
    for (const g of groups)
      if (g.heading === null && g.lines.length > 1 && !readsAsAmount(g.lines[0])) g.heading = g.lines.shift();
  return groups;
}
