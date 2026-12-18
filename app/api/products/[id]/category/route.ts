import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { quickCategory } from '@/lib/services/products';

export const dynamic = 'force-dynamic';

/** #241: Бараа хуудасны мөрөөс ангилах (Супер админ) — { categoryId | null } */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'products', need: 'edit' });
    const body = await req.json().catch(() => ({}));
    return json(await quickCategory(ctx.actor, Number(params.id), body));
  } catch (e) { return errorResponse(e); }
}
