// Service worker: menyimpan berkas aplikasi agar bisa dibuka tanpa internet.
// Naikkan VERSI setiap kali berkas aplikasi diubah agar cache diperbarui.
const VERSI = 'warungpintar-v48';
const BERKAS = ['./', './index.html', './css/style.css', './js/app.js', './js/platform-admin.js', './js/admin-dashboard.js', './js/db.js', './js/logic.js', './js/receipt.js',
  './js/xlsx.js', './js/config.js', './js/crypto.js', './js/currency.js', './js/supabase.js', './js/cloud-sync.js', './js/barcode-scanner.js',
  './manifest.webmanifest', './icons/icon-128.png', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/logo-reference.png', './icons/original-attached-icon.png', './icons/splash-1125x2436.png', './icons/splash-1170x2532.png', './icons/splash-2048x2732.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSI).then((cache) => Promise.all(BERKAS.map(async (file) => {
    const response = await fetch(new Request(file, { cache: 'reload' }));
    if (!response.ok) throw new Error(`Gagal memperbarui cache aplikasi: ${file} (${response.status}).`);
    await cache.put(file, response);
  }))));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys
      .filter((key) => key.startsWith('warungpintar-') && key !== VERSI)
      .map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});
// Serve one complete installed release. Updates activate after existing tabs close.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const asset = BERKAS.find((file) => new URL(file, self.registration.scope).pathname === url.pathname);
  if (!asset) return;
  e.respondWith(caches.open(VERSI).then(async (cache) => (await cache.match(asset)) || fetch(e.request)));
});
