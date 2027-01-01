/* A JSON blob that lives in localStorage (offline-first) and is mirrored to
   Supabase as a single value in user_preferences, so an edit on the phone shows
   up on the computer and vice-versa.

   Granularity is the whole blob: a remote pull replaces the local copy. The
   dirty flag is what keeps that from eating your own unsynced work — while it
   is set, we never adopt the remote copy.

   Without `merge`, a concurrent edit on another device is overwritten. With
   merge(base, mine, theirs), every push first fetches the synced copy and
   folds it in; base is the last copy both sides had. */
import { S, cached, refresh, setPreference, newClientId } from './store.js';

/* Each merged push leaves its id in the synced copy, under this key, so a device
   whose reply got lost can tell that its push landed even after others have
   built on it. Not part of the data. */
const PUSHES = '_pushes';
const KEEP_PUSHES = 30;

export function createSyncedBlob({ prefKey, localKey, dirtyKey, merge = null }){
  const parse = text => { try { return JSON.parse(text) || {}; } catch { return {}; } };
  const strip = obj => { if (merge) delete obj[PUSHES]; return obj; };
  let data = strip(parse(localStorage.getItem(localKey)));

  /* kept here as well as in storage: a second window shares the storage, and
     must not clear this one's flag */
  let dirty = localStorage.getItem(dirtyKey) === '1';
  const isDirty = () => dirty;
  const setDirty = v => {
    dirty = v;
    try { v ? localStorage.setItem(dirtyKey, '1') : localStorage.removeItem(dirtyKey); } catch { /* private mode */ }
  };

  /* the synced copy, read from the cached user_preferences table */
  function remoteRaw(){
    const row = (cached('user_preferences') || []).find(p => p.key === prefKey);
    if (!row || !row.value) return null;
    try { return JSON.parse(row.value); } catch { return null; }
  }
  const remote = () => { const r = remoteRaw(); return r && strip(r); };

  /* base: the copy last known to be on both sides, as text. sent: { id, text }
     of a push not heard back from. Always stored along with the data they
     belong to, never read back while running: another window may have written
     its own. */
  const baseKey = localKey + '.base', sentKey = localKey + '.sent';
  let base = null, sent = null;
  if (merge){
    base = localStorage.getItem(baseKey);
    sent = parse(localStorage.getItem(sentKey));
    /* first run with merging: unsent edits were made on top of the last copy
       fetched, or there are none and this is that copy */
    if (base === null) base = JSON.stringify(isDirty() ? remote() || {} : data);
  }

  async function mergeRemote(){
    await refresh('user_preferences');
    const raw = remoteRaw();
    if (!raw) return [];
    const pushes = Array.isArray(raw[PUSHES]) ? raw[PUSHES] : [];
    const theirs = strip(raw), mine = JSON.stringify(data);
    if (sent?.id && pushes.includes(sent.id)) base = sent.text;      // it did land
    data = merge(parse(base), data, theirs);
    base = JSON.stringify(theirs); sent = null;
    blob.persist();
    if (JSON.stringify(data) !== mine) S.onChange();
    return pushes;
  }

  async function pushMerged(){
    const pushes = await mergeRemote();
    const id = newClientId(), text = JSON.stringify(data);
    sent = { id, text };
    blob.persist();
    await setPreference(prefKey, JSON.stringify({ ...data, [PUSHES]: [...pushes, id].slice(-KEEP_PUSHES) }));
    base = text; sent = null;
    blob.persist();
  }

  /* push the whole blob up; on failure (offline) mark dirty to retry later */
  /* one push at a time. Overlapping ones could land out of order, or clear the
     dirty flag while a newer edit was still on its way — and a ledger that
     loses an entry writes to the pantry twice. */
  let pushing = null, again = false;
  function push(){
    if (pushing){ again = true; return pushing; }
    pushing = (async () => {
      do {
        again = false;
        try {
          if (merge) await pushMerged();
          else await setPreference(prefKey, JSON.stringify(data));
          if (!again) setDirty(false);
        }
        catch { setDirty(true); again = false; }
      } while (again);
    })().finally(() => { pushing = null; });
    return pushing;
  }

  const blob = {
    get: () => data,
    /* replace the in-memory reference (used when adopting a remote copy) */
    set(next){ data = next; blob.persist(); },
    /* persist locally, then send it up */
    save(){ blob.persist(); setDirty(true); push(); },
    persist(){
      try {
        localStorage.setItem(localKey, JSON.stringify(data));
        if (!merge) return;
        localStorage.setItem(baseKey, base);
        if (sent?.id) localStorage.setItem(sentKey, JSON.stringify(sent)); else localStorage.removeItem(sentKey);
      } catch { /* private mode */ }
    },
    remote,
    /* adopt the synced copy — unless we hold unsynced local edits */
    reconcile(){
      if (isDirty()) return false;
      const r = remote();
      if (!r) return false;
      data = r; base = JSON.stringify(r); sent = null;
      /* another window on this device may have stored an edit it hasn't sent */
      if (localStorage.getItem(dirtyKey) !== '1') blob.persist();
      return true;
    },
    push,
    isDirty,
    /* true when the remote copy differs from what we hold */
    changedRemotely(){
      const r = remote();
      return !!r && JSON.stringify(r) !== JSON.stringify(data);
    },
  };

  window.addEventListener('online', () => { if (isDirty()) push(); });
  return blob;
}
