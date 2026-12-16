import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import { badRequest } from '@/lib/errors';
import { MAX_IMAGE_BYTES } from '@/lib/storage';
import { addCardImage } from '@/lib/services/board';

export const dynamic = 'force-dynamic';

/** multipart: file (Ctrl+V, чирж оруулах, сонгох) */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const ctx = await requireApiUser(req, { page: 'board' });
    const len = Number(req.headers.get('content-length') ?? 0);
    if (len > MAX_IMAGE_BYTES + 64 * 1024) throw badRequest('Зураг 10MB-аас том байна', 'image_too_large');
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') throw badRequest('Зураг сонгоно уу', 'image_empty');
    return json({ image: await addCardImage(ctx.actor, params.id, Buffer.from(await file.arrayBuffer())) }, 201);
  } catch (e) { return errorResponse(e); }
}
