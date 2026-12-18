import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { deleteCategory, updateCatalogItem } from '@/lib/services/catalog';
import { notFound } from '@/lib/errors';

export const dynamic = 'force-dynamic';

export async function PATCH(req: NextRequest, { params }: { params: { kind: string; id: string } }) {
  try {
    const ctx = await requireApiUser(req);
    const body = await req.json().catch(() => ({}));
    return json({ item: await updateCatalogItem(ctx.actor, params.kind, Number(params.id), body) });
  } catch (e) { return errorResponse(e); }
}

/** #241: ангилал устгах (Супер админ) — бараанууд ангилалгүй болно */
export async function DELETE(req: NextRequest, { params }: { params: { kind: string; id: string } }) {
  try {
    const ctx = await requireApiUser(req);
    if (params.kind !== 'categories') throw notFound();
    return json(await deleteCategory(ctx.actor, Number(params.id)));
  } catch (e) { return errorResponse(e); }
}
