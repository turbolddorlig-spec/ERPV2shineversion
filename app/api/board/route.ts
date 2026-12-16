import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { boardsFor } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** #229: хэрэглэгчийн харах самбарууд */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    return json(await boardsFor(ctx.actor));
  } catch (e) { return errorResponse(e); }
}
