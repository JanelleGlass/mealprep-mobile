/* Routines tab: opens on today's combined to-do list (one-off to-dos, daily
   items, workout, cleaning), tracks completion per date as a habit history,
   and shows a weekly overview. What the list contains lives in routineplan.js and is editable;
   what has been ticked off lives here, per date, under 'routines.log'. The
   one-off to-dos are rows in the tasks table, shared with the Tasks tab. */
import { esc, dateKey, isToday, startOfDay, addDays, recipeById, ingredientById, targets, allFoodEntries, allTasks,
         collapsibleSection, openSheet, closeSheet } from './common.js';
import { S, cached, refresh, queueTask, queueTaskPatch, queueFoodEntry, deleteLogEntry } from '../store.js';
import { demoMode } from '../supa.js';
import { taskKey, findTask, toggleTask, dueLabel, openTaskSheet } from './tasks.js';
import { nextTaskDay } from '../taskdates.js';
import { itemsFor, itemTicked, toggleItem, itemDetail, spotRating, rateSpot, RATING_LEGEND } from '../practice.js';
import { createSyncedBlob } from '../syncblob.js';
import { syncPracticeTicks } from '../practicesync.js';
import { confirmDialog, askPutBack } from './pickers.js';
import { drainPantry, pantrySync } from './pantryledger.js';
import { openPlanWeek } from './plan.js';
import { openCook, cookDayPicks } from './cook.js';
import { shopText, pantryNote } from './shoplist.js';
import { trackingOf } from '../shopping.js';
import { skippedDates, entriesForDate } from './log.js';
import { SLOTS, entriesFor, removeRecipe, shoppingFor, prunePlan, weekKeyOf, weekIsPlanned,
         weekShoppingFor, tickDayStock, cookKey, cooked, markRecipeCooked,
         planReconcile, planChangedRemotely, planPush, planIsDirty } from './cookplan.js';
import { HABIT_RULE, WEEK_ORDER, DAY_ABBR, allRoutines, routineById, routinesForDow,
         stepsForDow, addRoutine, updateRoutine, setRoutineHabit, deleteRoutine, addStep, updateStep,
         deleteStep, moveStep, moveRoutine, routinePlanReconcile, routinePlanChangedRemotely,
         routinePlanPush, routinePlanIsDirty } from './routineplan.js';

const dayName = d => d.toLocaleDateString('en-US', { weekday: 'long' });
/* "every day" / "Mon · Wed · Fri" — the schedule in a section's note slot */
const dayLabel = days => !days?.length ? 'no days'
  : days.length === 7 ? 'every day' : days.map(i => DAY_ABBR[i]).join(' · ');

/* ---------- per-date completion log ----------
   Local storage is the offline-first mirror; the same object is synced to
   Supabase as a JSON value in user_preferences (key 'RoutinesLog') so a check
   made on the phone shows up on the computer and vice-versa. */
const routinesLog = createSyncedBlob({
  prefKey: 'RoutinesLog', localKey: 'routines.log', dirtyKey: 'routines.dirty',
});
const log = () => routinesLog.get();

/* tables of rows (not blobs) this tab reads: tasks, and the practice checklists
   Claude writes to */
const ROW_TABLES = ['tasks', 'practice_items', 'practice_item_ticks', 'practice_spot_ratings'];

/* on tab open: send anything pending, pull the latest, then re-render */
async function syncOpen(){
  pantrySync.msg = '';
  const tasksPull = Promise.all(ROW_TABLES.map(t => refresh(t).catch(() => {})));   // offline, or no table yet
  try {
    if (routinesLog.isDirty()) await routinesLog.push();
    if (planIsDirty()) await planPush();
    if (routinePlanIsDirty()) await routinePlanPush();
    await refresh('user_preferences');
    routinesLog.reconcile();
    planReconcile();
    routinePlanReconcile();
  } catch { /* offline — local copy stands */ }
  await tasksPull;
  prunePlan();
  renderRoutines();
  startPolling();
  drainOwed(dateKey(view.date));
  pullPractice(true);
}
/* pantry writes owed from a shopping run done offline */
window.addEventListener('online', () => { if (routinesActive()) drainOwed(dateKey(view.date)); });

/* ---------- near-live pull: while the tab is showing, poll for changes made
   on another device and repaint only when something actually changed ---------- */
const POLL_MS = 5000;
let pollTimer = null;
const routinesActive = () => document.getElementById('tab-routines')?.classList.contains('active');

/* mid-edit, or typing a to-do: a repaint now would yank the list away */
function listBusy(){
  if (view.editing) return true;
  const todoIn = document.getElementById('todoIn');
  return !!(todoIn && (todoIn.value || document.activeElement === todoIn));
}

async function pullAndApply(){
  if (!navigator.onLine) return;
  if (listBusy()) return;
  /* the blobs are skipped while we hold unsynced edits in any of them. Tasks
     are rows, and unsent task edits ride on top from the outbox, so a pull
     can't eat them — they're pulled regardless. */
  const blobsClean = !routinesLog.isDirty() && !planIsDirty() && !routinePlanIsDirty();
  const rowsNow = () => JSON.stringify(ROW_TABLES.map(t => cached(t)));
  const tasksBefore = rowsNow();
  const [, prefsOk] = await Promise.all([
    Promise.all(ROW_TABLES.map(t => refresh(t).catch(() => null))),
    blobsClean ? refresh('user_preferences').then(() => true, () => false) : false,
  ]);
  const tasksChanged = rowsNow() !== tasksBefore;
  if (!tasksChanged && !(prefsOk && (routinesLog.changedRemotely() || planChangedRemotely()
      || routinePlanChangedRemotely()))) return;  // nothing new
  if (!routinesActive()) return;
  const y = window.scrollY;
  S.onChange();                                  // renderRoutines() — reconcile() inside adopts the synced copies;
  window.scrollTo(0, y);                         // waits instead if you've started typing a to-do meanwhile
}
function startPolling(){
  if (!practiceTimer) practiceTimer = setInterval(() => {
    if (!routinesActive()){ clearInterval(practiceTimer); practiceTimer = null; return; }
    if (document.visibilityState === 'visible') pullPractice();
  }, PRACTICE_MS);
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!routinesActive()){ clearInterval(pollTimer); pollTimer = null; return; }
    if (document.visibilityState === 'visible') pullAndApply();
  }, POLL_MS);
}
/* repaint immediately when the window/tab regains focus */
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && routinesActive()){ pullAndApply(); pullPractice(); } });
window.addEventListener('focus', () => { if (routinesActive()){ pullAndApply(); pullPractice(); } });

/* ---------- practice ticks from the violin app ----------
   Practice is logged in the teaching app. This ticks the Practice steps here to
   match (js/practicesync.js): when the tab opens, when the app comes back into
   view, and about once a minute while the tab is showing. It has its own timer
   and never rides on the 5-second poll. It only adds ticks, and when it can't
   ask (offline, no answer) it does nothing and says nothing. */
const PRACTICE_MS = 60000;
const PRACTICE_GAP_MS = 5000;     // coming back into view fires two events; one run is enough
let practiceTimer = null, practiceAt = 0, practiceRun = null;
function pullPractice(opening = false){
  if (demoMode() || !navigator.onLine || practiceRun || listBusy()) return;
  if (!opening && Date.now() - practiceAt < PRACTICE_GAP_MS) return;
  practiceAt = Date.now();
  practiceRun = syncPracticeTicks({
    blob: routinesLog, today: dateKey(new Date()), pull: () => refresh('user_preferences'),
  }).then(result => {
    if (result !== 'added' || !routinesActive()) return;
    const y = window.scrollY;
    S.onChange();                                // waits, as above, if a to-do is being typed
    window.scrollTo(0, y);
  }).catch(() => {}).finally(() => { practiceRun = null; });
}

