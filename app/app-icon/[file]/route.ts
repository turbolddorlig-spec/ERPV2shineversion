import type { NextRequest } from 'next/server';
import { appIcon } from '@/lib/services/brand';

export const dynamic = 'force-dynamic';

/** #233 Утсанд суулгадаг апп-ын дүрс (нийтэд — апп суулгахад браузер cookie-гүй татдаг). Хаяг нь ?v=-тэй тул cache */
export async function GET(_req: NextRequest, { params }: { params: { file: string } }) {
  const buf = await appIcon(params.file);
  if (!buf) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(buf), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' } });
}
