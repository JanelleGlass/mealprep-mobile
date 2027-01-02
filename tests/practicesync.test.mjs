/* Practice ticks from the violin app: what is taken from its answer, how it is
   added to the routines log, and the whole run through the real store and sync
   modules, with a fake server. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { VIOLIN, PRACTICE_STEPS, sinceFor, practiceTicks, missingTicks, addTicks,
         fetchPracticeDays, syncPracticeTicks } from '../js/practicesync.js';

const TODAY = '2027-01-04', SINCE = '2026-12-28';
const row = (day, step_id) => ({ day, step_id });

/* ---------- what is taken from the answer ---------- */
test('asks for the last 7 days, across a year end and a clock change', () => {
  assert.equal(sinceFor(TODAY), SINCE);
  assert.equal(sinceFor('2027-03-15'), '2027-03-08');   // the US clocks change on Mar 14
  assert.equal(sinceFor('2027-03-01'), '2027-02-22');
});

test('keeps the four practice steps on days in the window, each once', () => {
  const ticks = practiceTicks([
    row('2026-12-29', 'scales'), row('2026-12-29', 'uk3ar9'), row('2026-12-29', 'um7sr2'), row('2026-12-29', 'repertoire'),
    row('2026-12-29', 'scales'),                    // said twice
    row(SINCE, 'scales'), row(TODAY, 'repertoire'), // both ends count
  ], { since: SINCE, today: TODAY });
  assert.deepEqual(ticks, [['2026-12-29', 'scales'], ['2026-12-29', 'uk3ar9'], ['2026-12-29', 'um7sr2'],
    ['2026-12-29', 'repertoire'], [SINCE, 'scales'], [TODAY, 'repertoire']]);
});

test('drops everything else, so no other key can be written into the log', () => {
  const junk = [
    row('2026-12-30', '__steps'), row('2026-12-30', '__todo'), row('2026-12-30', 'dev'), row('2026-12-30', 'lifts'),
    row('2026-12-30', 'Scales'), row('2026-12-30', ''), row('2026-12-30', null), row('2026-12-30', 7),
    row('2026-12-27', 'scales'),                    // the day before the window
    row('2027-01-05', 'scales'),                    // tomorrow
    row('12/30/2026', 'scales'), row('2026-12-30T00:00:00', 'scales'), row(null, 'scales'), row('__proto__', 'scales'),
    { date: '2026-12-30', step: 'scales' },         // other column names
    null, 'scales', 42, ['2026-12-30', 'scales'],
  ];
  assert.deepEqual(practiceTicks(junk, { since: SINCE, today: TODAY }), []);
  for (const notRows of [null, undefined, {}, 'x', { day: TODAY, step_id: 'scales' }])
    assert.deepEqual(practiceTicks(notRows, { since: SINCE, today: TODAY }), []);
  assert.deepEqual(practiceTicks([row(TODAY, 'scales')], { since: 'last week', today: TODAY }), []);
});

test('the step ids are the Practice routine\'s own', () => {
  assert.deepEqual(PRACTICE_STEPS, ['scales', 'uk3ar9', 'um7sr2', 'repertoire']);
});

/* ---------- adding to the log ---------- */
test('adds the ticks that are missing and leaves everything else as it was', () => {
  const log = {
    '2026-12-29': { dev: true, scales: true, __steps: 6400 },
    '2026-12-30': { vit: true, __todo: [{ id: 'td1', t: 'call the tuner' }], td1: true },
  };
  const before = structuredClone(log);
  const ticks = [['2026-12-29', 'scales'], ['2026-12-29', 'repertoire'], ['2026-12-30', 'um7sr2'], ['2026-12-31', 'uk3ar9']];
  assert.deepEqual(missingTicks(log, ticks), ticks.slice(1));
  assert.equal(addTicks(log, ticks), 3);
  assert.deepEqual(log, {
    '2026-12-29': { ...before['2026-12-29'], repertoire: true },
    '2026-12-30': { ...before['2026-12-30'], um7sr2: true },
    '2026-12-31': { uk3ar9: true },
  });
  const after = structuredClone(log);
  assert.equal(addTicks(log, ticks), 0);            // a second time changes nothing
  assert.deepEqual(log, after);
});