const isChecked = (dk, id) => !!(log()[dk] && log()[dk][id]);
/* earliest date with anything in the log ('YYYY-MM-DD' sorts as text) */
const firstLogKey = () => Object.keys(log()).reduce((a, k) => (!a || k < a ? k : a), null);
function toggle(dk, id){
  const l = log();
  if (!l[dk]) l[dk] = {};
  if (l[dk][id]) delete l[dk][id]; else l[dk][id] = true;
  if (!Object.keys(l[dk]).length) delete l[dk];
  routinesLog.save();
}

/* ---------- steps that log food ----------
   A step with `food` adds it to that day's food log when it's ticked and takes
   it off when it's unticked. The entry's client_id is fixed per day and step,
   so ticking on two devices, or again after a sync, can't log it twice: the
   outbox upserts on client_id and ignores one that's already there. If the
   day already has an entry by that name (logged by hand, or by Claude), the
   step is just ticked; unticking only ever removes the step's own entry. */
const stepFoodId = (dk, id) => `routine-${dk}-${id}`;
const stepFood = (dk, id) =>
  stepsForDow(new Date(dk + 'T00:00:00').getDay()).find(s => s.id === id && s.food)?.food || null;
const foodHint = food => food ? `logs ${Math.round(+food.calories || 0)} cal` : '';

function logStepFood(dk, id, checked){
  const food = stepFood(dk, id);
  if (!food?.name) return;
  const client_id = stepFoodId(dk, id);
  if (checked){
    const name = food.name.trim().toLowerCase();
    if (entriesForDate(dk).some(e => e.client_id === client_id || (e.name || '').trim().toLowerCase() === name)) return;
    queueFoodEntry({ client_id, date: dk, name: food.name,
      calories: +food.calories || 0, protein_g: +food.protein_g || 0,
      fiber_g: +food.fiber_g || 0, iron_mg: +food.iron_mg || 0, is_plant: !!food.is_plant });
  } else {
    /* asked even when this device hasn't seen the entry: another device may have logged it */
    deleteLogEntry(client_id).catch(err => S.onSync(`couldn't remove ${food.name} from the log: ${err.message}`, true));
  }
}

/* ---------- steps ----------
   Just "did you hit the goal", stored in the same routines log under a reserved
   key so it syncs with everything else. Task ids are all lowercase words, so
   '__steps' can't collide with one.

   Days recorded before this was a checkbox hold a step count instead of `true`.
   Those are still read as numbers rather than rewritten, so the history behind
   you keeps saying what actually happened. */
const STEPS_KEY = '__steps';
const stepsRecord = dk => (log()[dk] || {})[STEPS_KEY];
const stepsGoalMet = dk => {
  const v = stepsRecord(dk);
  return v === true || (typeof v === 'number' && v >= targets().stepsGoal);
};
function setStepsDone(dk, done){
  const l = log();
  if (!l[dk]) l[dk] = {};
  if (done) l[dk][STEPS_KEY] = true; else delete l[dk][STEPS_KEY];
  if (!Object.keys(l[dk]).length) delete l[dk];
  routinesLog.save();
}

/* ---------- to-dos ----------
   One-off items are rows in the tasks table (see tasks.js), shared with the
   Tasks tab and with Claude. A day's list is whatever is due that day; today's
   also picks up anything overdue, and keeps the overdue ones you tick today in
   view so they don't vanish under your finger.

   Before that table, to-dos lived in this log under the reserved '__todo' key
   as [{ id, t }], ticked as ordinary 'td…' checks. The days that have one still
   show it, read-only; nothing writes there any more. */
const TODO_KEY = '__todo';
const legacyTodos = dk => (log()[dk] || {})[TODO_KEY] || [];

function dayTasks(dk){
  const today = dateKey(new Date());
  const doneToday = t => !!t.done_at && dateKey(new Date(t.done_at)) === today;
  return allTasks()
    .filter(t => t.due === dk || (dk === today && t.due && t.due < dk && (!t.done || doneToday(t))))
    .sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : (a.created_at || '') < (b.created_at || '') ? -1 : 1);
}

/* a to-do row: tapping it ticks the task, ✎ opens its edit sheet (which is
   also where it gets deleted, behind a confirm) */
function todoRow(dk, t){
  const k = esc(taskKey(t));
  const late = t.due !== dk && dueLabel(t.due);
  return `<div class="todoRow"><button type="button" class="taskRow${t.done ? ' done' : ''}" data-tick="${k}">
      <span class="box"></span>
      <span class="tText"><span class="tTitle">${esc(t.title)}</span>${
        late ? `<span class="tDesc late">${esc(late.text)}</span>` : ''}</span>
    </button>
    <button type="button" class="edit" data-edittask="${k}" aria-label="Edit to-do">✎</button></div>`;
}
const legacyRow = (dk, t) => `<button type="button" class="taskRow${isChecked(dk, t.id) ? ' done' : ''}" disabled>
    <span class="box"></span><span class="tText"><span class="tTitle">${esc(t.t)}</span></span>
  </button>`;

/* ---------- calories ----------
   Read-only view of the Log tab's entries: calories per date, rebuilt each
   render so the habit row follows whatever has been logged. Days opted out of
   the Log's averages come along, so a day marked unrepresentative there doesn't
   count as a miss here either. */
let calByDate = new Map();
let calSkip = new Set();
function buildCalByDate(){
  calByDate = new Map();
  for (const e of allFoodEntries()){
    const k = (e.date || '').slice(0, 10);
    if (k) calByDate.set(k, (calByDate.get(k) || 0) + (+e.calories || 0));
  }
  calSkip = skippedDates();
}

/* ---------- the list for a given day ---------- */
function sectionsFor(date){
  const dow = date.getDay(), dk = dateKey(date), secs = [];

  for (const r of routinesForDow(dow)){
    const steps = r.steps || [];
    /* a routine holding a cook-plan slot shows the recipes assigned to that day.
       They hang off the step the slot is anchored to ('cook'), or the end of the
       list if that step has been deleted. */
    const rows = r.slot ? recipeRows(dk, r.slot) : [];
    const anchor = r.slot === 'cook' ? steps.findIndex(s => s.id === 'cook') : -1;
    const tasks = [];
    steps.forEach((s, i) => {
      tasks.push({ id: s.id, t: r.numbered ? `${i + 1}. ${s.t}` : s.t, d: s.d || undefined,
        food: s.food || null, items: itemsFor(s.id, dk) });
      if (i === anchor) tasks.push(...rows);
    });
    if (rows.length && anchor < 0) tasks.push(...rows);

    secs.push({ key: r.id, routine: r, title: r.title, note: r.note, hue: r.hue,
      tips: r.tips?.length ? r.tips : null, groups: [{ tasks }],
      foot: r.slot ? cookedChips(dk, r.slot) + removeChips(dk, r.slot) : '' });
  }

  const shopping = shoppingFor(dk, shopTicked(dk));
  const ws = weekKeyOf(dk);
  if (weekIsPlanned(ws) && Object.keys(SLOTS).some(s => entriesFor(dk, s).length)){
    const open = weekShoppingFor(ws).filter(x => !x.got && !x.covered && !x.optional).length;
    secs.push({ key: 'shopping', title: 'Shopping', note: 'with the week’s list', groups: [{ tasks: [] }],
      foot: `<div class="quickRow"><button type="button" class="quickChip" data-goweek="${ws}">${
        open ? `${open} still to buy` : 'nothing left to buy'} · open the week list in Plan</button></div>` });
  }
  if (shopping.length){
    const covered = shopping.filter(x => x.covered).length;
    secs.push({
      key: 'shopping',
      title: 'Shopping',
      note: covered ? `${covered} of ${shopping.length} already in the pantry`
            : shopping.length === 1 ? '1 item' : `${shopping.length} items`,
      countInProgress: false,          // a 25-item grocery run shouldn't read "3 / 41 done"
      groups: [{ tasks: shopping.map(x => {
        const id = `sh:${x.ingredient_id}`;
        return { id, ...shopText(x) };
      }) }],
      foot: pantryNote(),
    });
  }
  return secs;
}

