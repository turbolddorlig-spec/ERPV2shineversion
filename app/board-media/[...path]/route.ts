import { readFile } from 'node:fs/promises';
import type { NextRequest } from 'next/server';
import { resolveBoardMediaPath } from '@/lib/storage';
import { requireApiUser } from '@/lib/http';
import { canSeeImage } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** #229: самбарын зураг — нэвтэрсэн, тэр самбарыг харах эрхтэй хэрэглэгчид (нийлүүлэгчийн зураг бусад нийлүүлэгчид харагдахгүй) */
export async function GET(req: NextRequest, { params }: { params: { path: string[] } }) {
  const file = resolveBoardMediaPath(params.path ?? []);
  if (!file) return new Response('Not found', { status: 404 });
  try {
    const ctx = await requireApiUser(req, { page: 'board', allowOutsideOffice: true });
    if (!(await canSeeImage(ctx.actor, params.path.join('/').replace(/-(sm|md|lg)\.webp$/, '')))) return new Response('Forbidden', { status: 403 });
    const data = await readFile(file);
    return new Response(data, { headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'private, max-age=31536000, immutable' } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}
