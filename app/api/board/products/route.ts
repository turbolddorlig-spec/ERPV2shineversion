import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { boardProducts } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** #229d «+ Карт нэмэх»: ERP-ийн бараа хайх ?columnId=&q= (компанийн самбарт) */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const sp = req.nextUrl.searchParams;
    return json(await boardProducts(ctx.actor, sp.get('columnId'), sp.get('q')));
  } catch (e) { return errorResponse(e); }
}
