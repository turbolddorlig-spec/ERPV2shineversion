import { brandText, getBrand } from '@/lib/services/brand';

export const dynamic = 'force-dynamic';

/**
 * #233 (эзэн): утсанд суулгадаг апп (PWA). Нэр, дүрс — Тохиргооны лого, нэрээс (компани бүр өөрийнх).
 * Нээхэд «/» → хэрэглэгчийн эрхээр өөрийн нүүр хуудас (жолооч → Миний хүргэлт). Нийтэд (браузер cookie-гүй татдаг) — нэрээс өөр мэдээлэлгүй.
 */
export async function GET() {
  const b = await getBrand();
  const name = brandText(b);
  const v = b.logoVersion ?? 0;
  const icon = (file: string, size: number, purpose = 'any') => ({ src: `/app-icon/${file}?v=${v}`, sizes: `${size}x${size}`, type: 'image/png', purpose });
  const m = {
    id: '/', name, short_name: name, description: `${name} — захиалгын систем`, lang: 'mn',
    start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
    background_color: '#F4F2EE', theme_color: '#16181D',
    icons: [icon('icon-192.png', 192), icon('icon-512.png', 512), icon('maskable-512.png', 512, 'maskable')],
  };
  return new Response(JSON.stringify(m), { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' } });
}
