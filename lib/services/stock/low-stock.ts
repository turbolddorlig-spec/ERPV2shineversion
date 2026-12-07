import { Prisma } from '@prisma/client';
import { db } from '../../db';
import { badRequest, forbidden, notFound } from '../../errors';
import { writeAudit } from '../../audit';
import { canView } from '../../permissions';
import type { UserActor } from '../users';

/**
 * #227 (эзэн): «📉 50-аас доош» — агуулахын хүн бараагаа бодит тоотой тулгана.
 *  • Хувилбар (өнгө / хэмжээ) бүрээр: агуулахуудын нийт үлдэгдэл (журнал → StockBalance) босгоос (анх 50, Тохиргоо) бага,
 *    мөн өмнө нь босгоос ДЭЭШ байгаад доош орсон (анхнаасаа бага байсан нь ордоггүй).
 *  • Эрэмбэ: босгоос доош хамгийн түрүүнд орсон нь дээр (сүүлд доош орсон огноо — журналаас).
 *  • Супер админ «Нуух» — дахиж зарахгүй бараа, агуулахын хүнд харагдахгүй (буцаатал). Үлдэгдэл, борлуулалтад нөлөөгүй.
 * Зөвхөн уншдаг тооцоо; 2 минутын кэш.
 */
const KEY = 'lowStock';
export const LOW_STOCK_DEFAULT = 50;
const PAGE = 50;
const assertView = (a: UserActor) => { if (!canView(a.roles, 'warehouse')) throw forbidden(); };
const assertSA = (a: UserActor) => { if (!a.roles.includes('SUPER_ADMIN')) throw forbidden('Зөвхөн Супер админ'); };

export async function lowStockThreshold() {
  const r = await db.appSetting.findUnique({ where: { key: KEY } });
  const v = (r?.value ?? {}) as { threshold?: number };
  return Number.isInteger(v.threshold) && v.threshold! > 0 ? v.threshold! : LOW_STOCK_DEFAULT;
}

interface Row { variantId: number; since: Date; total: number }
let cache: { at: number; threshold: number; rows: Row[] } | null = null;
const CACHE_MS = process.env.NODE_ENV === 'test' ? 0 : 120_000;
export function bustLowStock() { cache = null; }

async function compute(threshold: number): Promise<Row[]> {
  if (cache && cache.threshold === threshold && Date.now() - cache.at < CACHE_MS) return cache.rows;
  // Агуулахын байршлын хөдөлгөөнөөр хувилбар бүрийн гүйлгээний үлдэгдэл → босгоос (≥) доош (<) орсон сүүлийн мөч
  const rows = await db.$queryRaw<{ variantId: number; since: Date; total: number }[]>`
    WITH wl AS (SELECT id FROM "StockLocation" WHERE kind = 'WAREHOUSE'),
    cur AS (SELECT b."variantId", sum(b.qty)::int AS q FROM "StockBalance" b WHERE b."locationId" IN (SELECT id FROM wl) GROUP BY 1),
    -- нийт орсон нь босгоос бага хувилбар хэзээ ч босгоос дээш байж чадахгүй — урьдчилан хасна (1 сая мөрт 7 сек → 0.2 сек)
    inn AS (SELECT m."variantId" FROM "StockMove" m WHERE m."toId" IN (SELECT id FROM wl) GROUP BY 1 HAVING sum(m.qty) >= ${threshold}),
    cand AS (
      SELECT v.id, COALESCE(cur.q, 0) AS q FROM inn JOIN "ProductVariant" v ON v.id = inn."variantId"
      JOIN "Product" p ON p.id = v."productId" LEFT JOIN cur ON cur."variantId" = v.id
      WHERE p.status <> 'ARCHIVED' AND COALESCE(cur.q, 0) < ${threshold}
    ),
    mv AS (
      SELECT m."variantId", m.id, m.at,
        (CASE WHEN m."toId" IN (SELECT id FROM wl) THEN m.qty ELSE 0 END) - (CASE WHEN m."fromId" IN (SELECT id FROM wl) THEN m.qty ELSE 0 END) AS d
      FROM "StockMove" m WHERE m."variantId" IN (SELECT id FROM cand)
    ),
    run AS (SELECT "variantId", id, at, sum(d) OVER (PARTITION BY "variantId" ORDER BY id) AS bal FROM mv),
    x AS (SELECT "variantId", at, bal, lag(bal) OVER (PARTITION BY "variantId" ORDER BY id) AS prev FROM run)
    SELECT x."variantId", max(x.at) AS since, max(c.q)::int AS total
    FROM x JOIN cand c ON c.id = x."variantId"
    WHERE x.prev >= ${threshold} AND x.bal < ${threshold}
    GROUP BY 1`;
  const out = rows.sort((a, b) => a.since.getTime() - b.since.getTime() || a.variantId - b.variantId);
  cache = { at: Date.now(), threshold, rows: out };
  return out;
}

