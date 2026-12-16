import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { allCards } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** «Бүх бараа» (маркетинг): ?q=&page= — үнэгүй */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const sp = req.nextUrl.searchParams;
    return json(await allCards(ctx.actor, { q: sp.get('q') ?? '', page: Number(sp.get('page') ?? 1) }));
  } catch (e) { return errorResponse(e); }
}
