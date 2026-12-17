import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { notFound } from '@/lib/errors';
import { addColumn, columnViewers, moveColumn, removeColumn, renameColumn, setColumnMarksOrdered, setColumnResetsDate, setColumnViewers, setReorderColumnHidden } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** action: add { boardId, name } · rename { columnId, name } · move { columnId, index } · remove { columnId } · viewers { columnId } · setViewers { columnId, userIds } · resetsDate { columnId, on } · marksOrdered { columnId, on } */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (b.action === 'add') return json(await addColumn(ctx.actor, b), 201);
    if (b.action === 'rename') return json(await renameColumn(ctx.actor, b));
    if (b.action === 'move') return json(await moveColumn(ctx.actor, b));
    if (b.action === 'remove') return json(await removeColumn(ctx.actor, b));
    if (b.action === 'viewers') return json(await columnViewers(ctx.actor, b.columnId));
    if (b.action === 'setViewers') return json(await setColumnViewers(ctx.actor, b));
    if (b.action === 'resetsDate') return json(await setColumnResetsDate(ctx.actor, b));
    if (b.action === 'marksOrdered') return json(await setColumnMarksOrdered(ctx.actor, b));
    if (b.action === 'reorderHidden') return json(await setReorderColumnHidden(ctx.actor, b));
    throw notFound();
  } catch (e) { return errorResponse(e); }
}