test('never unticks: a step the violin app says nothing about stays ticked', () => {
  const log = { [TODAY]: { scales: true, uk3ar9: true, um7sr2: true, repertoire: true, dev: true } };
  assert.equal(addTicks(log, practiceTicks([], { since: SINCE, today: TODAY })), 0);
  assert.equal(addTicks(log, practiceTicks([row(TODAY, 'scales')], { since: SINCE, today: TODAY })), 0);
  assert.deepEqual(log, { [TODAY]: { scales: true, uk3ar9: true, um7sr2: true, repertoire: true, dev: true } });
});

/* ---------- asking the violin app ---------- */
test('asks the violin project with its publishable key, and sends only the date', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => [row(TODAY, 'scales')] }; };
  assert.deepEqual(await fetchPracticeDays({ since: SINCE, fetch }), [row(TODAY, 'scales')]);
  const { url, init } = calls[0];
  assert.equal(url, 'https://wjzzdiuenlisxueaxqjq.supabase.co/rest/v1/rpc/my_practice_days');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(init.body), { since: SINCE });
  assert.equal(init.headers.apikey, VIOLIN.key);
  assert.equal(init.headers.Authorization, 'Bearer ' + VIOLIN.key);
});

test('the key in this public repo is a publishable one, never a secret', () => {
  assert.match(VIOLIN.key, /^sb_publishable_/);
  assert.doesNotMatch(VIOLIN.key, /secret|service/i);
  assert.ok(!VIOLIN.key.startsWith('eyJ'));         // not a JWT, so it can't be a service-role token
});

test('no answer is null, never an error', async () => {
  const cases = {
    offline: async () => { throw new TypeError('Failed to fetch'); },
    'the function is not there (404)': async () => ({ ok: false, status: 404, json: async () => ({ code: 'PGRST202' }) }),
    'not allowed (401)': async () => ({ ok: false, status: 401, json: async () => ({}) }),
    'not JSON': async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } }),
    'an error object': async () => ({ ok: true, json: async () => ({ message: 'nope' }) }),
  };
  for (const [name, fetch] of Object.entries(cases))
    assert.equal(await fetchPracticeDays({ since: SINCE, fetch }), null, name);
});

test('a request that never answers is given up on', async () => {
  const fetch = (url, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(new Error('aborted'))));
  assert.equal(await fetchPracticeDays({ since: SINCE, fetch, timeoutMs: 20 }), null);
});

