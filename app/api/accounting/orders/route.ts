import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { accountingOrderSearch } from '@/lib/services/accounting/settle';

export const dynamic = 'force-dynamic';

/** #212: нягтлан захиалгын дугаараар хайх (хэзээний ч); #221: утсаар ч (олон бол жагсаалт, ?id= сонгоно) */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'accounting' });
    return json(await accountingOrderSearch(ctx.actor, req.nextUrl.searchParams.get('number'), req.nextUrl.searchParams.get('id')));
  } catch (e) { return errorResponse(e); }
}
