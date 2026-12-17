import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { badRequest } from '@/lib/errors';
import { leadFlags, openFlagCount, returnFlag } from '@/lib/services/delivery/zone-flag';

export const dynamic = 'force-dynamic';

/** #236: «Миний бүс биш» — ?count=1 зөвхөн тоо; эс бөгөөс жагсаалт (50-аар) */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'driver-lead', need: 'view' });
    const sp = req.nextUrl.searchParams;
    if (sp.get('count')) return json({ count: await openFlagCount() });
    return json(await leadFlags(ctx.actor, { page: Number(sp.get('page') ?? 1) }));
  } catch (e) { return errorResponse(e); }
}

/** { action: 'return', id } — «↩ Жолоочид буцаах» */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'driver-lead', need: 'edit' });
    const body = await req.json().catch(() => ({}));
    if (body.action !== 'return') throw badRequest('Үйлдэл буруу');
    return json(await returnFlag(ctx.actor, body.id));
  } catch (e) { return errorResponse(e); }
}
