import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { badRequest } from '@/lib/errors';
import { ackIp, ipWatchView, setIpWatch } from '@/lib/services/ip-watch';

export const dynamic = 'force-dynamic';

/** #248 «🌐 Өөр газраас нэвтэрсэн» — жагсаалт, тохиргоо (зөвхөн Супер админ) */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'settings' });
    return json(await ipWatchView(ctx.actor));
  } catch (e) { return errorResponse(e); }
}
/** { action: 'ack', id } | { action: 'ack', all: true } | { action: 'config', enabled, skipRoles } */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'settings', need: 'edit' });
    const b = await req.json().catch(() => ({}));
    if (b.action === 'ack') return json(await ackIp(ctx.actor, b));
    if (b.action === 'config') return json(await setIpWatch(ctx.actor, b));
    throw badRequest('Үйлдэл буруу');
  } catch (e) { return errorResponse(e); }
}
