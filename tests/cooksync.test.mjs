/* The cook session through the real store and sync modules: two devices, and
   ticks made with no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { newSession, cookable, tick, settle, mergeSession } from '../js/cookmode.js';

/* as in pantryledger.test.mjs: fresh modules per ?t=…, a fake Supabase library */
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    if (spec.startsWith('https://')) return { url: 'data:text/javascript,export const createClient = () => globalThis.fakeClient;', shortCircuit: true };
    const r = await next(spec, ctx);
    const t = /\\?t=.*/.exec(ctx.parentURL || '');
    return t && spec.startsWith('.') ? { ...r, url: r.url + t[0] } : r;
  }`));

let run = 0;
/* db: the one server. use() makes this device the one whose storage is live. */
async function device(db, disk = new Map([['mp_supa_cfg', '{"url":"https://x.supabase.co","anonKey":"k"}']])){
  const net = { on: true }, off = { data: null, error: { message: 'offline' } };
  const client = { auth: {}, from: () => {
    const q = { select: () => q,
      then: (ok, bad) => Promise.resolve(net.on ? { data: [...db].map(([key, value]) => ({ key, value })), error: null } : off).then(ok, bad),
      upsert: async r => net.on ? (db.set(r.key, r.value), { error: null }) : off };
    return q;
  } };
  const use = () => {
    globalThis.fakeClient = client;
    globalThis.window = { addEventListener(){} };
    globalThis.localStorage = { getItem: k => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: k => disk.delete(k) };
  };
  use();
  const t = `?t=c${++run}`;
  const { createSyncedBlob } = await import('../js/syncblob.js' + t);
  const { refresh } = await import('../js/store.js' + t);
  const blob = createSyncedBlob({ prefKey: 'CookSession', localKey: 'cooksession.data', dirtyKey: 'cooksession.dirty', merge: mergeSession });
  return { blob, net, disk, use, pull: async () => { use(); await refresh('user_preferences'); blob.reconcile(); } };
}
const T0 = 1.8e12, M = 60000;
const fresh = () => newSession({ id: 'x', now: T0, recipes: [
  { k: 'a', r: 1, name: 'A', m: 1, ...cookable([{ id: '1', text: 'x', active: 5, wait: 20, after: [] }, { id: '2', text: 'y', active: 5, after: [] }, { id: '3', text: 'z', active: 5, after: [] }]) }] });

test('offline ticks outlive closing the app, and both devices end up the same', async () => {
  const db = new Map();
  const phone = await device(db), laptop = await device(db);
  phone.use(); phone.blob.set(fresh()); phone.blob.save(); await phone.blob.push();
  await laptop.pull();
  assert.equal(laptop.blob.get().id, 'x');

  phone.use(); phone.net.on = false;
  tick(phone.blob.get(), 'a/1', T0 + 5 * M); phone.blob.save(); await phone.blob.push();
  assert.ok(phone.blob.isDirty());

  laptop.use();
  tick(laptop.blob.get(), 'a/2', T0 + 6 * M); laptop.blob.save(); await laptop.blob.push();

  /* the phone's app was closed; it starts again with a connection */
  const again = await device(db, phone.disk);
  assert.equal(again.blob.get().done['a/1'].end, T0 + 25 * M);
  await again.blob.push();
  assert.ok(!again.blob.isDirty());
  await laptop.pull();
  for (const d of [again, laptop]){
    const s = d.blob.get();
    settle(s, T0 + 7 * M);
    assert.deepEqual(Object.keys(s.done).sort(), ['a/1', 'a/2']);
    assert.deepEqual(s.order, ['a/3']);
    assert.equal(s.freeAt, T0 + 6 * M);
  }
});