/* indented rows for the recipes assigned to a slot */
function recipeRows(dk, slot){
  const known = cached('recipes');    // null when the cache has never been filled
  return entriesFor(dk, slot).map(e => {
    const r = recipeById(+e.r);
    if (!r) return known ? { id: `rc:${slot}:${+e.r}`, t: `⚠ removed recipe #${+e.r}`, child: true } : null;
    const m = Number(e.m) || 1;
    return { id: `rc:${slot}:${r.id}`, child: true, t: r.name,
      d: `${m === 1 ? '1 batch' : m + ' batches'} · ${Math.round((r.servings || 1) * m)} servings` };
  }).filter(Boolean);
}

/* marking a recipe cooked takes its ingredients out of the pantry, so it's its
   own button rather than a side effect of ticking the row */
function cookedChips(dk, slot){
  const chips = entriesFor(dk, slot).map(e => {
    const r = recipeById(+e.r);
    if (!r) return '';
    const key = cookKey(slot, r.id), on = cooked(dk, key);
    return `<button type="button" class="quickChip${on ? ' on' : ''}" data-cooked="${key}" aria-pressed="${on}">${
      on ? `✓ cooked ${esc(r.name)} · undo` : `mark cooked: ${esc(r.name)}`}</button>`;
  }).join('');
  const n = cookDayPicks(dk, slot).length;
  const go = n ? `<div class="quickRow"><button type="button" class="quickChip" data-cookday="${slot}">🍳 ${n > 1 ? 'cook these together' : 'cook this'}</button></div>` : '';
  return chips ? `${go}<div class="quickRow">${chips}</div>${shoppingFor(dk, shopTicked(dk)).length ? '' : pantryNote()}` : '';
}

/* a ✕ can't live inside a taskRow (it's already a <button>), so removal lives
   in a chip row under the list */
function removeChips(dk, slot){
  const known = cached('recipes');
  const chips = entriesFor(dk, slot).map(e => {
    const r = recipeById(+e.r);
    const label = r ? r.name : (known ? `removed recipe #${+e.r}` : null);
    if (label === null) return '';
    return `<button class="rmChip" data-rmrec="${slot}:${+e.r}" data-rname="${esc(label)}">✕ ${esc(label)}</button>`;
  }).join('');
  return chips ? `<div class="quickRow">${chips}</div>` : '';
}

/* ---------- habit history ---------- */
/* returns 'done' | 'miss' | 'off' for a habit on a date */
function habitStatus(dk, habit){
  const d = startOfDay(new Date(dk + 'T00:00:00'));

  /* the two measured habits: 'off' means no data for that day, not "no plan" */
  if (habit === 'calories'){
    if (calSkip.has(dk)) return 'off';                  // skipped in the Log's averages
    const cal = calByDate.get(dk) || 0;
    if (!cal) return 'off';
    return cal <= targets().calMax ? 'done' : 'miss';   // in range or under counts
  }
  if (habit === 'steps'){
    const v = stepsRecord(dk);
    if (v === undefined) return 'off';               // nothing said either way
    if (v === true) return 'done';
    return v >= targets().stepsGoal ? 'done' : 'miss';   // a count from before the checkbox
  }

  /* the rest come from whatever steps carry that habit tag on that weekday, so
     editing the routines moves the tracker with them. Nothing scheduled that
     day (or the tag edited away entirely) reads as 'off', same as before. */
  const ids = stepsForDow(d.getDay()).filter(s => s.habit === habit).map(s => s.id);
  if (!ids.length) return 'off';
  /* before the first day anything was ticked, nothing was being tracked yet —
     otherwise scrolling back (or the year view) is a wall of misses */
  const first = firstLogKey();
  if (!first || dk < first) return 'off';
  const checked = ids.filter(id => isChecked(dk, id)).length;
  const rule = HABIT_RULE[habit] || 'all';
  const complete = rule === 'any' ? checked > 0
    : rule === 'most' ? checked >= Math.ceil(ids.length * 0.75)
    : checked === ids.length;
  return complete ? 'done' : 'miss';
}
/* n days ending `back` days before today */
function lastDates(n, back = 0){
  const out = [], base = startOfDay(new Date());
  base.setDate(base.getDate() - back);
  for (let i = n - 1; i >= 0; i--){ const x = new Date(base); x.setDate(x.getDate() - i); out.push(x); }
  return out;
}

/* ---------- per-day section state ----------
   Sections are open by default — the list is the point of the tab. Folding one
   away is a decision about that day's list, so it is remembered per date and
   survives a reload; a new day starts open again. Deliberately local rather
   than part of the synced blob: this is how the list is arranged on this
   device, not something the other one should inherit. */
const SEC_KEY = 'routines.sections';
const SEC_KEEP_DAYS = 14;
const loadSecState = () => { try { return JSON.parse(localStorage.getItem(SEC_KEY)) || {}; } catch { return {}; } };
function saveSecState(all){
  const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - SEC_KEEP_DAYS);
  for (const k of Object.keys(all)) if (k < dateKey(cutoff)) delete all[k];
  try { localStorage.setItem(SEC_KEY, JSON.stringify(all)); } catch { /* private mode */ }
}
/* undefined means "never touched today" — the caller applies the default */
const secOpen = (dk, key) => (loadSecState()[dk] || {})[key];
function setSecOpen(dk, key, open){
  const all = loadSecState();
  (all[dk] ??= {})[key] = open;
  saveSecState(all);
}
/* back to the default, rather than pinning it open at today's default value */
function clearSecOpen(dk, key){
  const all = loadSecState();
  if (!all[dk]) return;
  delete all[dk][key];
  if (!Object.keys(all[dk]).length) delete all[dk];
  saveSecState(all);
}

/* ---------- view ---------- */
/* histBack: how many days before today the habit tracker's window ends */
const view = { date: startOfDay(new Date()), tipsOpen: false, editing: false, histBack: 0 };
export function routinesFocusToday(){ view.date = startOfDay(new Date()); syncOpen(); }

/* "logs 138 cal" under a step that logs food, so it's clear what ticking does */
const foodTag = food => food ? `<span class="tDesc tFood" title="${esc(food.name)}">${foodHint(food)}</span>` : '';

