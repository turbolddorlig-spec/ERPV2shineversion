import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { updateCardImage } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** action: cover (нүүр болгох) · delete */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action !== 'cover' && b.action !== 'delete') throw notFound();
    return json(await updateCardImage(ctx.actor, params.id, b.action));
  } catch (e) { return errorResponse(e); }
}
