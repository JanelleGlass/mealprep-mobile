/* Cook mode: pick recipes, see the whole plan, then follow it step by step.
   The plan and the session are worked out in cookmode.js; this draws them,
   keeps the clock, makes the noise and syncs the session (user_preferences,
   key 'CookSession', one session at a time).

   The screen is a layer over the whole app. Closing it leaves the session
   running: a bar above the tabs leads back, and alerts still sound. */
import { cached, refresh, newClientId, S } from '../store.js';
import { createSyncedBlob } from '../syncblob.js';
import { parseDescription } from '../recipeimport.js';
import { stepTimes } from '../recipesteps.js';
import { START, cookable, planCook, newSession, isLive, settle, tick, tickLine, lastTicked, undoTick, doFirst, canStart,
         endWait, addWait, ackWait, timers, viewOf, finished, mergeSession } from '../cookmode.js';
import { esc, dateKey, addDays, recipeById } from './common.js';
import { confirmDialog } from './pickers.js';
import { SLOTS, entriesFor, cookKey, cooked, markRecipeCooked, mealCookDay } from './cookplan.js';
import { drainPantry } from './pantryledger.js';
import { mealKey, toggleMealCooked } from './markcooked.js';

const MIN = 60000;
const blob = createSyncedBlob({ prefKey: 'CookSession', localKey: 'cooksession.data', dirtyKey: 'cooksession.dirty',
  merge: mergeSession });
const OPEN = 'cooksession.open';          // this device had the screen open
const live = () => isLive(blob.get(), Date.now()) ? blob.get() : null;

