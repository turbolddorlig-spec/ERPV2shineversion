import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { addComment, archiveCard, cardDetail, cardReceipt, linkCardProduct, registerCardProduct, updateCard } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    return json(await cardDetail(ctx.actor, params.id));
  } catch (e) { return errorResponse(e); }
}

/** Талбар засах: { title, qty, link, note, price, cargo, isNew } */
export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    return json(await updateCard(ctx.actor, params.id, b));
  } catch (e) { return errorResponse(e); }
}

/** action: archive · restore · comment { text } · receipt { warehouseId, lines, note } · register { product } · link { productId } */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action === 'archive') return json(await archiveCard(ctx.actor, params.id, true));
    if (b.action === 'restore') return json(await archiveCard(ctx.actor, params.id, false));
    if (b.action === 'comment') return json(await addComment(ctx.actor, params.id, b.text));
    if (b.action === 'receipt') return json(await cardReceipt(ctx.actor, params.id, b));
    if (b.action === 'register') return json(await registerCardProduct(ctx.actor, params.id, (b.product ?? {}) as Record<string, unknown>), 201);
    if (b.action === 'link') return json(await linkCardProduct(ctx.actor, params.id, b.productId));
    throw notFound();
  } catch (e) { return errorResponse(e); }
}