/* ids are always a literal prefix + a row id, so they're safe unescaped */
function taskRow(dk, t){
  if (t.items?.length) return itemStepRow(dk, t);
  const cls = 'taskRow' + (isChecked(dk, t.id) ? ' done' : '') + (t.child ? ' child' : '') + (t.flag ? ' ' + t.flag : '');
  return `<button type="button" class="${cls}" data-check="${t.id}">
    <span class="box"></span>
    <span class="tText"><span class="tTitle">${esc(t.t)}</span>${t.d ? `<span class="tDesc">${esc(t.d)}</span>` : ''}${foodTag(t.food)}</span>
  </button>`;
}

/* a step with a practice checklist under it: the box ticks the step, the title
   opens or closes the checklist (closed until you open it, remembered per day
   like the sections), and the count says how many items are ticked. Ticking
   the last item ticks the step too. */
function itemStepRow(dk, t){
  const items = t.items, n = items.filter(it => itemTicked(it.id, dk)).length;
  const open = secOpen(dk, 'pi:' + t.id) ?? false;
  const cls = 'taskRow' + (isChecked(dk, t.id) ? ' done' : '');
  return `<div class="piStep"><div class="todoRow">
      <button type="button" class="${cls} piBox" data-check="${t.id}" aria-label="Tick ${esc(t.t)}"><span class="box"></span></button>
      <button type="button" class="${cls} piHead" data-pexp="${t.id}" aria-expanded="${open}">
        <span class="tText"><span class="tTitle">${esc(t.t)}</span>${t.d ? `<span class="tDesc">${esc(t.d)}</span>` : ''}${foodTag(t.food)}</span>
        <span class="piCount">${n}/${items.length}</span><span class="piChev">${open ? '▾' : '▸'}</span>
      </button></div>${open ? items.map(it => practiceItemRow(dk, t.id, it)).join('') : ''}
    </div>`;
}

/* One practice item. The box and title (with the information lines) are one
   button that ticks the item. Numbered spots, when the detail has any, sit
   under it as their own rows, each with five round rating buttons, since a
   button can't hold other buttons. Rating never ticks the item, and past days'
   ratings are left out so they don't sway today's. An item with no spots is
   the single button it always was. */
function practiceItemRow(dk, stepId, it){
  const { info, spots } = itemDetail(it);
  const id = esc(it.id);
  const desc = info.map(l => `<span class="piLine${l.bullet ? ' piBullet' : ''}">${esc(l.text)}</span>`).join('');
  const head = `<button type="button" class="taskRow child${itemTicked(it.id, dk) ? ' done' : ''}" data-ptick="${id}" data-pstep="${stepId}">
      <span class="box"></span>
      <span class="tText"><span class="tTitle">${esc(it.title)}</span>${desc ? `<span class="tDesc piDesc">${desc}</span>` : ''}</span>
    </button>`;
  if (!spots.length) return head;
  return `<div class="piItem">${head}
    <div class="piSpots">
      <div class="piLegend">${esc(RATING_LEGEND)}</div>
      ${spots.map(s => {
        const r = spotRating(it.id, dk, s.n);
        return `<div class="piSpot${r ? ' rated' : ''}">
          <span class="piSpotText"><span class="piSpotN">${s.n}.</span> ${esc(s.text)}</span>
          <span class="piRates" role="radiogroup" aria-label="Rate spot ${s.n}">${[1, 2, 3, 4, 5].map(k =>
            `<button type="button" class="piRate${r === k ? ' on' : ''}" role="radio" aria-checked="${r === k}" aria-label="${k}" data-rate="${id}|${s.n}|${k}">${k}</button>`).join('')}</span>
        </div>`;
      }).join('')}
    </div></div>`;
}

/* the same row while editing: tap the text to rename it, arrows to move it, ✕ to
   drop it. None of that can sit inside taskRow (already a button), so this is
   its own layout. */
function editStepRow(rid, s, num, i, n){
  return `<div class="editRow">
    <button type="button" class="eName" data-editstep="${rid}|${s.id}">
      <span class="tTitle">${num ? num + '. ' : ''}${esc(s.t)}</span>
      ${s.d ? `<span class="tDesc">${esc(s.d)}</span>` : ''}${foodTag(s.food)}
    </button>
    <span class="mvCol">
      <button type="button" class="mv" data-mvstep="${rid}|${s.id}|-1"${i === 0 ? ' disabled' : ''} aria-label="Move up">↑</button>
      <button type="button" class="mv" data-mvstep="${rid}|${s.id}|1"${i === n - 1 ? ' disabled' : ''} aria-label="Move down">↓</button>
    </span>
    <button type="button" class="del" data-rmstep="${rid}|${s.id}" aria-label="Remove step">✕</button>
  </div>`;
}

/* ---------- editors ---------- */
/* routine === null creates one */
/* what a routine currently counts toward: one tag shared by every step, ''
   for none, or null when its steps disagree (Daily: devotions + supplements) */
function routineHabit(r){
  const tags = new Set((r.steps || []).map(s => s.habit || ''));
  if (!tags.size) return r.habit || '';
  return tags.size === 1 ? [...tags][0] : null;
}

function routineSheet(routine){
  const draft = routine
    ? { title: routine.title, days: [...(routine.days || [])], note: routine.note || '', habit: routineHabit(routine) }
    : { title: '', days: [], note: '', habit: '' };
  const startHabit = draft.habit;
  /* measured habits (calories, steps) aren't fed by checkboxes, so they aren't offered */
  const taggable = HABITS.filter(([, h]) => h in HABIT_RULE);
  const body = openSheet(routine ? 'Edit routine' : 'New routine', '');

  function draw(msg){
    body.innerHTML = `
      <span class="miniLabel">title</span>
      <input type="text" id="rtTitle" value="${esc(draft.title)}" placeholder="e.g. Evening reset">
      <span class="miniLabel">note (optional)</span>
      <input type="text" id="rtNote" value="${esc(draft.note)}" placeholder="e.g. + jumps">
      <span class="miniLabel">days it shows up</span>
      <div class="quickRow dayChips">${DAY_ABBR.map((d, i) =>
        `<button type="button" class="quickChip dayChip${draft.days.includes(i) ? ' on' : ''}" data-day="${i}">${d}</button>`).join('')}</div>
      <span class="miniLabel">counts toward habit</span>
      <div class="quickRow dayChips">${[['None', ''], ...taggable].map(([label, h]) =>
        `<button type="button" class="quickChip${draft.habit === h ? ' on' : ''}" data-habit="${h}">${esc(label)}</button>`).join('')}</div>
      ${draft.habit === null ? '<div class="cSub">its steps count toward different habits — picking one applies it to every step</div>' : ''}
      <div class="macros" id="rtMsg">${esc(msg || '')}</div>
      <div class="btnRow">
        <button class="cancel" id="rtCancel">cancel</button>
        <button class="save" id="rtSave">save</button>
      </div>`;

    body.querySelector('#rtTitle').addEventListener('input', e => draft.title = e.target.value);
    body.querySelector('#rtNote').addEventListener('input', e => draft.note = e.target.value);
    body.querySelectorAll('[data-day]').forEach(b => b.addEventListener('click', () => {
      const i = +b.getAttribute('data-day');
      draft.days = draft.days.includes(i) ? draft.days.filter(x => x !== i) : [...draft.days, i].sort();
      draw();
    }));
    body.querySelectorAll('[data-habit]').forEach(b => b.addEventListener('click', () => {
      draft.habit = b.getAttribute('data-habit');
      draw();
    }));
    body.querySelector('#rtCancel').addEventListener('click', () => { closeSheet(); renderRoutines(); });
    body.querySelector('#rtSave').addEventListener('click', () => {
      if (!draft.title.trim()) return draw('give it a title');
      if (!draft.days.length) return draw('pick at least one day');
      const patch = { title: draft.title.trim(), days: draft.days, note: draft.note.trim() };
      const r = routine ? (updateRoutine(routine.id, patch), routine)
        : addRoutine(patch);           // new sections are open by default
      /* only when it was actually changed — saving Daily untouched must not
         flatten its mixed tags */
      if (draft.habit !== startHabit && draft.habit !== null) setRoutineHabit(r.id, draft.habit);
      closeSheet();
      renderRoutines();
    });
  }
  draw();
}

