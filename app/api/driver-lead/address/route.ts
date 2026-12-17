import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { leadSetAddress } from '@/lib/services/delivery/zone-flag';

export const dynamic = 'force-dynamic';

/** #236: { id, district, khoroo?, version } — ахлах жолооч дүүрэг / хороо засна */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'driver-lead', need: 'edit' });
    const body = await req.json().catch(() => ({}));
    return json(await leadSetAddress(ctx.actor, body.id, body));
  } catch (e) { return errorResponse(e); }
}
