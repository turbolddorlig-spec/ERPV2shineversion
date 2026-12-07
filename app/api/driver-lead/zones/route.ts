import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { driversNotOut, reassignAuto, setDriverZones, setZoneActive, startAutoAssign, stopAutoAssign, zonesView } from '@/lib/services/delivery/auto-assign';

export const dynamic = 'force-dynamic';

/** #228: жолоочийн бүс, автомат хуваарилалт */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'driver-lead' });
    const v = await zonesView(ctx.actor);
    return json({ ...v, notOut: v.canEdit ? await driversNotOut() : [] });
  } catch (e) { return errorResponse(e); }
}

/** zones { driverId, zones } · active { driverId, active } · start · stop — эрхийг үйлчилгээ шалгана */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'driver-lead' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action === 'zones') return json(await setDriverZones(ctx.actor, b));
    if (b.action === 'active') return json(await setZoneActive(ctx.actor, b));
    if (b.action === 'start') return json(await startAutoAssign(ctx.actor));
    if (b.action === 'stop') return json(await stopAutoAssign(ctx.actor));
    if (b.action === 'reassign') return json(await reassignAuto(ctx.actor));
    throw notFound();
  } catch (e) { return errorResponse(e); }
}