/* ---------- the whole run, through the real store and sync modules ---------- */
/* as in cooksync.test.mjs: fresh modules per ?t=…, a fake Supabase library */
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    if (spec.startsWith('https://')) return { url: 'data:text/javascript,export const createClient = () => globalThis.fakeClient;', shortCircuit: true };
    const r = await next(spec, ctx);
    const t = /\\?t=.*/.exec(ctx.parentURL || '');
    return t && spec.startsWith('.') ? { ...r, url: r.url + t[0] } : r;
  }`));

let run = 0;
/* db: the one server, with a count of the writes it took */
async function device(db, disk = new Map([['mp_supa_cfg', '{"url":"https://x.supabase.co","anonKey":"k"}']])){
  const net = { on: true }, off = { data: null, error: { message: 'offline' } };
  const client = { auth: {}, from: () => {
    const q = { select: () => q,
      then: (ok, bad) => Promise.resolve(net.on ? { data: [...db].filter(([k]) => k !== '#writes').map(([key, value]) => ({ key, value })), error: null } : off).then(ok, bad),
      upsert: async r => net.on ? (db.set(r.key, r.value), db.set('#writes', (db.get('#writes') || 0) + 1), { error: null }) : off };
    return q;
  } };
  const use = () => {
    globalThis.fakeClient = client;
    globalThis.window = { addEventListener(){} };
    globalThis.localStorage = { getItem: k => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: k => disk.delete(k) };
  };
  use();
  const t = `?t=p${++run}`;
  const { createSyncedBlob } = await import('../js/syncblob.js' + t);
  const { refresh } = await import('../js/store.js' + t);
  /* the same blob the Routines tab makes */
  const blob = createSyncedBlob({ prefKey: 'RoutinesLog', localKey: 'routines.log', dirtyKey: 'routines.dirty' });
  const pull = () => refresh('user_preferences');
  const sync = rows => syncPracticeTicks({ blob, pull, today: TODAY, fetchDays: async () => rows });
  /* a tick made by hand in the app */
  const tickByHand = (day, id) => { const l = blob.get(); (l[day] ||= {})[id] = true; blob.save(); };
  return { blob, net, disk, use, pull, sync, tickByHand, open: async () => { use(); await pull(); blob.reconcile(); } };
}
/* waits for the save a run started to land. blob.push() would send it again. */
async function quiet(d){
  for (let i = 0; i < 50 && d.blob.isDirty(); i++) await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
}
const server = (log = {}) => new Map([['RoutinesLog', JSON.stringify(log)]]);
const onServer = db => JSON.parse(db.get('RoutinesLog'));
const writes = db => db.get('#writes') || 0;
const DEC29 = ['scales', 'uk3ar9', 'um7sr2', 'repertoire'].map(s => row('2026-12-29', s));

test('adds the practice ticks, keeps the others, and saves once', async () => {
  const db = server({ '2026-12-29': { dev: true, vit: true, __steps: true }, '2026-12-20': { lifts: true } });
  const phone = await device(db);
  await phone.open();
  assert.equal(await phone.sync([...DEC29, row('2026-12-31', 'repertoire')]), 'added');
  await quiet(phone);
  assert.equal(writes(db), 1);
  assert.deepEqual(onServer(db), {
    '2026-12-29': { dev: true, vit: true, __steps: true, scales: true, uk3ar9: true, um7sr2: true, repertoire: true },
    '2026-12-20': { lifts: true },
    '2026-12-31': { repertoire: true },
  });
  assert.ok(!phone.blob.isDirty());
});

test('nothing new: nothing is saved', async () => {
  const db = server({ '2026-12-29': { scales: true, uk3ar9: true, um7sr2: true, repertoire: true } });
  const phone = await device(db);
  await phone.open();
  assert.equal(await phone.sync(DEC29), 'same');
  assert.equal(await phone.sync([]), 'same');
  await quiet(phone);
  assert.equal(writes(db), 0);
});

test('the violin app doesn\'t answer: nothing is touched and nothing is thrown', async () => {
  const db = server({ '2026-12-29': { dev: true } });
  const phone = await device(db);
  await phone.open();
  assert.equal(await phone.sync(null), 'failed');
  const real = await syncPracticeTicks({ blob: phone.blob, pull: phone.pull, today: TODAY,
    fetchDays: args => fetchPracticeDays({ ...args, fetch: async () => { throw new TypeError('Failed to fetch'); } }) });
  assert.equal(real, 'failed');
  assert.equal(writes(db), 0);
  assert.deepEqual(phone.blob.get(), { '2026-12-29': { dev: true } });
  assert.ok(!phone.blob.isDirty());
});

test('MealPrep\'s own server doesn\'t answer: nothing is added', async () => {
  const db = server({});
  const phone = await device(db);
  await phone.open();
  phone.net.on = false;
  assert.equal(await phone.sync(DEC29), 'failed');
  assert.deepEqual(phone.blob.get(), {});
  assert.ok(!phone.blob.isDirty());
});

test('starts from the newest log, so a tick made on another device is kept', async () => {
  const db = server({ '2026-12-29': { dev: true } });
  const phone = await device(db), laptop = await device(db);
  await phone.open(); await laptop.open();
  laptop.use(); laptop.tickByHand('2026-12-29', 'lifts'); await quiet(laptop);
  /* the phone still holds the older copy */
  phone.use();
  assert.deepEqual(phone.blob.get(), { '2026-12-29': { dev: true } });
  assert.equal(await phone.sync(DEC29), 'added');
  await quiet(phone);
  assert.deepEqual(onServer(db)['2026-12-29'],
    { dev: true, lifts: true, scales: true, uk3ar9: true, um7sr2: true, repertoire: true });
});

test('another device already added them: nothing is saved again', async () => {
  const db = server({});
  const phone = await device(db), laptop = await device(db);
  await phone.open(); await laptop.open();
  laptop.use(); assert.equal(await laptop.sync(DEC29), 'added'); await quiet(laptop);
  phone.use(); assert.equal(await phone.sync(DEC29), 'same'); await quiet(phone);
  assert.equal(writes(db), 1);
  assert.deepEqual(phone.blob.get(), onServer(db));
});

test('waits while ticks made offline are unsent, and never loses them', async () => {
  const db = server({ '2026-12-29': { dev: true } });
  const phone = await device(db);
  await phone.open();
  phone.net.on = false;
  phone.tickByHand(TODAY, 'vit'); await phone.blob.push();
  assert.ok(phone.blob.isDirty());
  /* meanwhile the server copy moved on without this phone */
  db.set('RoutinesLog', JSON.stringify({ '2026-12-29': { dev: true, lifts: true } }));

  assert.equal(await phone.sync(DEC29), 'busy');
  assert.deepEqual(phone.blob.get(), { '2026-12-29': { dev: true }, [TODAY]: { vit: true } });

  /* back online: the unsent ticks go up first, then the practice ticks join them */
  phone.net.on = true;
  await phone.blob.push();                 // what the app does when the connection returns
  assert.ok(!phone.blob.isDirty());
  assert.equal(await phone.sync(DEC29), 'added');
  await quiet(phone);
  assert.equal(onServer(db)[TODAY].vit, true);
  assert.deepEqual(Object.keys(onServer(db)['2026-12-29']).sort(), ['dev', 'repertoire', 'scales', 'uk3ar9', 'um7sr2']);
});

test('a tick made by hand while it was asking is not lost', async () => {
  const db = server({ '2026-12-29': { dev: true } });
  const phone = await device(db);
  await phone.open();
  /* the tick lands while the pull of the latest log is still out */
  const result = await syncPracticeTicks({ blob: phone.blob, today: TODAY, fetchDays: async () => DEC29,
    pull: async () => { await phone.pull(); phone.net.on = false; phone.tickByHand(TODAY, 'wind'); await phone.blob.push(); } });
  assert.equal(result, 'busy');
  assert.equal(phone.blob.get()[TODAY].wind, true);
  phone.net.on = true;
  await phone.blob.push();
  assert.equal(await phone.sync(DEC29), 'added');
  await quiet(phone);
  assert.equal(onServer(db)[TODAY].wind, true);
  assert.equal(onServer(db)['2026-12-29'].scales, true);
});

test('the routine plan is never written', async () => {
  const plan = JSON.stringify({ routines: [{ id: 'practice', steps: PRACTICE_STEPS.map(id => ({ id })) }] });
  const db = server({});
  db.set('RoutinePlan', plan);
  const phone = await device(db);
  await phone.open();
  assert.equal(await phone.sync(DEC29), 'added');
  await quiet(phone);
  assert.equal(db.get('RoutinePlan'), plan);
  assert.deepEqual([...db.keys()].sort(), ['#writes', 'RoutinePlan', 'RoutinesLog']);
});
