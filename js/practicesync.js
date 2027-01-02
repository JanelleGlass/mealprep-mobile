/* Practice ticks from the violin app.

   Practice is logged in the teaching app, a different Supabase project with
   its own data. Its my_practice_days(since) function answers one question for
   anyone who asks: on which days was each of the four Practice steps done? It
   gives back rows of { day, step_id } and nothing else: no names, titles,
   notes or ratings (see supabase_migration_my_practice_days.sql in the
   violin-app repo).

   This module ticks those steps in the routines log. It only ever adds a tick.
   No DOM and no store here: the network, the clock and the log are passed in,
   so node can test all of it. */

export const VIOLIN = {
  url: 'https://wjzzdiuenlisxueaxqjq.supabase.co',
  /* the violin project's publishable key: public by design, the kind of key a
     website ships to every visitor. It can call my_practice_days and read no
     table. Never put a secret or service-role key here: this repo is public. */
  key: 'sb_publishable_M4bWNkME8l7LTKIrQ_iCfw_JgsRZQlL',
};

/* the Practice routine's step ids (RoutinePlan). History is keyed by them. */
export const PRACTICE_STEPS = ['scales', 'uk3ar9', 'um7sr2', 'repertoire'];
export const DAYS_BACK = 7;

const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const shiftDay = (key, n) => {
  const [y, m, d] = key.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return x.toISOString().slice(0, 10);
};
export const sinceFor = (today, back = DAYS_BACK) => shiftDay(today, -back);

/* What the function sent -> [[day, stepId]], each pair once. Anything that
   isn't one of the four steps on a day from `since` to `today` is dropped, so
   a surprise from the other database can never write some other key into the
   log ('__steps', a to-do, a step of another routine). */
export function practiceTicks(rows, { since, today }){
  if (!Array.isArray(rows) || !isDay(since) || !isDay(today)) return [];
  const seen = new Set(), out = [];
  for (const r of rows){
    if (!r || typeof r !== 'object') continue;
    const day = r.day, step = r.step_id;
    if (!isDay(day) || day < since || day > today || !PRACTICE_STEPS.includes(step)) continue;
    const k = day + ' ' + step;
    if (!seen.has(k)){ seen.add(k); out.push([day, step]); }
  }
  return out;
}

/* the ticks the log doesn't have yet */
export const missingTicks = (log, ticks) => ticks.filter(([day, step]) => !(log?.[day] && log[day][step]));

/* Adds them to the log, in place -> how many were new. Never removes or
   changes anything that is already there. */
export function addTicks(log, ticks){
  let added = 0;
  for (const [day, step] of missingTicks(log, ticks)){
    if (!log[day]) log[day] = {};
    log[day][step] = true;
    added++;
  }
  return added;
}

/* -> the rows, or null when it couldn't be asked (offline, the function isn't
   there, a bad answer). Never throws. Sends the date and nothing else. */
export async function fetchPracticeDays({ since, fetch = globalThis.fetch, url = VIOLIN.url, key = VIOLIN.key, timeoutMs = 10000 }){
  /* given up on after a while, so one request that never answers can't hold
     up every later run */
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/rest/v1/rpc/my_practice_days`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ since }),
      cache: 'no-store',
      signal: stop.signal,
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) ? rows : null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/* One run. blob is the routines log (a synced blob); pull fetches the latest
   user_preferences, so the log this adds to is the newest one.
   -> 'added'   ticks went in and the log was saved, once
      'same'    nothing to add; nothing was saved
      'busy'    the log holds edits that aren't sent yet; left alone for now
      'failed'  offline, or something didn't answer; nothing was touched */
export async function syncPracticeTicks({ blob, pull, today, fetchDays = fetchPracticeDays }){
  const since = sinceFor(today);
  const rows = await fetchDays({ since });
  if (!rows) return 'failed';
  const ticks = practiceTicks(rows, { since, today });
  if (!missingTicks(blob.get(), ticks).length) return 'same';
  /* Adding means saving the whole log. Unsent edits are on their way up, and a
     pull would not replace them, so the merge waits for a quiet log. */
  if (blob.isDirty()) return 'busy';
  try { await pull(); } catch { return 'failed'; }
  if (blob.isDirty()) return 'busy';      // a tick was made while the pull was out
  blob.reconcile();                       // start from the copy on the server
  if (!addTicks(blob.get(), ticks)) return 'same';
  blob.save();
  return 'added';
}