/* step === null adds one to the routine */
const FOOD_FIELDS = [['calories', 'cal', '1'], ['protein_g', 'protein g', '0.1'],
                     ['fiber_g', 'fiber g', '0.1'], ['iron_mg', 'iron mg', '0.1']];
function stepSheet(routineId, step){
  const draft = step ? { t: step.t, d: step.d || '' } : { t: '', d: '' };
  /* the food as typed (numbers stay strings until save), or null for none */
  draft.food = step?.food ? { ...step.food, name: step.food.name || '',
    ...Object.fromEntries(FOOD_FIELDS.map(([k]) => [k, String(step.food[k] ?? '')])) } : null;
  const body = openSheet(step ? 'Edit step' : 'New step', '');

  function foodSection(){
    if (!draft.food) return `
      <span class="miniLabel">logs food when checked (optional)</span>
      <div class="quickRow"><button type="button" class="quickChip" id="stFoodAdd">+ add food</button></div>`;
    const f = draft.food;
    return `
      <span class="miniLabel">logs food when checked</span>
      <input type="text" id="stFoodName" value="${esc(f.name)}" placeholder="e.g. Morning shake">
      <div class="row grid4">${FOOD_FIELDS.map(([k, label, inc]) =>
        `<div><span class="miniLabel">${label}</span><input type="number" data-food="${k}" value="${esc(f[k])}" min="0" step="${inc}" inputmode="decimal"></div>`).join('')}</div>
      <label class="plantCheck"><input type="checkbox" id="stFoodPlant"${f.is_plant ? ' checked' : ''}> counts toward 30 plants this week</label>
      <div class="quickRow"><button type="button" class="quickChip" id="stFoodClear">✕ don't log food</button></div>`;
  }

  function draw(msg){
    body.innerHTML = `
      <span class="miniLabel">step</span>
      <input type="text" id="stTitle" value="${esc(draft.t)}" placeholder="e.g. Wipe the counters">
      <span class="miniLabel">detail (optional)</span>
      <input type="text" id="stDesc" value="${esc(draft.d)}" placeholder="shown under the step">
      ${foodSection()}
      <div class="macros" id="stMsg">${esc(msg || '')}</div>
      <div class="btnRow">
        <button class="cancel" id="stCancel">cancel</button>
        <button class="save" id="stSave">save</button>
      </div>`;

    body.querySelector('#stTitle').addEventListener('input', e => draft.t = e.target.value);
    body.querySelector('#stDesc').addEventListener('input', e => draft.d = e.target.value);
    body.querySelector('#stFoodAdd')?.addEventListener('click', () => {
      draft.food = { name: '', calories: '', protein_g: '', fiber_g: '', iron_mg: '', is_plant: false };
      draw();
      body.querySelector('#stFoodName').focus();
    });
    body.querySelector('#stFoodClear')?.addEventListener('click', () => { draft.food = null; draw(); });
    body.querySelector('#stFoodName')?.addEventListener('input', e => draft.food.name = e.target.value);
    body.querySelectorAll('[data-food]').forEach(i => i.addEventListener('input', e =>
      draft.food[i.getAttribute('data-food')] = e.target.value));
    body.querySelector('#stFoodPlant')?.addEventListener('change', e => draft.food.is_plant = e.target.checked);
    body.querySelector('#stCancel').addEventListener('click', () => { closeSheet(); renderRoutines(); });
    body.querySelector('#stSave').addEventListener('click', () => {
      if (!draft.t.trim()) return draw('give the step a name');
      let food = null;
      if (draft.food){
        if (!draft.food.name.trim()) return draw('give the food a name, or take it off');
        food = { name: draft.food.name.trim() };
        for (const [k, label] of FOOD_FIELDS){
          const v = String(draft.food[k]).trim() === '' ? 0 : +draft.food[k];
          if (!(v >= 0)) return draw(`${label} must be a number, 0 or more`);
          food[k] = v;
        }
        food.is_plant = !!draft.food.is_plant;
      }
      const patch = { t: draft.t.trim(), d: draft.d.trim() };
      if (step) updateStep(routineId, step.id, { ...patch, food });
      else addStep(routineId, { ...patch, food });
      closeSheet();
      renderRoutines();
    });
  }
  draw();
}

/* settle this day's ticked shopping, and anything else owed, with the pantry */
const shopTicked = dk => ing => isChecked(dk, `sh:${ing}`);
const drainOwed = dk => drainPantry(dk, shopTicked(dk));

/* One letter per column, sharing the habit rows' grid so it lines up with the
   cells below without knowing their width. */
function dayLetterRow(dates){
  const cells = dates.map(d =>
    `<span class="hDay${isToday(d) ? ' today' : ''}">${'SMTWTFS'[d.getDay()]}</span>`).join('');
  return `<div class="habitRow hHead"><span class="hLabel"></span><div class="hDots">${cells}</div></div>`;
}

function historyRow(label, habit, dates){
  const cells = dates.map(d => {
    const dk = dateKey(d), st = habitStatus(dk, habit);
    return `<button type="button" class="hCell ${st}${isToday(d) ? ' today' : ''}" data-goto="${dk}"
      title="${dk}${st === 'off' ? '' : ' · ' + st}"></button>`;
  }).join('');
  return `<div class="habitRow h-${habit}"><span class="hLabel">${esc(label)}</span><div class="hDots">${cells}</div></div>`;
}

/* the habits whose routines go above the to-dos on the day's list */
const TODO_AFTER = ['vitamins', 'devotions', 'practice', 'workout'];
const HABITS = [['Supplements', 'vitamins'], ['Devotions', 'devotions'], ['Practice', 'practice'],
  ['Calories', 'calories'], ['Steps', 'steps'], ['Workout', 'workout'], ['Cleaning', 'cleaning']];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtShort = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/* ---------- a whole year of one habit ----------
   A month per row, a day of the month per column, so any date is found by
   reading across. One habit at a time — seven of these stacked would be a
   wall. Tapping a day opens it, same as the 14-day grid. */
