/* مركز أترجة للدراسات: يحفظ الموقع على الجهاز ليُقرأ دون إنترنت.
   الصفحة والتقارير: الشبكة أولًا (ليصل كل تحديث فورًا)، ثم النسخة المحفوظة عند انقطاع الإنترنت.
   الصور والخطوط: المحفوظ أولًا. التقييمات والملاحظات (/api/) لا تُحفظ أبدًا.
   عند إضافة تقرير جديد: أضف ملفاته إلى FILES وغيّر رقم CACHE. */
const CACHE = 'research-v1';
const FILES = [
  './', 'index.html', 'manifest.webmanifest',
  'reports/gza-01.html', 'reports/gza-01.pdf',
  'img/logo.png', 'img/icon-192.png', 'img/icon-512.png', 'img/cover.webp', 'img/micro.webp', 'img/drop.gif',
  'img/water.webp', 'img/beaker.webp', 'img/lab.webp', 'img/hospital.webp', 'img/vaccine.webp', 'img/volunteers.webp', 'img/olive.webp'
];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('research-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const save = (req, res) => { if (res.ok && new URL(req.url).origin === location.origin) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); } return res; };
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) {
    // Google Fonts: keep a copy so the type stays right offline
    if (/fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) {
      e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return res; })));
    }
    return;
  }
  if (u.pathname.startsWith('/api/')) return;
  if (/\.(webp|png|gif|jpg|woff2)$/.test(u.pathname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => save(req, res))));
    return;
  }
  e.respondWith(fetch(req).then(res => save(req, res)).catch(() => caches.match(req).then(hit => hit || caches.match('index.html'))));
});
