import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { lowStockList, setLowStockHidden, setLowStockThreshold } from '@/lib/services/stock/low-stock';

export const dynamic = 'force-dynamic';

/** #227: «50-аас доош» — агуулахын хүн харна */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'warehouse' });
    const sp = req.nextUrl.searchParams;
    return json(await lowStockList(ctx.actor, { tab: sp.get('tab') ?? undefined, q: sp.get('q') ?? undefined, page: Number(sp.get('page')) || 1 }));
  } catch (e) { return errorResponse(e); }
}

/** hide / unhide { variantId } · threshold { value } — зөвхөн Супер админ (үйлчилгээ шалгана) */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'warehouse' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action === 'hide' || b.action === 'unhide') return json(await setLowStockHidden(ctx.actor, b.variantId, b.action === 'hide'));
    if (b.action === 'threshold') return json(await setLowStockThreshold(ctx.actor, b.value));
    throw notFound();
  } catch (e) { return errorResponse(e); }
}
