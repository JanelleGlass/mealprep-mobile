const CACHE = 'mealprep-mobile-v64';
const SHELL = ['./', 'index.html', 'app.css', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png',
  'js/app.js', 'js/supa.js', 'js/store.js', 'js/nutrition.js', 'js/backup.js', 'js/syncblob.js', 'js/recipeimport.js',
  'js/taskdates.js', 'js/practice.js', 'js/practicesync.js', 'js/shopping.js', 'js/recipesteps.js', 'js/cookmode.js',
  'js/ui/common.js', 'js/ui/log.js', 'js/ui/plan.js', 'js/ui/recipes.js', 'js/ui/pantry.js',
  'js/ui/routines.js', 'js/ui/routineplan.js', 'js/ui/settings.js', 'js/ui/pickers.js',
  'js/ui/cookplan.js', 'js/ui/pantryledger.js', 'js/ui/shoplist.js', 'js/ui/markcooked.js', 'js/ui/cook.js', 'js/ui/tasks.js'];

self.addEventListener('install', e => {
  // cache:'reload' bypasses the browser's HTTP cache so a new SW version
  // never re-caches stale shell files (e.g. within GitHub Pages' max-age).
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.hostname.endsWith('.supabase.co') || url.hostname === 'api.github.com') return;
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok && url.origin === location.origin){
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    }))
  );
});
