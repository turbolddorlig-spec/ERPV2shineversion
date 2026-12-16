import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { archivedCards, boardRev, getBoard } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** ?rev=1 — зөвхөн өөрчлөлтийн дугаар; ?archived=<page> — архив; бусад — бүтэн самбар */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const sp = req.nextUrl.searchParams;
    const id = Number(params.id);
    if (sp.get('rev')) return json(await boardRev(ctx.actor, id));
    if (sp.get('archived')) return json(await archivedCards(ctx.actor, id, Number(sp.get('archived'))));
    return json(await getBoard(ctx.actor, id));
  } catch (e) { return errorResponse(e); }
}