const yearView = { habit: 'vitamins', year: new Date().getFullYear() };
function yearSheet(){
  const body = openSheet('Habit year', '');
  function draw(){
    const { habit, year } = yearView;
    const todayKey = dateKey(new Date());
    let done = 0, miss = 0;
    const rows = MONTHS.map((m, mi) => {
      const len = new Date(year, mi + 1, 0).getDate();
      let cells = '';
      for (let day = 1; day <= 31; day++){
        if (day > len){ cells += '<span></span>'; continue; }
        const dk = `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (dk > todayKey){ cells += '<span class="hCell future"></span>'; continue; }
        const st = habitStatus(dk, habit);
        if (st === 'done') done++; else if (st === 'miss') miss++;
        cells += `<button type="button" class="hCell ${st}${dk === todayKey ? ' today' : ''}" data-ygoto="${dk}" title="${dk}${st === 'off' ? '' : ' · ' + st}"></button>`;
      }
      return `<span class="yMonth">${m}</span>${cells}`;
    }).join('');
    const tracked = done + miss;
    const thisYear = new Date().getFullYear();
    body.innerHTML = `
      <div class="quickRow">${HABITS.map(([label, h]) =>
        `<button type="button" class="quickChip${h === habit ? ' on' : ''}" data-yhabit="${h}">${esc(label)}</button>`).join('')}</div>
      <div class="datenav yNav">
        <button data-ynav="-1" aria-label="Previous year">←</button>
        <div class="dateLabel"><span>${year}</span></div>
        <button data-ynav="1" aria-label="Next year"${year >= thisYear ? ' disabled' : ''}>→</button>
      </div>
      <div class="cSub yStat">${tracked
        ? `done ${done} of ${tracked} tracked days · ${Math.round(done / tracked * 100)}%`
        : 'nothing tracked this year'}</div>
      <div class="yearGrid h-${habit}">${rows}</div>
      <div class="hLegend"><span class="hCell done"></span> done <span class="hCell miss"></span> missed <span class="hCell off"></span> not scheduled / no data — tap a day to open it</div>`;

    body.querySelectorAll('[data-yhabit]').forEach(b => b.addEventListener('click', () => {
      yearView.habit = b.getAttribute('data-yhabit'); draw();
    }));
    body.querySelectorAll('[data-ynav]').forEach(b => b.addEventListener('click', () => {
      yearView.year += +b.getAttribute('data-ynav'); draw();
    }));
    body.querySelectorAll('[data-ygoto]').forEach(b => b.addEventListener('click', () => {
      view.date = startOfDay(new Date(b.getAttribute('data-ygoto') + 'T00:00:00'));
      closeSheet();
      renderRoutines();
      window.scrollTo(0, 0);
    }));
  }
  draw();
}

export function renderRoutines(){
  routinesLog.reconcile();
  planReconcile();
  routinePlanReconcile();
  buildCalByDate();
  const root = document.getElementById('routinesRoot');
  const dk = dateKey(view.date);
  const sections = sectionsFor(view.date);
  const todos = dayTasks(dk);
  const legacy = legacyTodos(dk);
  const allIds = sections.filter(s => s.countInProgress !== false)
    .flatMap(s => s.groups.flatMap(g => g.tasks.map(t => t.id)))
    .concat(legacy.map(t => t.id));
  const done = allIds.filter(id => isChecked(dk, id)).length + todos.filter(t => t.done).length;
  const total = allIds.length + todos.length;
  const today = isToday(view.date);

  /* date nav */
  let html = `<div class="datenav">
    <button data-nav="prev" aria-label="Previous day">←</button>
    <div class="dateLabel"><span>${esc(dayName(view.date))}</span>
      <span class="dateSub">${view.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}${today ? ' · today' : ''}</span>
      ${today ? '' : '<button type="button" class="todayBtn show" data-nav="today">↩ today</button>'}</div>
    <button data-nav="next" aria-label="Next day">→</button>
  </div>`;

  html += `<div class="dayProg">${done} / ${total} done</div>
    <div class="quickRow rEditRow">
      <button type="button" class="quickChip${view.editing ? ' on' : ''}" id="rEdit">${
        view.editing ? '✓ done editing' : '✎ edit routines'}</button>
    </div>`;

  /* the single list, in sections. Sections start open and stay however you last
     left them for this date; ticking the last box in one folds it away, and
     unticking gives it back. Editing forces them all open, since a hidden
     section is a section you can't fix. */
  const openState = new Map();         // section key → open, for the click handler
  const sectionOf = new Map();         // task id → section key
  const sectionIds = new Map();        // section key → its task ids
  const routineSecs = sections.filter(s => s.routine);   // Shopping is generated, not a routine

  /* to-dos: always there (even empty) so there's somewhere to add one. They come
     after the habit routines (Daily, Practice, the day's workout) and ahead of
     the chores; a day with none of those starts with them. Found by habit tag,
     not title, so renaming or reordering routines moves them along.
     Deliberately left out of sectionOf — finishing them shouldn't fold away the
     box you'd type the next one into. The ✎ can't live inside taskRow (already
     a button), so each row wraps it. */
  const leadsTodos = r => !!r && [r.habit, ...(r.steps || []).map(s => s.habit)]
    .some(h => TODO_AFTER.includes(h));
  let todoAfter = -1;
  sections.forEach((s, i) => { if (leadsTodos(s.routine)) todoAfter = i; });
  const todoCount = todos.length + legacy.length;
  const todoDone = todos.filter(t => t.done).length + legacy.filter(t => isChecked(dk, t.id)).length;
  const unfinished = todos.filter(t => !t.done);
  /* the next day, stepping over Saturday (the rest day): Friday's go to Sunday */
  const moveTo = nextTaskDay(dk);
  const moveToDate = startOfDay(new Date(moveTo + 'T00:00:00'));
  const moveLabel = today && moveTo === dateKey(addDays(view.date, 1)) ? 'tomorrow' : dayName(moveToDate);
  const todoOpen = secOpen(dk, 'todo') ?? true;
  openState.set('todo', todoOpen);
  const todoHtml = collapsibleSection('todo', 'To-Do', todoOpen, `<div class="card taskList sec-todo">${
      legacy.map(t => legacyRow(dk, t)).join('')}${todos.map(t => todoRow(dk, t)).join('')}
      <form class="todoAdd" id="todoForm" autocomplete="off">
        <input type="text" id="todoIn" maxlength="200" placeholder="add a to-do for ${esc(today ? 'today' : dayName(view.date))}" enterkeyhint="done">
        <button type="submit" class="quickChip">＋ add</button>
      </form>${unfinished.length ? `
      <div class="quickRow"><button type="button" class="quickChip" id="todoMove">↪ move ${
        unfinished.length === 1 ? 'unfinished to-do' : `${unfinished.length} unfinished`} to ${moveLabel}</button></div>` : ''}
    </div>`, { note: todoCount ? '' : 'nothing yet',
      count: todoOpen || !todoCount ? '' : `${todoDone} / ${todoCount}` });
  if (todoAfter < 0) html += todoHtml;

  sections.forEach((sec, i) => {
    const hue = sec.hue ? ` sec-${sec.hue}` : '';
    const ids = sec.groups.flatMap(g => g.tasks.map(t => t.id));
    ids.forEach(id => sectionOf.set(id, sec.key));
    sectionIds.set(sec.key, ids);
    const secDone = ids.filter(id => isChecked(dk, id)).length;
    const open = view.editing || (secOpen(dk, sec.key) ?? true);
    openState.set(sec.key, open);
    const r = sec.routine;             // absent on Shopping, which is generated

    let body = '';
    if (sec.tips){
      body += `<details class="card rTips" id="cleanTips"${view.tipsOpen ? ' open' : ''}>
        <summary class="rTipsHead">How this order saves steps</summary>${
        sec.tips.map(t => `<div class="rTip">${esc(t)}</div>`).join('')}</details>`;
    }
    if (view.editing && r){
      const steps = r.steps || [];
      const ri = routineSecs.indexOf(sec);
      body += `<div class="card taskList${hue}">${
        steps.map((s, i) => editStepRow(r.id, s, r.numbered ? i + 1 : 0, i, steps.length)).join('')
        || '<div class="cSub">no steps yet</div>'}
        <div class="quickRow">
          <button class="quickChip" data-addstep="${r.id}">＋ step</button>
          <button class="quickChip" data-mvroutine="${r.id}|-1"${ri === 0 ? ' disabled' : ''}>↑ up</button>
          <button class="quickChip" data-mvroutine="${r.id}|1"${ri === routineSecs.length - 1 ? ' disabled' : ''}>↓ down</button>
          <button class="quickChip" data-rmroutine="${r.id}">✕ delete routine</button>
        </div></div>`;
    } else {
      body += `<div class="card taskList${hue}">${sec.groups.map(g =>
        (g.sub ? `<div class="rSub">${esc(g.sub)}</div>` : '') +
        g.tasks.map(t => taskRow(dk, t)).join('')
      ).join('')}${sec.foot ?? ''}</div>`;
    }

    /* While editing, the heading IS the way to rename a routine — collapsing is
       pointless here (everything is forced open), and a chip at the foot of an
       eleven-step list is a long way from the title it renames. */
    html += view.editing && r
      ? `<button type="button" class="sectionTitle secHead secTitleEdit${hue}" data-editroutine="${r.id}">
           <span class="secName">${esc(sec.title)}</span>
           <span class="rNote">${esc(dayLabel(r.days))}</span>
           <span class="secChev">✎</span>
         </button>
         <div class="secBody">${body}</div>`
      : collapsibleSection(sec.key, sec.title, open, body,
          { hue: sec.hue, note: sec.note,
            count: open || !ids.length ? '' : `${secDone} / ${ids.length}` });
    if (i === todoAfter) html += todoHtml;
  });

  /* routines that don't land on this day are invisible here, so editing needs a
     way in to all of them */
  if (view.editing){
    const offToday = allRoutines().filter(r => !(r.days || []).includes(view.date.getDay()));
    html += `<div class="card rEditCard">
      <button class="addBtn" id="rNew">＋ new routine</button>
      ${offToday.length ? `<div class="cSub" style="margin-top:10px;">not on ${esc(dayName(view.date))}s — tap to edit</div>
      <div class="quickRow">${offToday.map(r =>
        `<button class="quickChip" data-editroutine="${r.id}">${esc(r.title)}<span class="chipDays"> ${esc(dayLabel(r.days))}</span></button>`).join('')}</div>` : ''}
    </div>`;
  }

  /* steps for the day shown — one box, since nothing counts them for us */
  const T = targets();
  const stepsRec = stepsRecord(dk);
  const stepsMet = stepsGoalMet(dk);
  const stepsOpen = secOpen(dk, 'steps') ?? true;
  openState.set('steps', stepsOpen);
  html += collapsibleSection('steps', 'Steps', stepsOpen, `<div class="card taskList sec-steps">
      <button type="button" class="taskRow${stepsMet ? ' done' : ''}" id="stepsChk">
        <span class="box"></span>
        <span class="tText"><span class="tTitle">Hit ${T.stepsGoal.toLocaleString()} steps</span>${
          typeof stepsRec === 'number'
            ? `<span class="tDesc">recorded earlier as ${stepsRec.toLocaleString()} steps</span>` : ''}</span>
      </button>
    </div>`, { hue: 'steps', note: `goal ${T.stepsGoal.toLocaleString()}`,
      /* closed by default, so say on the heading whether the box is ticked */
      count: !stepsOpen && stepsMet ? '✓' : '' });

  /* habit tracker — always open: it's the reason to come back to this tab */
  /* the window steps back two weeks at a time; the year sheet is for anything
     further than a few taps */
  const hDates = lastDates(14, view.histBack);
  html += `<div class="sectionTitle">Habit tracker<span class="rNote">${
      view.histBack ? `${fmtShort(hDates[0])} – ${fmtShort(hDates[13])}` : 'last 14 days'}</span></div>
    <div class="card">
      <div class="hNav">
        <button type="button" class="quickChip" data-hnav="14" aria-label="Two weeks earlier">←</button>
        ${view.histBack ? '<button type="button" class="quickChip" data-hnav="0">↩ today</button>' : ''}
        <button type="button" class="quickChip" data-hnav="-14" aria-label="Two weeks later"${view.histBack ? '' : ' disabled'}>→</button>
        <button type="button" class="quickChip hYear" id="hYear">▦ whole year</button>
      </div>
      ${dayLetterRow(hDates)}
      ${HABITS.map(([label, h]) => historyRow(label, h, hDates)).join('')}
      <div class="hLegend"><span class="hCell done"></span> done <span class="hCell miss"></span> missed <span class="hCell off"></span> not scheduled / no data — tap a day to open it</div>
      <div class="cSub">Calories counts a day done when the Log total is at or under ${T.calMax.toLocaleString()}${T.calMin < T.calMax ? ' — in range or under' : ', the daily target'}. Steps counts a day done when you tick the box; days you leave alone stay blank rather than counting as a miss. Days skipped in the Log's averages don't count either way. Both goals live in Settings → Daily targets.</div>
    </div>`;

  /* weekly overview — the one section that stays closed by default: it's the
     same reference every day, not part of today's list */
  const weekOpen = secOpen(dk, 'week') ?? false;
  openState.set('week', weekOpen);
  html += collapsibleSection('week', 'This week', weekOpen, WEEK_ORDER.map((nm, dow) => {
    const items = routinesForDow(dow).map(r =>
      r.note ? `${r.title} ${r.note.startsWith('+') ? r.note : '(' + r.note + ')'}` : r.title);
    if (!items.length) items.push('Rest');
    const isCur = nm === dayName(view.date);
    return `<div class="card dayCard${isCur ? ' isToday' : ''}">
      <div class="dName">${esc(nm)}${isCur ? '<span class="todayTag">viewing</span>' : ''}</div>
      <div class="dItems">${items.map(i => `<div class="dItem">${esc(i)}</div>`).join('')}</div></div>`;
  }).join(''));

  root.innerHTML = html;

  /* wiring */
  root.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', () => {
    const n = b.getAttribute('data-nav');
    if (n === 'today') view.date = startOfDay(new Date());
    else { const d = new Date(view.date); d.setDate(d.getDate() + (n === 'next' ? 1 : -1)); view.date = d; }
    renderRoutines();                  // another day, its own remembered state
    window.scrollTo(0, 0);
  }));
  root.querySelectorAll('[data-sec]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const k = b.getAttribute('data-sec');
    setSecOpen(dk, k, !openState.get(k));
    renderRoutines();
    window.scrollTo(0, y);
  }));

  /* ---------- editing ---------- */
  root.querySelector('#rEdit').addEventListener('click', () => {
    const y = window.scrollY;
    view.editing = !view.editing;
    renderRoutines();                        // back to however the day was left
    window.scrollTo(0, y);
  });
  root.querySelector('#rNew')?.addEventListener('click', () => routineSheet(null));
  root.querySelectorAll('[data-editroutine]').forEach(b => b.addEventListener('click', () =>
    routineSheet(routineById(b.getAttribute('data-editroutine')))));
  root.querySelectorAll('[data-rmroutine]').forEach(b => b.addEventListener('click', async () => {
    const r = routineById(b.getAttribute('data-rmroutine'));
    if (!r || !(await confirmDialog(`Delete the "${r.title}" routine and all of its steps?`))) return;
    deleteRoutine(r.id);
    renderRoutines();
  }));
  root.querySelectorAll('[data-mvroutine]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const [id, dir] = b.getAttribute('data-mvroutine').split('|');
    moveRoutine(id, +dir, view.date.getDay());
    renderRoutines();
    window.scrollTo(0, y);
  }));
  root.querySelectorAll('[data-mvstep]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const [rid, sid, dir] = b.getAttribute('data-mvstep').split('|');
    moveStep(rid, sid, +dir);
    renderRoutines();
    window.scrollTo(0, y);
  }));
  root.querySelectorAll('[data-addstep]').forEach(b => b.addEventListener('click', () =>
    stepSheet(b.getAttribute('data-addstep'), null)));
  root.querySelectorAll('[data-editstep]').forEach(b => b.addEventListener('click', () => {
    const [rid, sid] = b.getAttribute('data-editstep').split('|');
    const step = (routineById(rid)?.steps || []).find(s => s.id === sid);
    if (step) stepSheet(rid, step);
  }));
  root.querySelectorAll('[data-rmstep]').forEach(b => b.addEventListener('click', async () => {
    const [rid, sid] = b.getAttribute('data-rmstep').split('|');
    const step = (routineById(rid)?.steps || []).find(s => s.id === sid);
    if (!step || !(await confirmDialog(`Remove "${step.t}" from this routine?`))) return;
    deleteStep(rid, sid);
    renderRoutines();
  }));
  /* Finishing a section folds it away; unticking anything in it hands it back
     by dropping to the open default, rather than pinning it open — so a
     section you deliberately collapsed earlier isn't reopened behind you. */
  function foldAfter(id){
    const key = sectionOf.get(id), kin = sectionIds.get(key) || [];
    if (!key) { /* not in a folding section */ }
    else if (kin.length && kin.every(x => isChecked(dk, x))) setSecOpen(dk, key, false);
    else clearSecOpen(dk, key);
  }
  root.querySelectorAll('[data-pexp]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const k = 'pi:' + b.getAttribute('data-pexp');
    setSecOpen(dk, k, !(secOpen(dk, k) ?? false));
    renderRoutines();
    window.scrollTo(0, y);
  }));
  /* item ticks go to their own table through the outbox; the step itself is
     only ever ticked here, when the last item is, and never unticked by one */
  root.querySelectorAll('[data-ptick]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const step = b.getAttribute('data-pstep');
    toggleItem(b.getAttribute('data-ptick'), dk);
    const items = itemsFor(step, dk);
    if (!isChecked(dk, step) && items.length && items.every(it => itemTicked(it.id, dk))){
      toggle(dk, step);
      foldAfter(step);
      logStepFood(dk, step, true);
    }
    renderRoutines();
    window.scrollTo(0, y);
  }));
  /* spot ratings: a number rates the spot for the day shown, the same number
     again clears it. Saved through the outbox; the item's tick is untouched. */
  root.querySelectorAll('[data-rate]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const [itemId, n, k] = b.getAttribute('data-rate').split('|');
    const it = (cached('practice_items') || []).find(x => String(x.id) === itemId);
    const spot = it && itemDetail(it).spots.find(s => s.n === +n);
    rateSpot(itemId, dk, +n, +k, spot ? spot.text : null);
    renderRoutines();
    window.scrollTo(0, y);
  }));
  root.querySelectorAll('[data-check]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const id = b.getAttribute('data-check'), wasChecked = isChecked(dk, id);
    toggle(dk, id);
    foldAfter(id);
    renderRoutines();
    window.scrollTo(0, y);
    logStepFood(dk, id, !wasChecked);
    /* just added to the cart → put it in the pantry (unchecking never removes) */
    if (id.startsWith('sh:')){
      const ing = +id.slice(3);
      /* a staple is a level, not an amount: unticking puts the old one back */
      const stock = trackingOf(ingredientById(ing) || {}) === 'stock';
      if (stock) tickDayStock(dk, ing, !wasChecked);
      if (stock || !wasChecked) drainOwed(dk);
    }
  }));
  /* to-dos write to the tasks table through the outbox, which repaints via
     S.onChange — so these just keep the scroll where it was */
  root.querySelectorAll('[data-tick]').forEach(b => b.addEventListener('click', () => {
    const t = findTask(b.getAttribute('data-tick'));
    if (!t) return;
    const y = window.scrollY;
    toggleTask(t);
    window.scrollTo(0, y);
  }));
  root.querySelectorAll('[data-edittask]').forEach(b => b.addEventListener('click', () => {
    const t = findTask(b.getAttribute('data-edittask'));
    if (t) openTaskSheet(t);
  }));
  root.querySelector('#todoForm')?.addEventListener('submit', e => {
    e.preventDefault();
    const input = root.querySelector('#todoIn');
    const t = input.value.trim();
    if (!t) return;
    const y = window.scrollY;
    input.value = '';
    queueTask({ title: t, due: dk });
    renderRoutines();
    window.scrollTo(0, y);
    document.getElementById('todoIn')?.focus();   // keep the keyboard up for the next one
  });
  root.querySelector('#todoMove')?.addEventListener('click', () => {
    const y = window.scrollY;
    for (const t of unfinished) queueTaskPatch(t, { due: moveTo });
    window.scrollTo(0, y);
  });
  root.querySelectorAll('[data-cooked]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY, key = b.getAttribute('data-cooked');
    markRecipeCooked(dk, key, !cooked(dk, key));
    renderRoutines();
    window.scrollTo(0, y);
    drainOwed(dk);
  }));
  root.querySelectorAll('[data-cookday]').forEach(b => b.addEventListener('click', () =>
    openCook(cookDayPicks(dk, b.getAttribute('data-cookday')))));
  root.querySelector('[data-goweek]')?.addEventListener('click', e => {
    openPlanWeek(startOfDay(new Date(e.currentTarget.getAttribute('data-goweek') + 'T00:00:00')));
  });
  root.querySelectorAll('[data-rmrec]').forEach(b => b.addEventListener('click', async () => {
    const [slot, rid] = b.getAttribute('data-rmrec').split(':');
    if (!(await confirmDialog(`Remove "${b.getAttribute('data-rname')}" from this day?`, { yes: 'yes, remove' }))) return;
    const key = cookKey(slot, +rid);
    const putBack = cooked(dk, key) && await askPutBack(b.getAttribute('data-rname'));
    removeRecipe(dk, slot, +rid);
    if (putBack) markRecipeCooked(dk, key, false);
    renderRoutines();
    if (putBack) drainOwed(dk);
  }));
  root.querySelector('#stepsChk').addEventListener('click', () => {
    const y = window.scrollY;
    setStepsDone(dk, !stepsGoalMet(dk));
    renderRoutines();
    window.scrollTo(0, y);
  });
  const tips = root.querySelector('#cleanTips');
  if (tips) tips.addEventListener('toggle', () => { view.tipsOpen = tips.open; });
  root.querySelectorAll('[data-hnav]').forEach(b => b.addEventListener('click', () => {
    const y = window.scrollY;
    const n = +b.getAttribute('data-hnav');
    view.histBack = n === 0 ? 0 : Math.max(0, view.histBack + n);
    renderRoutines();
    window.scrollTo(0, y);
  }));
  root.querySelector('#hYear').addEventListener('click', () => {
    yearView.year = new Date().getFullYear();
    yearSheet();
  });
  root.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => {
    view.date = startOfDay(new Date(b.getAttribute('data-goto') + 'T00:00:00'));
    renderRoutines();
    window.scrollTo(0, 0);
  }));
}