export async function lowStockList(actor: UserActor, p: { tab?: string; q?: string; page?: number }) {
  assertView(actor);
  const sa = actor.roles.includes('SUPER_ADMIN');
  const tab = p.tab === 'hidden' && sa ? 'hidden' : 'open';
  const threshold = await lowStockThreshold();
  const [all, hiddenRows] = await Promise.all([compute(threshold), db.lowStockHidden.findMany()]);
  const hidden = new Map(hiddenRows.map((h) => [h.variantId, h]));
  let list = all.filter((r) => (tab === 'hidden' ? hidden.has(r.variantId) : !hidden.has(r.variantId)));
  // Нуусан табд: босгоос дээш гарсан ч нуусан бүх хувилбар (буцаахад)
  if (tab === 'hidden') {
    const inList = new Set(list.map((r) => r.variantId));
    for (const h of hiddenRows) if (!inList.has(h.variantId)) list.push({ variantId: h.variantId, since: h.hiddenAt, total: -1 });
  }
  const ids = list.map((r) => r.variantId);
  const vs = ids.length ? await db.productVariant.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, color: true, size: true, product: { select: { id: true, code: true, name: true, shelfCode: true, status: true, images: { where: { isMain: true }, take: 1, select: { fileKey: true } } } } } }) : [];
  const vm = new Map(vs.map((v) => [v.id, v]));
  const q = String(p.q ?? '').trim().toLowerCase();
  if (q) list = list.filter((r) => { const v = vm.get(r.variantId); return !!v && (v.code.toLowerCase().includes(q) || v.product.name.toLowerCase().includes(q)); });
  // нуусан бараа одоогийн нийт үлдэгдэл (босгоос дээш гарсан бол)
  const unknown = list.filter((r) => r.total < 0).map((r) => r.variantId);
  if (unknown.length) {
    const t = await db.$queryRaw<{ variantId: number; q: number }[]>`SELECT b."variantId", sum(b.qty)::int AS q FROM "StockBalance" b JOIN "StockLocation" l ON l.id = b."locationId" AND l.kind = 'WAREHOUSE' WHERE b."variantId" IN (${Prisma.join(unknown)}) GROUP BY 1`;
    const tm = new Map(t.map((x) => [x.variantId, x.q]));
    for (const r of list) if (r.total < 0) r.total = tm.get(r.variantId) ?? 0;
  }
  const page = Math.max(1, Math.floor(Number(p.page) || 1));
  const { mediaUrl } = await import('../../storage');
  const openCount = all.filter((r) => !hidden.has(r.variantId)).length;
  return {
    threshold, tab, page, pages: Math.max(1, Math.ceil(list.length / PAGE)), total: list.length, counts: { open: openCount, hidden: sa ? hiddenRows.length : 0 }, canHide: sa,
    items: list.slice((page - 1) * PAGE, page * PAGE).map((r) => {
      const v = vm.get(r.variantId); const h = hidden.get(r.variantId);
      return {
        variantId: r.variantId, code: v?.code ?? `#${r.variantId}`, name: v?.product.name ?? '', label: [v?.color, v?.size].filter(Boolean).join(' · '),
        productId: v?.product.id ?? null, shelfCode: v?.product.shelfCode ?? null, thumb: v?.product.images[0] ? mediaUrl(v.product.images[0].fileKey, 'sm') : null,
        total: r.total, since: tab === 'hidden' && !all.some((x) => x.variantId === r.variantId) ? null : r.since,
        hidden: h ? { at: h.hiddenAt, by: h.hiddenByName } : null,
      };
    }),
  };
}

export async function setLowStockHidden(actor: UserActor, variantIdIn: unknown, hide: boolean) {
  assertSA(actor);
  const variantId = Number(variantIdIn);
  const v = Number.isInteger(variantId) && variantId > 0 ? await db.productVariant.findUnique({ where: { id: variantId }, select: { code: true } }) : null;
  if (!v) throw notFound('Бараа олдсонгүй');
  await db.$transaction(async (tx) => {
    if (hide) await tx.lowStockHidden.upsert({ where: { variantId }, create: { variantId, hiddenByName: actor.name }, update: {} });
    else await tx.lowStockHidden.deleteMany({ where: { variantId } });
    await writeAudit(actor, hide ? 'stock.low_hidden' : 'stock.low_unhidden', 'ProductVariant', String(variantId), { code: v.code }, tx, ['stock']);
  });
  return { ok: true };
}

export async function setLowStockThreshold(actor: UserActor, nIn: unknown) {
  assertSA(actor);
  const n = Number(nIn);
  if (!Number.isInteger(n) || n < 1 || n > 100_000) throw badRequest('Босго: 1–100000');
  const before = await lowStockThreshold();
  await db.$transaction(async (tx) => {
    await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: { threshold: n }, updatedById: actor.id }, update: { value: { threshold: n }, updatedById: actor.id } });
    await writeAudit(actor, 'settings.low_stock', 'AppSetting', KEY, { from: before, to: n }, tx, ['settings', 'stock']);
  });
  cache = null;
  return { threshold: n };
}
