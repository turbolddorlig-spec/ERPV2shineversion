import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { columnCards } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** Баганын дараагийн картууд: ?offset= */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    return json(await columnCards(ctx.actor, Number(params.id), Number(req.nextUrl.searchParams.get('offset') ?? 0), req.nextUrl.searchParams.get('q') ?? ''));
  } catch (e) { return errorResponse(e); }
}
