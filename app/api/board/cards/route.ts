import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { addCard, copyCard, moveCard } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** action: add { columnId, title, ... } · move { cardId, columnId, index } · copy { cardId, columnId } */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action === 'add') return json(await addCard(ctx.actor, b), 201);
    if (b.action === 'move') return json(await moveCard(ctx.actor, b));
    if (b.action === 'copy') return json(await copyCard(ctx.actor, b), 201);
    throw notFound();
  } catch (e) { return errorResponse(e); }
}