const qa = s => esc(s).replace(/"/g, '&quot;');
const clock = ms => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const dayClock = ms => (dateKey(new Date(ms)) === dateKey(new Date()) ? '' :
  new Date(ms).toLocaleDateString(undefined, { weekday: 'short' }) + ' ') + clock(ms);
const span = mins => {
  const m = Math.max(0, Math.round(mins)), h = Math.floor(m / 60);
  return h ? `${h} hr${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;
};
const countdown = ms => {
  const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), two = n => String(n).padStart(2, '0');
  return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};
const freeMins = ms => `${Math.max(1, Math.ceil(ms / MIN))} min`;

/* ---------- what's on the plan ---------- */
const dayRef = (dk, recipeId) => {
  for (const slot of Object.keys(SLOTS)){
    const e = entriesFor(dk, slot).find(x => +x.r === recipeId);
    if (e && !cooked(dk, cookKey(slot, recipeId))) return { dk, key: cookKey(slot, recipeId), m: Number(e.m) || 1 };
  }
  return null;
};
/* recipe-backed meals of the coming week that still have to be cooked, each
   with what marking it cooked means: its cook day's entry, or the meal */
function toCook(){
  const from = dateKey(new Date()), to = dateKey(addDays(new Date(), 6));
  const meals = (cached('meals') || []).map(m => ({ m, dk: (m.date || '').slice(0, 10) }))
    .filter(({ m, dk }) => m.recipe_id != null && dk >= from && dk <= to && recipeById(+m.recipe_id) && !cooked(dk, mealKey(m)))
    .sort((a, b) => a.dk.localeCompare(b.dk) || (a.m.meal_type || 0) - (b.m.meal_type || 0));
  return meals.flatMap(({ m }) => {
    const day = mealCookDay(m), ref = day ? dayRef(day, +m.recipe_id) : { meal: m.id, m: 1 };
    return ref ? [{ r: +m.recipe_id, ref }] : [];
  });
}
/* today's cook day first, then the week's meals */
const refFor = recipeId => dayRef(dateKey(new Date()), recipeId) || toCook().find(x => x.r === recipeId)?.ref || null;

/* what "mark cooked" would mark for a finished recipe, or null */
function cookTarget(rec){
  if (rec.ref?.dk) return entriesFor(rec.ref.dk, rec.ref.key.split(':')[0]).some(e => +e.r === rec.r)
    ? (cooked(rec.ref.dk, rec.ref.key) ? null : rec.ref) : refFor(rec.r);
  if (rec.ref?.meal){
    const meal = (cached('meals') || []).find(m => m.id === rec.ref.meal);
    if (meal) return cooked((meal.date || '').slice(0, 10), mealKey(meal)) ? null : rec.ref;
  }
  return refFor(rec.r);
}

/* ---------- sound, and keeping the screen on ---------- */
let audio = null;
/* iOS only lets sound start from a tap, so every tap in here unlocks it */
function unlockSound(){
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state !== 'running') audio.resume().catch(() => {});
  } catch { /* no sound on this browser */ }
}
function beep(){
  try { navigator.vibrate?.([300, 120, 300, 120, 300]); } catch { /* not supported */ }
  if (audio?.state !== 'running') return;
  [0, 0.25, 0.5].forEach((at, i) => {
    const t = audio.currentTime + at, osc = audio.createOscillator(), vol = audio.createGain();
    osc.type = 'square'; osc.frequency.value = i === 2 ? 1175 : 880;
    vol.gain.setValueAtTime(0.35, t); vol.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    osc.connect(vol).connect(audio.destination);
    osc.start(t); osc.stop(t + 0.21);
  });
}
let lock = null;
async function keepAwake(){
  if (lock || !isOpen() || setup || document.visibilityState !== 'visible') return;
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => { lock = null; });
    if (!isOpen()) letSleep();
  } catch { lock = null; }                // not supported, or refused: fine
}
function letSleep(){ lock?.release().catch(() => {}); lock = null; }

/* ---------- the layer ---------- */
let setup = null;                         // { picks, mode, by } while choosing
let drawnKey = '';
const root = () => document.getElementById('cookMode');
const isOpen = () => !root().hidden;

function show(){
  root().hidden = false;
  document.body.classList.add('cooking');
  draw(true);
}
function hide(){
  root().hidden = true;
  document.body.classList.remove('cooking');
  setup = null;
  try { localStorage.removeItem(OPEN); } catch { /* private mode */ }
  letSleep();
  S.onChange();
}

/* recipes: [{ r, ref? }] to start with. ref: the cook day they came from. */
export async function openCook(recipes = []){
  blob.reconcile();
  const s = live();
  if (s){
    const names = s.recipes.map(x => x.name).join(', ');
    if (!(await confirmDialog(`You're already cooking: ${names}. End that and plan a new one?`,
      { title: 'One cook at a time', yes: 'end it, plan new', no: 'back to cooking' }))) return resumeCook();
    end();
  }
  setup = { picks: recipes.map(x => ({ r: x.r, ref: x.ref ?? refFor(x.r) })), mode: 'now', by: '' };
  show();
}
export function resumeCook({ sync = true } = {}){
  setup = null;
  try { localStorage.setItem(OPEN, '1'); } catch { /* private mode */ }
  show();
  keepAwake();
  if (sync) pull();
}
/* a cook day's recipes that aren't marked cooked yet */
export const cookDayPicks = (dk, slot) => entriesFor(dk, slot).filter(e => recipeById(+e.r) && !cooked(dk, cookKey(slot, +e.r)))
  .map(e => ({ r: +e.r, ref: { dk, key: cookKey(slot, +e.r), m: Number(e.m) || 1 } }));

function end(){
  const { id, made, freeAt } = blob.get();
  blob.set({ id, made, freeAt, recipes: [], order: [], done: {}, asked: {}, ended: true });
  blob.save();
}

/* ---------- choosing ---------- */
const built = picks => picks.map(p => {
  const r = recipeById(p.r);
  return r && { k: `r${r.id}`, r: r.id, name: r.name, m: p.ref?.m ?? 1, ref: p.ref ?? null,
    ...cookable(r.steps, parseDescription(r.description).steps) };
}).filter(Boolean).map(rec => rec.lines && !rec.lines.length ? { ...rec, lines: [`Cook ${rec.name}`] } : rec);

