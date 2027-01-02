/* A recipe's steps as data (recipes.steps, migration 017). Pure functions: no
   DOM, no store. A step is
     { id, text, active, wait, waitMax, waitLabel, after }
   active: hands-on minutes. wait: hands-off minutes that follow, waitMax the
   upper end, waitLabel what is happening. after: ids that must be finished,
   waits included, before this one starts. No `after` means "after the previous
   step"; an empty list means "any time". Only id and text are always present. */

const KNOWN = ['id', 'text', 'active', 'wait', 'waitMax', 'waitLabel', 'after'];
const MINUTES = ['active', 'wait', 'waitMax'];

/* numbering is added when the written recipe is built; \s+ keeps a leading
   decimal quantity ("1.5 cups go in last") from losing its integer part */
export const stripNumber = s => s.replace(/^\d+[.)]\s+/, '');

export function newStepId(steps){
  const taken = new Set(steps.map(s => s.id));
  let n = steps.length + 1;
  while (taken.has('s' + n)) n++;
  return 's' + n;
}

/* ids step i waits for, with the "missing means previous" rule applied */
export const stepDeps = (steps, i) =>
  steps[i].after ?? (i > 0 ? [steps[i - 1].id] : []);

/* the steps of one dependency loop, as indexes, or null */
function findLoop(steps){
  const at = new Map(steps.map((s, i) => [s.id, i]));
  const state = [], path = [];
  const visit = i => {
    if (state[i] === 'done') return null;
    if (state[i] === 'open') return path.slice(path.indexOf(i));
    state[i] = 'open'; path.push(i);
    for (const id of stepDeps(steps, i)){
      const loop = at.has(id) ? visit(at.get(id)) : null;
      if (loop) return loop;
    }
    state[i] = 'done'; path.pop();
    return null;
  };
  for (let i = 0; i < steps.length; i++){
    const loop = visit(i);
    if (loop) return loop;
  }
  return null;
}

/* -> { steps, errors, warnings }. Accepts step objects, or plain strings mixed
   in with them. steps is cleaned up (numbers, trimmed text, generated ids) and
   best-effort; only store it when errors is empty. */
export function checkSteps(raw){
  const errors = [], warnings = [];
  if (!Array.isArray(raw)) return { steps: [], errors: ['"steps" must be an array'], warnings };
  const steps = [];
  const noId = [];
  raw.forEach((r, i) => {
    const label = `step ${i + 1}`;
    if (typeof r === 'string') r = { text: r };
    if (typeof r !== 'object' || r === null || Array.isArray(r)){
      errors.push(`${label} must be text, or an object like { "id": ..., "text": ..., "active": ... }`);
      r = {};
    }
    Object.keys(r).filter(k => !KNOWN.includes(k))
      .forEach(k => warnings.push(`${label}: ignored unknown field "${k}"`));
    const s = { id: '', text: '' };
    if (typeof r.id === 'string' && r.id.trim()) s.id = r.id.trim();
    else {
      if (r.id != null) errors.push(`${label}: "id" must be text`);
      noId.push(s);
    }
    if (typeof r.text === 'string' && r.text.trim()) s.text = stripNumber(r.text.trim());
    else errors.push(`${label} has no text`);
    for (const f of MINUTES){
      if (r[f] == null || r[f] === '') continue;
      const n = typeof r[f] === 'number' || typeof r[f] === 'string' ? Number(r[f]) : NaN;
      if (Number.isFinite(n) && n >= 0) s[f] = n;
      else errors.push(`${label}: "${f}" must be a number of minutes, 0 or more`);
    }
    if (s.waitMax != null && !(s.wait > 0)) errors.push(`${label}: "waitMax" needs a "wait" to go with it`);
    else if (s.waitMax < s.wait) errors.push(`${label}: "waitMax" (${s.waitMax}) is less than "wait" (${s.wait})`);
    if (r.waitLabel != null){
      if (typeof r.waitLabel !== 'string') errors.push(`${label}: "waitLabel" must be text`);
      else if (r.waitLabel.trim()) s.waitLabel = r.waitLabel.trim();
    }
    if (r.after != null){
      if (Array.isArray(r.after) && r.after.every(x => typeof x === 'string'))
        s.after = [...new Set(r.after.map(x => x.trim()))];
      else errors.push(`${label}: "after" must be a list of step ids`);
    }
    steps.push(s);
  });
  for (const s of noId) s.id = newStepId(steps);

  const at = new Map();
  steps.forEach((s, i) => {
    if (at.has(s.id)) errors.push(`steps ${at.get(s.id) + 1} and ${i + 1} have the same id "${s.id}"`);
    else at.set(s.id, i);
  });
  let broken = false;
  steps.forEach((s, i) => (s.after || []).forEach(id => {
    if (id === s.id){ broken = true; errors.push(`step ${i + 1} can't come after itself`); }
    else if (!at.has(id)) errors.push(`step ${i + 1} comes after "${id}", but no step has that id`);
  }));
  const loop = broken ? null : findLoop(steps);
  if (loop) errors.push(`steps ${loop.map(i => i + 1).sort((a, b) => a - b).join(', ')} wait for each other in a loop`);
  return { steps, errors, warnings };
}

/* recipes.steps as read from the database -> steps to show, or null when there
   is nothing usable and the written steps should be shown instead. A bad time
   or a bad "after" doesn't hide the text. */
export function readSteps(raw){
  if (!Array.isArray(raw) || !raw.length) return null;
  const { steps } = checkSteps(raw);
  return steps.every(s => s.text) ? steps : null;
}

/* Removing a step: whatever waited for it waits for what it waited for. That
   includes the next step when it had no `after`; it only gets one spelled out
   when "after the previous step" would now mean something else. */
export function withoutStep(steps, i){
  const gone = steps[i], deps = stepDeps(steps, i);
  const next = steps[i + 1];
  const samePrevious = i === 0 || (deps.length === 1 && deps[0] === steps[i - 1].id);
  return steps.filter((_, j) => j !== i).map(s =>
    s === next && !s.after ? (samePrevious ? s : { ...s, after: deps.filter(id => id !== s.id) })
    : !s.after?.includes(gone.id) ? s
    : { ...s, after: [...new Set(s.after.flatMap(id => id === gone.id ? deps : [id]))].filter(id => id !== s.id) });
}

/* "5 min hands-on, then 45 to 60 min: seitan simmers" */
export function stepTimes(s){
  const active = s.active > 0 ? `${s.active} min hands-on` : '';
  if (!(s.wait > 0)) return active;
  const mins = `${s.wait}${s.waitMax > s.wait ? ` to ${s.waitMax}` : ''} min`;
  const wait = s.waitLabel ? `${mins}: ${s.waitLabel}` : `${mins} waiting`;
  return active ? `${active}, then ${wait}` : wait;
}
