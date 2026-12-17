/* #233 Утсанд суулгадаг апп. Юуг ч хадгалахгүй (cache-гүй) — захиалга, үлдэгдэл үргэлж серверээс шинээр.
   Зөвхөн интернэт тасарсан үед хуудас нээхэд «Интернэт алга» гэж харуулна. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
const OFFLINE = '<!doctype html><html lang="mn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Интернэт алга</title></head>'
  + '<body style="margin:0;font-family:-apple-system,Roboto,Arial,sans-serif;background:#F4F2EE;color:#16181D;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box">'
  + '<div><div style="font-size:48px">📶</div><h1 style="font-size:20px;margin:12px 0 6px">Интернэт холболт алга</h1><p style="color:#555;margin:0 0 18px">Холболтоо шалгаад дахин оролдоно уу.</p>'
  + '<button onclick="location.reload()" style="font-size:16px;font-weight:700;padding:12px 22px;border:0;border-radius:12px;background:#E8590C;color:#fff">Дахин оролдох</button></div></body></html>';
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })));
});