const hue = (recipes, k) => `ckHue${recipes.findIndex(r => r.k === k) % 4}`;
const batchNote = rec => rec.m === 1 ? '' : `<div class="ckBatch">${esc(rec.name)}: making ${rec.m} batches. ${
  rec.m === 2 ? 'Double' : rec.m === 3 ? 'Triple' : rec.m === 0.5 ? 'Halve' : `Multiply by ${rec.m}`}${
  [2, 3, 0.5].includes(rec.m) ? '' : ' all'} the amounts in the steps.</div>`;

/* when it would start and finish, from the clock setting */
function timing(plan){
  const now = Date.now();
  if (setup.mode === 'now') return { startAt: now, finish: now + plan.finish * MIN };
  if (!setup.by){
    const d = new Date(Math.ceil((now + (plan.finish + 15) * MIN) / (5 * MIN)) * 5 * MIN);
    setup.by = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  const [h, m] = setup.by.split(':').map(Number), by = new Date();
  by.setHours(h, m, 0, 0);
  if (by.getTime() <= now) by.setDate(by.getDate() + 1);
  const startAt = by.getTime() - plan.finish * MIN;
  return startAt < now ? { startAt: now, finish: now + plan.finish * MIN, late: by.getTime() } : { startAt, finish: by.getTime() };
}

const waitName = (recipes, uid) => {
  const rec = recipes.find(r => uid?.startsWith(r.k + '/'));
  const step = rec?.steps?.find(s => `${rec.k}/${s.id}` === uid);
  return step ? step.waitLabel || `${rec.name}, step ${rec.steps.indexOf(step) + 1}` : '';
};
const gapText = (recipes, row, mins) => row.waitFor === START ? `${mins} until it's time to start`
  : `${mins} free, still waiting: ${esc(waitName(recipes, row.waitFor))}`;

function setupHtml(){
  const recipes = built(setup.picks), plan = planCook(recipes);
  const chosen = new Set(setup.picks.map(p => p.r));
  const offers = [...new Map(toCook().filter(x => !chosen.has(x.r)).map(x => [x.r, x])).values()];
  const others = (cached('recipes') || []).filter(r => !chosen.has(r.id)).sort((a, b) => a.name.localeCompare(b.name));
  const timed = plan.order.length > 0, t = timed ? timing(plan) : null;
  const byId = new Map(recipes.map(r => [r.k, r]));
  return `
    <div class="ckTop"><button type="button" class="ckBtn" data-act="close">← back</button><b>Cook session</b></div>
    <div class="ckCard">
      ${recipes.map(r => `<div class="ckPick ${hue(recipes, r.k)}"><span>${esc(r.name)}</span>
        <button type="button" class="ckBtn" data-act="drop" data-r="${r.r}" aria-label="Remove ${qa(r.name)}">✕</button></div>`).join('')
        || '<p>Which recipes are you cooking?</p>'}
      ${offers.length ? `<h3>Planned this week</h3>${offers.map(o => `<button type="button" class="ckBtn ckWide" data-act="pick" data-r="${o.r}">+ ${esc(recipeById(o.r).name)}</button>`).join('')}` : ''}
      <label><h3>${recipes.length ? 'Add another' : 'Any recipe'}</h3><select id="ckAdd"><option value="">choose…</option>${
        others.map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}</select></label>
    </div>
    ${recipes.map(batchNote).join('')}
    ${timed ? `
      <div class="ckCard">
        <div class="ckSeg"><button type="button" class="ckBtn${setup.mode === 'now' ? ' on' : ''}" data-act="mode" data-m="now" aria-pressed="${setup.mode === 'now'}">start now</button>
          <button type="button" class="ckBtn${setup.mode === 'by' ? ' on' : ''}" data-act="mode" data-m="by" aria-pressed="${setup.mode === 'by'}">done by…</button></div>
        ${setup.mode === 'by' ? `<label>done by <input type="time" id="ckBy" value="${setup.by}"></label>` : ''}
        ${t.late ? `<p class="ckWarn">That's too soon for ${esc(dayClock(t.late))}. Starting now, you'd be done at ${esc(dayClock(t.finish))}.</p>` : ''}
        <div class="ckTotals">
          <div><b>${span(plan.finish)}</b>total</div>
          <div><b>${span(plan.handsOn)}</b>hands-on</div>
          <div><b>${esc(dayClock(t.finish))}</b>done</div>
        </div>
        ${setup.mode === 'by' && !t.late ? `<p class="ckBig">Start at ${esc(dayClock(t.startAt))}</p>` : ''}
      </div>
      <div class="ckCard ckList">${plan.rows.map(row => row.gap
        ? `<div class="ckRow ckGap"><time>${esc(clock(t.startAt + row.start * MIN))}</time><span>${gapText(recipes, row, span(row.stop - row.start))}</span></div>`
        : `<div class="ckRow ${hue(recipes, row.k)}"><time>${esc(clock(t.startAt + row.start * MIN))}</time><span>${esc(row.step.text)}
            <small><b>${esc(byId.get(row.k).name)}</b> · ${esc(stepTimes(row.step) || '0 min hands-on')}</small></span></div>`).join('')}
      </div>` : ''}
    ${recipes.filter(r => r.lines).map(r => `<div class="ckCard ckList"><h3>${esc(r.name)}</h3>
      <p class="ckSoft">No step times yet, so it's a checklist beside the plan${timed ? " and isn't in the finish time" : ''}.</p>
      ${r.lines.map((l, i) => `<div class="ckRow"><time>${i + 1}</time><span>${esc(l)}</span></div>`).join('')}</div>`).join('')}
    ${recipes.length ? `
      <p class="ckSoft">Alerts sound only while this app is open and the phone isn't on silent. Cook mode tries to keep the screen on.
        If you lock the phone or switch apps, set a kitchen timer for the long waits.</p>
      <button type="button" class="ckBtn ckWide" data-act="test">test the sound</button>
      <button type="button" class="ckGo" data-act="start">${t && setup.mode === 'by' && !t.late ? `set it to start at ${esc(dayClock(t.startAt))}` : 'start cooking'}</button>` : ''}`;
}

/* ---------- cooking ---------- */
const nameOf = (s, k) => s.recipes.find(r => r.k === k)?.name ?? '';

function cookHtml(s, now){
  const v = viewOf(s, now), ts = timers(s), done = finished(s);
  const over = ts.filter(t => t.end <= now), running = ts.filter(t => t.end > now);
  const offers = done.filter(r => !s.asked[r.k] && cookTarget(r));
  const lists = s.recipes.filter(r => r.lines);
  const timed = s.recipes.some(r => r.steps);
  const allDone = done.length === s.recipes.length && !ts.length;
  const label = t => t.uid === START ? 'time to start' : waitName(s.recipes, t.uid);
  const upTo = t => t.step?.waitMax > t.step?.wait ? ` (${t.step.wait} to ${t.step.waitMax} min)` : '';
  const stepHtml = r => `<div class="ckWho">${esc(nameOf(s, r.k))}</div><div class="ckText">${esc(r.step.text)}</div>
      <div class="ckTimes">${esc(stepTimes(r.step))}</div>`;
  const firstBtn = r => canStart(s, r.uid, now) ? `<button type="button" class="ckBtn" data-act="first" data-u="${qa(r.uid)}">do this now</button>` : '';
  const rest = v.rows.filter(r => r !== v.cur && r !== v.free && r !== v.next);
  const undo = lastTicked(s);
  return `
    <div class="ckTop"><button type="button" class="ckBtn" data-act="close">← app</button>
      ${timed ? `<b>done about <span data-finish>${esc(dayClock(v.finish))}</span></b>` : '<b>Cooking</b>'}</div>
    ${audio?.state === 'running' ? '' : '<p class="ckWarn">Tap anywhere to turn the alert sound on.</p>'}
    ${s.recipes.filter(r => !done.includes(r)).map(batchNote).join('')}
    ${over.map(t => `<div class="ckCard ckAlert" role="alert"><div class="ckText">${t.uid === START ? 'Time to start' : `Time's up: ${esc(label(t))}${upTo(t)}`}</div>
      <div class="ckWho">${esc(nameOf(s, t.k))} · since ${esc(clock(t.end))}</div>
      <div class="ckBtns"><button type="button" class="ckBtn" data-act="ok" data-u="${qa(t.uid)}">✓ got it</button>
        <button type="button" class="ckBtn" data-act="more" data-u="${qa(t.uid)}">+5 min</button></div></div>`).join('')}
    ${offers.map(r => `<div class="ckCard ckDone"><div class="ckText">${esc(r.name)} is done.</div>
      <p class="ckSoft">Marking it cooked takes its ingredients out of the pantry.</p>
      <div class="ckBtns"><button type="button" class="ckBtn on" data-act="cooked" data-k="${r.k}">mark cooked</button>
        <button type="button" class="ckBtn" data-act="notcooked" data-k="${r.k}">not now</button></div></div>`).join('')}
    ${v.cur ? `<div class="ckCard ckNow ${hue(s.recipes, v.cur.k)}">${stepHtml(v.cur)}
      <button type="button" class="ckGo" data-act="tick" data-u="${qa(v.cur.uid)}">✓ done, next</button></div>` : ''}
    ${v.free ? `<div class="ckCard ckNow ckFree"><div class="ckText"><span data-free="${v.free.stop}">${freeMins(v.free.stop - now)}</span>${
      gapText(s.recipes, v.free, '')}</div></div>` : ''}
    ${allDone ? '<div class="ckCard ckNow"><div class="ckText">All done. Enjoy!</div><button type="button" class="ckGo" data-act="finish">finish</button></div>' : ''}
    ${v.next ? `<div class="ckCard ckNext ${hue(s.recipes, v.next.k)}"><h3>Next, about <span data-row="${qa(v.next.uid)}">${esc(clock(v.next.start))}</span></h3>
      ${stepHtml(v.next)}${firstBtn(v.next)}</div>` : ''}
    ${running.length ? `<div class="ckCard ckStrip">${running.map(t => `<div class="ckTimer ${t.k ? hue(s.recipes, t.k) : ''}">
        <div><b data-cd="${t.end}">${countdown(t.end - now)}</b> ${esc(label(t))}${upTo(t)}<small>${esc(nameOf(s, t.k))}</small></div>
        <div class="ckBtns"><button type="button" class="ckBtn" data-act="stop" data-u="${qa(t.uid)}">${t.uid === START ? 'start now' : 'ready now'}</button>
          <button type="button" class="ckBtn" data-act="more" data-u="${qa(t.uid)}">+5 min</button></div></div>`).join('')}</div>` : ''}
    ${lists.map(r => `<div class="ckCard ckList"><h3>${esc(r.name)}</h3>${r.lines.map((l, i) => {
      const u = `${r.k}/${i}`, on = !!s.done[u];
      return `<button type="button" class="ckRow ckCheck${on ? ' on' : ''}" data-act="line" data-u="${qa(u)}" aria-pressed="${on}"><time>${on ? '✓' : i + 1}</time><span>${esc(l)}</span></button>`;
    }).join('')}</div>`).join('')}
    ${rest.length ? `<div class="ckCard ckList"><h3>After that</h3>${rest.map(r => r.gap
      ? `<div class="ckRow ckGap"><time></time><span>${gapText(s.recipes, r, span((r.stop - r.start) / MIN))}</span></div>`
      : `<div class="ckRow ${hue(s.recipes, r.k)}"><time data-row="${qa(r.uid)}">${esc(clock(r.start))}</time><span>${esc(r.step.text)}
          <small><b>${esc(nameOf(s, r.k))}</b> · ${esc(stepTimes(r.step) || '0 min hands-on')}</small>${firstBtn(r)}</span></div>`).join('')}</div>` : ''}
    <div class="ckBtns ckFoot">${undo ? '<button type="button" class="ckBtn" data-act="undo">↩ undo last step</button>' : ''}
      ${allDone ? '' : '<button type="button" class="ckBtn ckEnd" data-act="end">end session</button>'}</div>`;
}

/* everything the screen's layout depends on; the numbers that only count are
   updated in place, so a button is never replaced under a finger */
const keyOf = (s, now) => {
  const v = viewOf(s, now);
  return JSON.stringify([s.id, v.cur?.uid, v.free?.waitFor, v.rows.map(r => r.gap ? 'gap' : r.uid + canStart(s, r.uid, now)),
    timers(s).map(t => [t.uid, t.end, t.end <= now]), Object.keys(s.done).length, s.asked, audio?.state]);
};

function draw(top = false){
  if (!isOpen()) return;
  const el = root(), y = el.scrollTop, now = Date.now(), s = live();
  if (!setup && !s){ hide(); return; }
  el.innerHTML = `<div class="ckWrap">${setup ? setupHtml() : cookHtml(s, now)}</div>`;
  el.scrollTop = top ? 0 : y;
  drawnKey = setup ? '' : keyOf(s, now);
}

const save = () => { blob.save(); draw(); };

/* ---------- once a second ---------- */
const ringing = new Map();                // `uid|end` -> when it began, on this device
function pulse(){
  const s = live(), now = Date.now();
  renderCookBar();
  if (!s){ if (isOpen() && !setup) hide(); return; }
  for (const t of timers(s).filter(t => t.end <= now)){
    const id = `${t.uid}|${t.end}`;
    if (!ringing.has(id)) ringing.set(id, now);
    const secs = Math.round((now - ringing.get(id)) / 1000);
    if (secs < 60 && secs % 4 === 0) beep();
  }
  if (!isOpen() || setup) return;
  if (keyOf(s, now) !== drawnKey) return draw();
  const v = viewOf(s, now), el = root();
  el.querySelectorAll('[data-cd]').forEach(x => { x.textContent = countdown(+x.getAttribute('data-cd') - now); });
  el.querySelectorAll('[data-free]').forEach(x => { x.textContent = freeMins(+x.getAttribute('data-free') - now); });
  const at = new Map(v.rows.map(r => [r.uid, r.start]));
  el.querySelectorAll('[data-row]').forEach(x => { x.textContent = clock(at.get(x.getAttribute('data-row'))); });
  const f = el.querySelector('[data-finish]');
  if (f) f.textContent = dayClock(v.finish);
}

/* the other device's ticks */
let pulling = false;
async function pull(){
  if (pulling || !navigator.onLine || document.visibilityState !== 'visible') return;
  pulling = true;
  try { if (blob.isDirty()) await blob.push(); await refresh('user_preferences'); adopt(); }
  catch { /* offline: the copy here stands */ }
  finally { pulling = false; }
}
function adopt(){
  blob.reconcile();
  const s = live();
  if (s && settle(s, Date.now())) blob.save();
  if (isOpen() && !setup && (!s || keyOf(s, Date.now()) !== drawnKey)) draw();
}

/* the way back in, above the tabs, while a session runs */
export function renderCookBar(){
  const bar = document.getElementById('cookBar');
  if (!bar) return;
  const s = live(), now = Date.now();
  bar.hidden = !s || isOpen();
  document.body.classList.toggle('hasCookBar', !bar.hidden);
  if (bar.hidden) return;
  const t = timers(s)[0], over = t && t.end <= now;
  const name = t && (t.uid === START ? 'start cooking' : waitName(s.recipes, t.uid));
  bar.classList.toggle('over', !!over);
  bar.textContent = over ? `Time's up: ${name}. Open cook mode` : t ? `Cooking · ${countdown(t.end - now)} ${name}` : 'Cooking · back to cook mode';
}

/* ---------- taps ---------- */
let lastTick = 0;
const ACTS = {
  close: () => hide(),
  pick: b => { const r = +b.dataset.r; setup.picks.push({ r, ref: refFor(r) }); setup.by = ''; draw(); },
  drop: b => { setup.picks = setup.picks.filter(p => p.r !== +b.dataset.r); setup.by = ''; draw(); },
  mode: b => { setup.mode = b.dataset.m; draw(); },
  test: () => setTimeout(beep, 150),      // the same tap may still be unlocking it
  start(){
    const recipes = built(setup.picks), plan = planCook(recipes), now = Date.now();
    if (!recipes.length) return;
    const startAt = plan.order.length ? timing(plan).startAt : now;
    blob.set(newSession({ id: newClientId(), recipes, now, startAt: startAt - now > MIN ? startAt : now }));
    blob.save();
    resumeCook();
  },
  tick(b, s, now){
    if (now - lastTick < 700) return;     // one wet tap can count twice
    lastTick = now;
    tick(s, b.dataset.u, now); blob.save(); draw(true);
  },
  undo: (b, s, now) => { undoTick(s, now); blob.save(); draw(true); },
  first: (b, s, now) => { doFirst(s, b.dataset.u, now); blob.save(); draw(true); },
  line: (b, s, now) => { tickLine(s, b.dataset.u, now); save(); },
  ok: (b, s, now) => { ackWait(s, b.dataset.u, now); save(); },
  stop: (b, s, now) => { endWait(s, b.dataset.u, now); save(); },
  more: (b, s, now) => { addWait(s, b.dataset.u, 5, now); save(); },
  notcooked: (b, s) => { s.asked[b.dataset.k] = true; save(); },
  async cooked(b, s){
    const k = b.dataset.k, target = cookTarget(s.recipes.find(r => r.k === k));
    if (target?.dk) markRecipeCooked(target.dk, target.key, true);
    else if (target && !(await toggleMealCooked(target.meal))) return draw();
    /* a sync may have replaced the session while the question was open */
    const cur = live();
    if (cur?.recipes.some(r => r.k === k)) cur.asked[k] = true;
    save();
    drainPantry();
  },
  finish: () => { end(); hide(); },
  async end(){
    if (await confirmDialog('The steps and timers of this cook go away. Nothing is marked cooked.',
      { title: 'End this cook session?', yes: 'end it', no: 'keep cooking' })){ end(); hide(); }
  },
};

export function wireCook(){
  const el = root();
  el.addEventListener('click', e => {
    unlockSound();
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.getAttribute('data-act'), s = live();
    if (!setup && !s) return draw();
    ACTS[act](b, s, Date.now());
  });
  el.addEventListener('change', e => {
    if (!setup) return;
    if (e.target.id === 'ckAdd' && e.target.value){ const r = +e.target.value; setup.picks.push({ r, ref: refFor(r) }); setup.by = ''; draw(); }
    if (e.target.id === 'ckBy' && e.target.value){ setup.by = e.target.value; draw(); }
  });
  document.getElementById('cookBar').addEventListener('click', () => { unlockSound(); resumeCook(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    pulse();
    if (isOpen() && !setup){ keepAwake(); pull(); }
  });
  setInterval(pulse, 1000);
  setInterval(() => { if (isOpen() && !setup) pull(); }, 20000);
  /* closed mid-cook: straight back to it, from the copy on this device. The
     first load (app.js) brings the synced one. */
  if (live() && localStorage.getItem(OPEN)) resumeCook({ sync: false });
}
/* after the first load: whatever another device started or ticked, and what was
   ticked here while offline last time goes up */
export function cookReconcile(){
  adopt();
  if (blob.isDirty()) blob.push().then(adopt);
}
