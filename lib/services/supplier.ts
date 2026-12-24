import { Prisma } from '@prisma/client';
import { db } from '../db';
import { AppError, badRequest, conflict, forbidden, notFound } from '../errors';
import { writeAudit } from '../audit';
import { canEdit, canView } from '../permissions';
import { dateOnly, isYmd, ubDay, ubDayStart, ymdOf } from '../ubdate';
import { addDays } from './delivery/core';
import { createUser, resetPassword, type UserActor } from './users';
import { withHeavy } from '../heavy';

type Tx = Prisma.TransactionClient;

/**
 * Модуль 7в — Нийлүүлэгч (гадны дэлгүүр), хуучин «Гадны дэлгүүр удирдлага»-ын логикоор (#96–#98):
 *   борлуулалт − (1 ширхэгийн суутгал × авсан тоо) = цэвэр дүн → нийлүүлэгчид шилжүүлнэ.
 * Засвар (эзэнд хохиролгүй):
 *   • өдөр = ПАДААНЫ өдөр (Улаанбаатар), зөвхөн ХҮРГЭГДСЭН, үйлчлүүлэгчийн АВСАН тоо; хөнгөлөлтийг хямдарсан бараа өөрөө хүлээнэ (мөрийн үнэ);
 *   • нэг бараа нэг л нийлүүлэгчид (DB partial unique), хугацаагаар; тооцоог сервер хийнэ; суутгалыг гараар зөвхөн Супер админ;
 *   • шилжүүлсэн өдөр түгжигдэнэ; дараа нь гарсан буцаалт/нэмэгдэл автоматаар зөвхөн нийлүүлэгчийн барааны дүнгээр дараагийн шилжүүлгэд;
 *   • жолоочийн нэмэлт борлуулалт (EXTRA_SALE) мөн тооцогдоно. Барааны үлдэгдэлд огт хүрэхгүй.
 */
const OPEN = 'OPEN';
const DONE = 'TRANSFERRED';
const SYNC_DAYS = 90;
const MAX_RANGE = 93;

const money = (n: number) => `${n.toLocaleString('en-US')}₮`;
const isSA = (a: UserActor) => a.roles.includes('SUPER_ADMIN');
const assertSA = (a: UserActor) => { if (!isSA(a)) throw forbidden('Суутгалын дүнг зөвхөн Супер админ өөрчилнө'); };
const assertAdmin = (a: UserActor) => { if (!canEdit(a.roles, 'supplier')) throw forbidden('Нийлүүлэгчийн тооцоог Супер админ, Админ хөтөлнө'); };
const cleanInt = (v: unknown, label: string, max = 100_000_000) => {
  const n = v === '' || v === null || v === undefined ? 0 : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) throw badRequest(`${label} буруу`);
  return n;
};
const cleanText = (v: unknown, max: number) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const cleanDate = (v: unknown, label = 'Огноо') => { if (!isYmd(v)) throw badRequest(`${label} буруу`); return v; };
const shopIdOf = (v: unknown) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw badRequest('Дэлгүүр буруу'); return n; };
const lockShop = (tx: Tx, shopId: number) => tx.$executeRaw`SELECT pg_advisory_xact_lock(7300, ${shopId}::int)`;

// ───────────── Шууд тооцоо (падааны өдрөөр) ─────────────

interface LiveItem { date: string; source: string; orderNumber: string; productId: number; qty: number; sales: number }

/** Хүргэгдсэн (авсан тоо) мөрүүд + жолоочийн нэмэлт борлуулалт — тухайн өдөр тухайн дэлгүүрт хувиарлагдсан бараагаар */
async function liveItems(tx: Tx | typeof db, shopId: number, from: string, to: string): Promise<LiveItem[]> {
  const rows = await tx.$queryRaw<{ date: Date; source: string; orderNumber: string; productId: number; qty: number; sales: number }[]>`
    WITH asg AS (SELECT "productId", "fromDate", "toDate" FROM "SupplierProduct" WHERE "shopId" = ${shopId})
    SELECT h.date, 'o:' || o.id AS source, o.number AS "orderNumber", l."productId",
           sum(l.qty - l."refusedQty")::int AS qty, sum((l.qty - l."refusedQty") * l."unitPrice")::bigint AS sales
    FROM "Handover" h
    JOIN "HandoverOrder" ho ON ho."handoverId" = h.id AND ho."removedAt" IS NULL
    JOIN "Order" o ON o.id = ho."orderId" AND o."handoverId" = h.id AND o.status = 'DELIVERED'
    JOIN "OrderLine" l ON l."orderId" = o.id
    JOIN asg a ON a."productId" = l."productId" AND a."fromDate" <= h.date AND (a."toDate" IS NULL OR a."toDate" > h.date)
    WHERE h.date >= ${dateOnly(from)}::date AND h.date <= ${dateOnly(to)}::date
    GROUP BY 1, 2, 3, 4 HAVING sum(l.qty - l."refusedQty") > 0
    UNION ALL
    SELECT (d."createdAt" + interval '8 hours')::date, 'd:' || d.id, 'Нэмэлт борлуулалт · ' || d."driverName", v."productId",
           sum(dl.qty)::int, sum(dl.qty * dl."unitPrice")::bigint
    FROM "DriverDoc" d
    JOIN "DriverDocLine" dl ON dl."docId" = d.id
    JOIN "ProductVariant" v ON v.id = dl."variantId"
    JOIN asg a ON a."productId" = v."productId" AND a."fromDate" <= (d."createdAt" + interval '8 hours')::date
      AND (a."toDate" IS NULL OR a."toDate" > (d."createdAt" + interval '8 hours')::date)
    WHERE d.kind = 'EXTRA_SALE' AND d.status = 'DONE' AND d."createdAt" >= ${ubDayStart(from)} AND d."createdAt" < ${ubDayStart(addDays(to, 1))}
    GROUP BY 1, 2, 3, 4 HAVING sum(dl.qty) > 0`;
  return rows.map((r) => ({ ...r, sales: Number(r.sales), date: ymdOf(r.date) }));
}

/** Цуцалсан тоо (падаанд байсан, цуцлагдсан + хүлээж аваагүй) ба дуусаагүй захиалгын тоо */
async function dayExtras(tx: Tx | typeof db, shopId: number, from: string, to: string) {
  const rows = await tx.$queryRaw<{ date: Date; productId: number | null; cancelled: number; unfinished: number }[]>`
    WITH asg AS (SELECT "productId", "fromDate", "toDate" FROM "SupplierProduct" WHERE "shopId" = ${shopId})
    SELECT h.date, l."productId",
           sum(CASE WHEN o.status = 'CANCELLED' THEN l.qty WHEN o.status = 'DELIVERED' THEN l."refusedQty" ELSE 0 END)::int AS cancelled,
           count(DISTINCT CASE WHEN o.status NOT IN ('DELIVERED', 'CANCELLED') THEN o.id END)::int AS unfinished
    FROM "Handover" h
    JOIN "HandoverOrder" ho ON ho."handoverId" = h.id AND ho."removedAt" IS NULL
    JOIN "Order" o ON o.id = ho."orderId" AND o."handoverId" = h.id
    JOIN "OrderLine" l ON l."orderId" = o.id
    JOIN asg a ON a."productId" = l."productId" AND a."fromDate" <= h.date AND (a."toDate" IS NULL OR a."toDate" > h.date)
    WHERE h.date >= ${dateOnly(from)}::date AND h.date <= ${dateOnly(to)}::date
    GROUP BY 1, 2`;
  return rows.map((r) => ({ ...r, date: ymdOf(r.date) }));
}

export interface Line {
  productId: number; code: string; name: string; qty: number; cancelledQty: number; unitPrice: number; sales: number;
  operatorCost: number; deliveryCost: number; marketingCost: number; otherCost: number; otherNote: string;
  deduction: number; net: number; manual: boolean; manualNote: string;
  perUnit: { operatorCost: number; deliveryCost: number; marketingCost: number; otherCost: number };
}
export interface AdjView { id: number; kind: string; kindLabel: string; sourceDate: string | null; orderNumber: string | null; productName: string | null; qty: number; sales: number; deduction: number; amount: number; reason: string; createdAt: Date; appliedDate: string | null }
export interface DayCalc {
  shopId: number; date: string; status: 'OPEN' | 'TRANSFERRED'; lines: Line[];
  totals: { qty: number; cancelledQty: number; sales: number; deductions: number; net: number };
  unfinished: number; adjustments: AdjView[]; adjTotal: number; payable: number; carry: number;
  transferredAt: Date | null; transferredByName: string | null; version: number;
  /** Шилжүүлсний дараа илэрсэн буцаалт/нэмэгдэл (шилжүүлсэн өдөрт) */
  laterChanges?: AdjView[];
}
/** perUnit (аудит Б19): 1 ширхэгийн суутгал — хүргэгдсэн тоогоор үржинэ. perUnit-гүй (хуучин) бичлэг = нийт дүн */
type Override = { operatorCost: number; deliveryCost: number; marketingCost: number; otherCost: number; note: string; perUnit?: boolean };
type DayRowDb = Prisma.SupplierDayGetPayload<object>;

const KIND_LABEL: Record<string, string> = { REFUND: 'Буцаалт', ADDITION: 'Нэмэгдэл', CARRY: 'Өмнөх үлдэгдэл' };

async function productInfo(tx: Tx | typeof db, ids: number[]) {
  if (!ids.length) return new Map<number, { code: string; name: string }>();
  const ps = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } });
  return new Map(ps.map((p) => [p.id, { code: p.code, name: p.name }]));
}

/** Нээлттэй (шилжүүлээгүй) өдрүүдийн тооцоо — хүрээгээр нэг удаа уншина */
async function computeLive(tx: Tx | typeof db, shopId: number, from: string, to: string, dayRows: DayRowDb[]) {
  const [items, extras, deds] = await Promise.all([
    liveItems(tx, shopId, from, to),
    dayExtras(tx, shopId, from, to),
    tx.supplierDeduction.findMany({ where: { shopId } }),
  ]);
  const ded = new Map(deds.map((d) => [d.productId, d]));
  const ovByDate = new Map(dayRows.map((d) => [ymdOf(d.date), (d.overrides ?? {}) as Record<string, Override>]));
  const pids = new Set<number>([...items.map((i) => i.productId), ...extras.flatMap((e) => (e.productId ? [e.productId] : []))]);
  const info = await productInfo(tx, [...pids]);
  const byDate = new Map<string, { lines: Map<number, Line>; unfinished: number; items: LiveItem[] }>();
  const slot = (date: string) => { let s = byDate.get(date); if (!s) { s = { lines: new Map(), unfinished: 0, items: [] }; byDate.set(date, s); } return s; };
  const line = (date: string, pid: number) => {
    const s = slot(date);
    let l = s.lines.get(pid);
    if (!l) {
      const p = info.get(pid) ?? { code: String(pid), name: String(pid) };
      const c = ded.get(pid);
      l = { productId: pid, code: p.code, name: p.name, qty: 0, cancelledQty: 0, unitPrice: 0, sales: 0, operatorCost: 0, deliveryCost: 0, marketingCost: 0, otherCost: 0,
        otherNote: c?.otherNote ?? '', deduction: 0, net: 0, manual: false, manualNote: '',
        perUnit: { operatorCost: c?.operatorCost ?? 0, deliveryCost: c?.deliveryCost ?? 0, marketingCost: c?.marketingCost ?? 0, otherCost: c?.otherCost ?? 0 } };
      s.lines.set(pid, l);
    }
    return l;
  };
  for (const i of items) { const l = line(i.date, i.productId); l.qty += i.qty; l.sales += i.sales; slot(i.date).items.push(i); }
  // Хуучин шиг: дуусаагүй захиалга бүрийг өдөрт нэг удаа тоолно (бараа бүрээр давхардуулахгүй)
  const unf = new Map<string, number>();
  for (const e of extras) {
    if (e.productId && e.cancelled > 0) line(e.date, e.productId).cancelledQty += e.cancelled;
    if (e.unfinished > 0) unf.set(e.date, Math.max(unf.get(e.date) ?? 0, e.unfinished));
  }
  if (unf.size) {
    const exact = await tx.$queryRaw<{ date: Date; n: number }[]>`
      WITH asg AS (SELECT "productId", "fromDate", "toDate" FROM "SupplierProduct" WHERE "shopId" = ${shopId})
      SELECT h.date, count(DISTINCT o.id)::int AS n
      FROM "Handover" h
      JOIN "HandoverOrder" ho ON ho."handoverId" = h.id AND ho."removedAt" IS NULL
      JOIN "Order" o ON o.id = ho."orderId" AND o."handoverId" = h.id AND o.status NOT IN ('DELIVERED', 'CANCELLED')
      WHERE h.date >= ${dateOnly(from)}::date AND h.date <= ${dateOnly(to)}::date
        AND EXISTS (SELECT 1 FROM "OrderLine" l JOIN asg a ON a."productId" = l."productId" AND a."fromDate" <= h.date AND (a."toDate" IS NULL OR a."toDate" > h.date) WHERE l."orderId" = o.id)
      GROUP BY 1`;
    for (const r of exact) slot(ymdOf(r.date)).unfinished = r.n;
  }
  const out = new Map<string, { lines: Line[]; unfinished: number; items: LiveItem[] }>();
  for (const [date, s] of byDate) {
    const ov = ovByDate.get(date) ?? {};
    const lines = [...s.lines.values()].map((l) => {
      const o = ov[String(l.productId)];
      const k = o?.perUnit ? l.qty : 1;
      const r = o
        ? { ...l, operatorCost: o.operatorCost * k, deliveryCost: o.deliveryCost * k, marketingCost: o.marketingCost * k, otherCost: o.otherCost * k, manual: true, manualNote: o.note, manualPerUnit: o.perUnit ? { operatorCost: o.operatorCost, deliveryCost: o.deliveryCost, marketingCost: o.marketingCost, otherCost: o.otherCost } : null }
        : { ...l, operatorCost: l.perUnit.operatorCost * l.qty, deliveryCost: l.perUnit.deliveryCost * l.qty, marketingCost: l.perUnit.marketingCost * l.qty, otherCost: l.perUnit.otherCost * l.qty };
      r.deduction = r.operatorCost + r.deliveryCost + r.marketingCost + r.otherCost;
      r.net = r.sales - r.deduction;
      r.unitPrice = r.qty > 0 ? Math.round(r.sales / r.qty) : 0;
      return r;
    }).sort((a, b) => a.name.localeCompare(b.name));
    out.set(date, { lines, unfinished: s.unfinished, items: s.items });
  }
  return out;
}

const totalsOf = (lines: Line[]) => ({
  qty: lines.reduce((a, l) => a + l.qty, 0), cancelledQty: lines.reduce((a, l) => a + l.cancelledQty, 0),
  sales: lines.reduce((a, l) => a + l.sales, 0), deductions: lines.reduce((a, l) => a + l.deduction, 0), net: lines.reduce((a, l) => a + l.net, 0),
});

function adjView(a: Prisma.SupplierAdjustmentGetPayload<object>, appliedDates: Map<number, string>): AdjView {
  return { id: a.id, kind: a.kind, kindLabel: KIND_LABEL[a.kind] ?? a.kind, sourceDate: a.sourceDate ? ymdOf(a.sourceDate) : null, orderNumber: a.orderNumber,
    productName: a.productName, qty: a.qty, sales: a.sales, deduction: a.deduction, amount: a.amount, reason: a.reason, createdAt: a.createdAt,
    appliedDate: a.appliedDayId ? appliedDates.get(a.appliedDayId) ?? null : null };
}

// ───────────── Шилжүүлсний дараах буцаалт / нэмэгдэл (автомат) ─────────────

/**
 * Сүүлийн 90 хоногт шилжүүлсэн өдрүүдийн хуулбарыг одоогийн байдалтай харьцуулна:
 * хүргэсний дараа цуцлагдсан/хүлээж аваагүй → БУЦААЛТ (−, зөвхөн нийлүүлэгчийн барааны цэвэр дүн), хожим хүргэгдсэн → НЭМЭГДЭЛ (+).
 */
/**
 * Аудит #151: харах (GET) хүсэлт бүр 90 хоногийг дахин тооцоолж дэлгүүрийг түгжихгүй — 60 сек тутам нэг удаа, өөр хүсэлт
 * тооцоолж байвал хүлээхгүй (арын ажил 5 мин тутам бүх дэлгүүрийг шинэчилнэ). Шилжүүлэх, засахад үргэлж бүтэн тооцоолно.
 */
const lastSync = new Map<number, number>();
/** Тестэд санах ойгүй (шууд тоо) */
const CACHE_MS = process.env.NODE_ENV === 'test' ? 0 : 60_000;
export async function syncIfStale(shopId: number) {
  if (CACHE_MS && Date.now() - (lastSync.get(shopId) ?? 0) < CACHE_MS) return 0;
  lastSync.set(shopId, Date.now());
  return syncAdjustments(shopId, { tryLock: true }).catch((e) => { lastSync.delete(shopId); console.error('[supplier] sync', (e as Error).message); return 0; });
}
/** Арын ажил: бүх идэвхтэй дэлгүүр */
export async function syncAllShops() {
  const shops = await db.supplierShop.findMany({ where: { isActive: true }, select: { id: true } });
  let n = 0;
  for (const s of shops) { n += await syncAdjustments(s.id, { tryLock: true }).catch(() => 0); lastSync.set(s.id, Date.now()); }
  return n;
}

export async function syncAdjustments(shopId: number, opts: { tryLock?: boolean } = {}) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
    if (opts.tryLock) {
      const [g] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(7300, ${shopId}::int) AS ok`;
      if (!g?.ok) return 0; // өөр хүсэлт яг одоо тооцоолж байна
    } else await lockShop(tx, shopId);
    const since = addDays(ubDay(), -SYNC_DAYS);
    const days = await tx.supplierDay.findMany({ where: { shopId, status: DONE, date: { gte: dateOnly(since) } }, include: { items: true } });
    if (!days.length) return 0;
    const dates = days.map((d) => ymdOf(d.date)).sort();
    const live = await liveItems(tx, shopId, dates[0]!, dates[dates.length - 1]!);
    const liveMap = new Map(live.map((i) => [`${i.date}|${i.source}|${i.productId}`, i]));
    const deds = new Map((await tx.supplierDeduction.findMany({ where: { shopId } })).map((d) => [d.productId, d]));
    let created = 0;
    const info = await productInfo(tx, [...new Set([...days.flatMap((d) => d.items.map((i) => i.productId)), ...live.map((i) => i.productId)])]);
    for (const day of days) {
      const date = ymdOf(day.date);
      const seen = new Set<string>();
      const todo: { item: Prisma.SupplierDayItemGetPayload<object> | null; l: LiveItem | undefined }[] = [];
      for (const it of day.items) { const k = `${date}|${it.source}|${it.productId}`; seen.add(k); todo.push({ item: it, l: liveMap.get(k) }); }
      for (const l of live) { const k = `${l.date}|${l.source}|${l.productId}`; if (l.date === date && !seen.has(k)) todo.push({ item: null, l }); }
      for (const { item, l } of todo) {
        const eff = item ? item.qty - item.adjustedQty : 0;
        const cur = l?.qty ?? 0;
        const diff = cur - eff;
        if (diff === 0) continue;
        const pid = item?.productId ?? l!.productId;
        const name = info.get(pid)?.name ?? String(pid);
        const orderNumber = item?.orderNumber ?? l!.orderNumber;
        const per = deds.get(pid);
        // Аудит #151: шилжүүлсэн өдрийн суутгал (Супер админы гараар засварыг оруулаад) — одоогийн тохиргоогоор биш
        const dayOv = ((day.overrides ?? {}) as Record<string, Override>)[String(pid)];
        const snapLine = ((day.snapshot as unknown as DayCalc | null)?.lines ?? []).find((x) => x.productId === pid && x.qty > 0);
        const perUnitDed = item && item.qty > 0 ? item.deduction / item.qty
          : dayOv?.perUnit ? dayOv.operatorCost + dayOv.deliveryCost + dayOv.marketingCost + dayOv.otherCost
          : snapLine ? snapLine.deduction / snapLine.qty
          : (per ? per.operatorCost + per.deliveryCost + per.marketingCost + per.otherCost : 0);
        const x = Math.abs(diff);
        let sales: number;
        let deduction = Math.round(perUnitDed * x);
        if (diff < 0) sales = item && item.qty > 0 ? Math.round((item.sales * x) / item.qty) : 0;
        else sales = l && l.qty > 0 ? Math.round((l.sales * x) / l.qty) : 0;
        // Шилжүүлсний дараа НЭМЖ олгосон мөр буцвал (#124-2): тэр нэмэгдлийн яг дүнгээр буцааж хасна (−(борлуулалт − суутгал))
        if (diff < 0 && item && item.qty === 0) {
          const adds = await tx.supplierAdjustment.findMany({ where: { shopId, sourceDayId: day.id, orderNumber, productId: pid, kind: 'ADDITION' }, orderBy: { id: 'desc' } });
          const aq = adds.reduce((n, a) => n + a.qty, 0);
          if (aq > 0) {
            sales = Math.round((adds.reduce((n, a) => n + a.sales, 0) * x) / aq);
            deduction = Math.round((adds.reduce((n, a) => n + a.deduction, 0) * x) / aq);
          }
        }
        const amount = diff < 0 ? -(sales - deduction) : sales - deduction;
        // Аудит Б20: барааг хожуу оноосон (шилжүүлэхээс өмнө хүргэгдсэн байсан) бол «нөхөн олголт» гэж тодорхой бичнэ
        let assignedLater = false; let reassigned = false; let unassigned = false;
        if (diff > 0 && day.transferredAt) {
          const od = await tx.order.findUnique({ where: { number: orderNumber }, select: { deliveredAt: true } });
          const before = !!od?.deliveredAt && od.deliveredAt <= day.transferredAt;
          if (!item) assignedLater = before; else reassigned = before; // #252: эхлэх огноо засагдаж дахин тооцоонд орсон
        }
        // #252: захиалга хүргэгдсэн хэвээр боловч бараа энэ нийлүүлэгчийн тооцооноос гарсан (эхлэх огноо / хасалт) — «буцаасан» биш
        if (diff < 0 && l === undefined && orderNumber && !orderNumber.startsWith('Нэмэлт')) {
          const od = await tx.order.findUnique({ where: { number: orderNumber }, select: { status: true } });
          unassigned = od?.status === 'DELIVERED';
        }
        const reason = diff < 0 && unassigned
          ? `${orderNumber} — «${name}» ${x} ширхэг: бараа ${date}-нд энэ нийлүүлэгчийн тооцоонд хамаарахаа больсон (эхлэх огноо хойшилсон эсвэл хасагдсан). Тэр үед олгосон ${money(sales)} борлуулалтаас суутгал ${money(deduction)}-ийг хасаад ${money(sales - deduction)} буцааж тооцно.`
          : reassigned
            ? `${orderNumber} — «${name}» ${x} ширхэг: бараа ${date}-нд дахин энэ нийлүүлэгчийн тооцоонд орсон (эхлэх огноо засагдсан) — өмнөх буцаалтыг нөхөж олгоно: борлуулалт ${money(sales)} − суутгал ${money(deduction)}.`
          : diff < 0
          ? `${orderNumber} — «${name}» ${x} ширхэгийг ${date}-ны тооцоог шилжүүлсний дараа буцаасан (цуцалсан эсвэл үйлчлүүлэгч аваагүй). Тэр үед олгосон ${money(sales)} борлуулалтаас суутгал ${money(deduction)}-ийг хасаад ${money(sales - deduction)} буцааж тооцно.`
          : assignedLater
            ? `${orderNumber} — «${name}» ${x} ширхэг: бараа энэ нийлүүлэгчид хожим оноогдсон (оноохоос өмнө хүргэгдсэн) — нөхөн олголт: борлуулалт ${money(sales)} − суутгал ${money(deduction)}.`
            : `${orderNumber} — «${name}» ${x} ширхэг ${date}-ны тооцоог шилжүүлсний дараа хүргэгдсэн тул нэмж олгоно: борлуулалт ${money(sales)} − суутгал ${money(deduction)}.`;
        await tx.supplierAdjustment.create({
          data: { shopId, kind: diff < 0 ? 'REFUND' : 'ADDITION', sourceDayId: day.id, sourceDate: day.date, orderNumber, productId: pid, productName: name, qty: x, sales, deduction, amount, reason },
        });
        if (item) await tx.supplierDayItem.update({ where: { id: item.id }, data: { adjustedQty: { increment: -diff } } });
        else await tx.supplierDayItem.create({ data: { dayId: day.id, source: l!.source, orderNumber, productId: pid, qty: 0, sales: 0, deduction: 0, adjustedQty: -diff } });
        await writeAudit({ id: null, name: 'СИСТЕМ' }, diff < 0 ? 'supplier.refund' : 'supplier.addition', 'SupplierShop', String(shopId), { date, orderNumber, product: name, qty: x, amount }, tx);
        created++;
      }
    }
    return created;
  }, { timeout: 30_000 });
}

// ───────────── Харах ─────────────

export async function shopOf(actor: UserActor, shopIdIn: unknown) {
  if (canEdit(actor.roles, 'supplier')) {
    const shop = await db.supplierShop.findUnique({ where: { id: shopIdOf(shopIdIn) } });
    if (!shop) throw notFound('Дэлгүүр олдсонгүй');
    return shop;
  }
  if (!canView(actor.roles, 'supplier')) throw forbidden();
  const shop = await db.supplierShop.findUnique({ where: { userId: actor.id } });
  if (!shop || !shop.isActive) throw notFound('Таны дэлгүүр бүртгэгдээгүй байна — админд хандана уу');
  return shop;
}

async function pendingAdjustments(tx: Tx | typeof db, shopId: number) {
  const list = await tx.supplierAdjustment.findMany({ where: { shopId, appliedDayId: null }, orderBy: { id: 'asc' } });
  return list.map((a) => adjView(a, new Map()));
}

/** Нэг өдрийн тооцоо. Шилжүүлсэн бол хуулбар (түгжигдсэн) */
export async function dayView(actor: UserActor, shopIdIn: unknown, dateIn: unknown): Promise<DayCalc> {
  const shop = await shopOf(actor, shopIdIn);
  const date = cleanDate(dateIn);
  await syncIfStale(shop.id);
  return computeDayTx(db, shop.id, date);
}

async function computeDayTx(tx: Tx | typeof db, shopId: number, date: string): Promise<DayCalc> {
  return (await computeDayFull(tx, shopId, date)).calc;
}
/** Аудит #151: тооцоо ба захиалга бүрийн мөрийг НЭГ уншилтаас (шилжүүлэх мөчид зөрөхгүй) */
async function computeDayFull(tx: Tx | typeof db, shopId: number, date: string, opts: { noAdjustments?: boolean } = {}): Promise<{ calc: DayCalc; items: LiveItem[] }> {
  const row = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } } });
  if (row?.status === DONE && row.snapshot) {
    const snap = row.snapshot as unknown as DayCalc;
    const applied = await tx.supplierAdjustment.findMany({ where: { appliedDayId: row.id }, orderBy: { id: 'asc' } });
    const later = await tx.supplierAdjustment.findMany({ where: { sourceDayId: row.id, kind: { not: 'CARRY' } }, orderBy: { id: 'asc' } });
    const ad = new Map(await appliedDateMap(tx, later));
    return { calc: { ...snap, status: DONE, adjustments: applied.map((a) => adjView(a, new Map())), laterChanges: later.map((a) => adjView(a, ad)), transferredAt: row.transferredAt, transferredByName: row.transferredByName, version: row.version }, items: [] };
  }
  const live = (await computeLive(tx, shopId, date, date, row ? [row] : [])).get(date) ?? { lines: [], unfinished: 0, items: [] };
  const adjustments = opts.noAdjustments ? [] : await pendingAdjustments(tx, shopId);
  const totals = totalsOf(live.lines);
  const adjTotal = adjustments.reduce((a, x) => a + x.amount, 0);
  const raw = totals.net + adjTotal;
  return { calc: { shopId, date, status: OPEN, lines: live.lines, totals, unfinished: live.unfinished, adjustments, adjTotal,
    payable: Math.max(0, raw), carry: Math.min(0, raw), transferredAt: null, transferredByName: null, version: row?.version ?? 0 }, items: live.items };
}

async function appliedDateMap(tx: Tx | typeof db, adj: { appliedDayId: number | null }[]) {
  const ids = [...new Set(adj.flatMap((a) => (a.appliedDayId ? [a.appliedDayId] : [])))];
  if (!ids.length) return [] as [number, string][];
  const ds = await tx.supplierDay.findMany({ where: { id: { in: ids } }, select: { id: true, date: true } });
  return ds.map((d) => [d.id, ymdOf(d.date)] as [number, string]);
}

export interface RangeDay { date: string; status: 'OPEN' | 'TRANSFERRED'; qty: number; sales: number; deductions: number; net: number; adjustments: number; payable: number; unfinished: number }

async function rangeDays(tx: Tx | typeof db, shopId: number, from: string, to: string): Promise<RangeDay[]> {
  const rows = await tx.supplierDay.findMany({ where: { shopId, date: { gte: dateOnly(from), lte: dateOnly(to) } } });
  const done = new Map(rows.filter((r) => r.status === DONE).map((r) => [ymdOf(r.date), r]));
  const live = await computeLive(tx, shopId, from, to, rows.filter((r) => r.status !== DONE));
  const out: RangeDay[] = [];
  for (const [date, r] of done) {
    const snap = r.snapshot as unknown as DayCalc | null;
    out.push({ date, status: DONE, qty: snap?.totals.qty ?? 0, sales: r.sales, deductions: r.deductions, net: r.net, adjustments: r.adjustments, payable: r.payable, unfinished: 0 });
  }
  for (const [date, d] of live) {
    if (done.has(date)) continue;
    const t = totalsOf(d.lines);
    if (t.qty === 0 && d.unfinished === 0 && t.cancelledQty === 0) continue;
    out.push({ date, status: OPEN, qty: t.qty, sales: t.sales, deductions: t.deductions, net: t.net, adjustments: 0, payable: Math.max(0, t.net), unfinished: d.unfinished });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

/** Нэгтгэл: огнооны хүрээгээр (хамгийн ихдээ 93 хоног) */
export async function rangeSummary(actor: UserActor, shopIdIn: unknown, fromIn: unknown, toIn: unknown) {
  const shop = await shopOf(actor, shopIdIn);
  const from = cleanDate(fromIn, 'Эхлэх огноо');
  const to = cleanDate(toIn, 'Дуусах огноо');
  if (from > to) throw badRequest('Эхлэх огноо дуусахаас хойш байна');
  if (Date.parse(to) - Date.parse(from) > MAX_RANGE * 86_400_000) throw badRequest(`Хамгийн ихдээ ${MAX_RANGE} хоног сонгоно уу`);
  const days = await rangeDays(db, shop.id, from, to);
  const sum = (k: keyof RangeDay) => days.reduce((a, d) => a + (d[k] as number), 0);
  return {
    from, to, days,
    totals: { qty: sum('qty'), sales: sum('sales'), deductions: sum('deductions'), net: sum('net'),
      transferred: days.filter((d) => d.status === DONE).reduce((a, d) => a + d.payable, 0),
      notTransferred: days.filter((d) => d.status === OPEN).reduce((a, d) => a + d.net, 0), daysWithData: days.length },
  };
}

/**
 * «Өнөөдөр / Өчигдөр / Уржигдар» захиалга (#102): захиалгын «өдөр» = баталгаажсан мөч (энгийн — үүссэн, урьдчилж төлсөн — мөнгө орсон; хуучин шиг),
 * Улаанбаатарын 00:00-аас. Тоолохгүй: «Төлбөр хүлээж буй», «Шинэ» байгаад (жолоочид гараагүй) цуцлагдсан, он сар өдөртэй.
 * shopId = null → компанийн нийт (дүн = захиалгын нийт дүн) + нийлүүлэгч тус бүр; shopId → зөвхөн тэр нийлүүлэгчийн бараатай (дүн = түүний бараа).
 */
export interface OrderDay { label: string; date: string; total: number; delivered: number; cancelled: number; onRoad: number; pending: number; amount: number; shops?: { id: number; name: string; total: number; amount: number }[] }
async function orderStats(tx: Tx | typeof db, shopId: number | null, shops: { id: number; name: string }[] = []): Promise<OrderDay[]> {
  const today = ubDay();
  const labels = ['Өнөөдөр', 'Өчигдөр', 'Уржигдар'];
  const out: OrderDay[] = [];
  for (let i = 0; i < 3; i++) {
    const d = addDays(today, -i);
    const t0 = ubDayStart(d); const t1 = ubDayStart(addDays(d, 1));
    const counted = Prisma.sql`o."confirmedAt" >= ${t0} AND o."confirmedAt" < ${t1} AND o.status <> 'PENDING_PAYMENT'
      AND NOT (o.status = 'CANCELLED' AND o."outForDeliveryAt" IS NULL) AND o."deliveryDate" <= ${dateOnly(addDays(d, 1))}::date`;
    const amountSql = shopId === null
      ? Prisma.sql`o.total`
      : Prisma.sql`(SELECT sum(l.qty * l."unitPrice") FROM "OrderLine" l JOIN "SupplierProduct" a ON a."productId" = l."productId" AND a."shopId" = ${shopId} AND a."fromDate" <= ${dateOnly(d)}::date AND (a."toDate" IS NULL OR a."toDate" > ${dateOnly(d)}::date) WHERE l."orderId" = o.id)`;
    const [r] = await tx.$queryRaw<Omit<OrderDay, 'label' | 'date'>[]>`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE x.status = 'DELIVERED')::int AS delivered,
             count(*) FILTER (WHERE x.status = 'CANCELLED')::int AS cancelled,
             count(*) FILTER (WHERE x.status IN ('ASSIGNED', 'OUT_FOR_DELIVERY'))::int AS "onRoad",
             count(*) FILTER (WHERE x.status = 'NEW')::int AS pending,
             coalesce(sum(x.amount), 0)::bigint AS amount
      FROM (SELECT o.status, ${amountSql} AS amount FROM "Order" o WHERE ${counted}) x
      ${shopId === null ? Prisma.empty : Prisma.sql`WHERE x.amount IS NOT NULL`}`;
    const day: OrderDay = { label: labels[i]!, date: d, ...r!, amount: Number(r!.amount) };
    if (shopId === null && shops.length) {
      const per = await tx.$queryRaw<{ shopId: number; total: number; amount: number }[]>`
        SELECT a."shopId", count(DISTINCT o.id)::int AS total, coalesce(sum(l.qty * l."unitPrice"), 0)::bigint AS amount
        FROM "Order" o JOIN "OrderLine" l ON l."orderId" = o.id
        JOIN "SupplierProduct" a ON a."productId" = l."productId" AND a."fromDate" <= ${dateOnly(d)}::date AND (a."toDate" IS NULL OR a."toDate" > ${dateOnly(d)}::date)
        WHERE ${counted} AND a."shopId" = ANY(${shops.map((x) => x.id)}::int[])
        GROUP BY 1`;
      const m = new Map(per.map((x) => [x.shopId, x]));
      day.shops = shops.map((x) => ({ id: x.id, name: x.name, total: m.get(x.id)?.total ?? 0, amount: Number(m.get(x.id)?.amount ?? 0) }));
    }
    out.push(day);
  }
  return out;
}

/** Нийлүүлэгчийн «төлөх үлдэгдэл»: сүүлийн 90 хоногийн шилжүүлээгүй өдрүүд + хасагдаагүй буцаалт/нэмэгдэл */
/** #175 C: сүүлийн N өдрийн борлуулалт/цэвэр (өдөр бүрээр, хоосон өдөр 0) — жижиг график */
function sparkOf(days: RangeDay[], n: number, key: 'sales' | 'net') {
  const m = new Map(days.map((d) => [d.date, d[key]]));
  const today = ubDay();
  return Array.from({ length: n }, (_, i) => { const date = addDays(today, i - n + 1); return { date, v: m.get(date) ?? 0 }; });
}
/** #175 C: сүүлд шилжүүлсэн (нэг удаагийн шилжүүлэг = ижил цагт тэмдэглэсэн өдрүүд) */
async function lastTransfers(tx: Tx | typeof db, shopIds: number[], take = 1) {
  const out = new Map<number, { at: Date; byName: string | null; from: string; to: string; days: number; amount: number }[]>();
  if (!shopIds.length) return out;
  const rows = await tx.$queryRaw<{ shopId: number; at: Date; byName: string | null; from: Date; to: Date; days: number; amount: number }[]>`
    SELECT * FROM (
      SELECT "shopId", date_trunc('minute', "transferredAt") AS at, max("transferredByName") AS "byName", min(date) AS "from", max(date) AS "to",
        count(*)::int AS days, COALESCE(sum(payable), 0)::int AS amount,
        row_number() OVER (PARTITION BY "shopId" ORDER BY date_trunc('minute', "transferredAt") DESC) AS rn
      FROM "SupplierDay" WHERE status = ${DONE} AND "transferredAt" IS NOT NULL AND "shopId" = ANY(${shopIds}::int[])
      GROUP BY "shopId", date_trunc('minute', "transferredAt")) t
    WHERE rn <= ${take} ORDER BY "shopId", at DESC`;
  for (const r of rows) {
    const a = out.get(r.shopId) ?? [];
    a.push({ at: r.at, byName: r.byName, from: ymdOf(r.from), to: ymdOf(r.to), days: r.days, amount: r.amount });
    out.set(r.shopId, a);
  }
  return out;
}

async function balanceOf(tx: Tx | typeof db, shopId: number) {
  const today = ubDay();
  const days = await rangeDays(tx, shopId, addDays(today, -SYNC_DAYS), today);
  const open = days.filter((d) => d.status === OPEN);
  const adj = await tx.supplierAdjustment.aggregate({ where: { shopId, appliedDayId: null }, _sum: { amount: true }, _count: true });
  const openNet = open.reduce((a, d) => a + d.net, 0);
  return { openDays: open.length, openNet, pendingAdj: adj._sum.amount ?? 0, pendingAdjCount: adj._count, balance: openNet + (adj._sum.amount ?? 0), days };
}

/** Удирдлагын самбар + дэлгүүрийн жагсаалт */
const ovCache: { at: number; v: Awaited<ReturnType<typeof overviewRaw>> | null } = { at: 0, v: null };
export async function overview(actor: UserActor) {
  assertAdmin(actor);
  // Аудит #151: бүх дэлгүүрийн 90 хоногийг хүсэлт бүрт дахин тооцоолохгүй — 60 сек санах ой, хүнд ажлын хязгаар
  if (!ovCache.v || Date.now() - ovCache.at > CACHE_MS || !CACHE_MS) {
    ovCache.v = await withHeavy(() => overviewRaw(), { name: 'supplier-overview', max: 1 });
    ovCache.at = Date.now();
  }
  return { ...ovCache.v, isSuperAdmin: isSA(actor) };
}
export function bustSupplierOverview() { ovCache.v = null; }
async function overviewRaw() {
  const shops = await db.supplierShop.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
  const counts = await db.supplierProduct.groupBy({ by: ['shopId'], where: { toDate: null }, _count: true });
  const cnt = new Map(counts.map((c) => [c.shopId, c._count]));
  const today = ubDay();
  const monthStart = `${today.slice(0, 7)}-01`;
  let monthSales = 0, monthNet = 0, todaySales = 0, todayNet = 0, balance = 0;
  const rows = [];
  const lt = await lastTransfers(db, shops.map((s) => s.id));
  for (const s of shops) {
    if (s.isActive) await syncIfStale(s.id);
    const b = s.isActive ? await balanceOf(db, s.id) : null;
    const month = b ? b.days.filter((d) => d.date >= monthStart) : [];
    const td = month.find((d) => d.date === today);
    if (s.isActive) {
      monthSales += month.reduce((a, d) => a + d.sales, 0); monthNet += month.reduce((a, d) => a + d.net, 0);
      todaySales += td?.sales ?? 0; todayNet += td?.net ?? 0; balance += b!.balance;
    }
    rows.push({ id: s.id, name: s.name, contactName: s.contactName, contactPhone: s.contactPhone, isActive: s.isActive, hasLogin: !!s.userId,
      productCount: cnt.get(s.id) ?? 0, openDays: b?.openDays ?? 0, balance: b?.balance ?? 0, pendingAdj: b?.pendingAdj ?? 0, monthSales: month.reduce((a, d) => a + d.sales, 0),
      spark: b ? sparkOf(b.days, 14, 'sales') : [], lastTransfer: lt.get(s.id)?.[0] ?? null });
  }
  return {
    stats: { activeShops: shops.filter((s) => s.isActive).length, monthSales, monthNet, todaySales, todayNet, balance },
    orderDays: await orderStats(db, null, shops.filter((s) => s.isActive).map((s) => ({ id: s.id, name: s.name }))),
    shops: rows, isSuperAdmin: false, today, defaults: await getDefaults(db),
  };
}

/** Дэлгүүрийн дэлгэрэнгүй (удирдлага) эсвэл нийлүүлэгчийн өөрийн самбар */
export async function shopDetail(actor: UserActor, shopIdIn?: unknown) {
  const shop = await shopOf(actor, shopIdIn);
  await syncIfStale(shop.id);
  const admin = canEdit(actor.roles, 'supplier');
  const [assignments, deds, b, adjAll, login] = await Promise.all([
    db.supplierProduct.findMany({ where: { shopId: shop.id }, orderBy: [{ toDate: { sort: 'asc', nulls: 'first' } }, { id: 'desc' }] }),
    db.supplierDeduction.findMany({ where: { shopId: shop.id } }),
    balanceOf(db, shop.id),
    db.supplierAdjustment.findMany({ where: { shopId: shop.id, kind: { not: 'CARRY' } }, orderBy: { id: 'desc' }, take: 200 }),
    admin && shop.userId ? db.user.findUnique({ where: { id: shop.userId }, select: { id: true, name: true, phone: true, isActive: true, lastLoginAt: true } }) : null,
  ]);
  const info = await productInfo(db, [...new Set(assignments.map((a) => a.productId))]);
  const ded = new Map(deds.map((d) => [d.productId, d]));
  const ad = new Map(await appliedDateMap(db, adjAll));
  return {
    shop: { id: shop.id, name: shop.name, contactName: shop.contactName, contactPhone: shop.contactPhone, isActive: shop.isActive, version: shop.version, codePrefix: shop.codePrefix },
    prefixCandidates: admin && shop.codePrefix ? await prefixCandidates(db, shop.codePrefix) : [],
    admin, isSuperAdmin: isSA(actor), today: ubDay(), defaults: admin ? await getDefaults(db) : null,
    products: assignments.map((a) => {
      const d = ded.get(a.productId);
      return { id: a.id, productId: a.productId, code: info.get(a.productId)?.code ?? '', name: info.get(a.productId)?.name ?? '', fromDate: ymdOf(a.fromDate), toDate: a.toDate ? ymdOf(a.toDate) : null,
        active: !a.toDate || ymdOf(a.toDate) > ubDay(), createdByName: a.createdByName, endedByName: a.endedByName,
        codeMismatch: !!shop.codePrefix && !a.toDate && codePrefixOf(info.get(a.productId)?.code ?? '') !== shop.codePrefix,
        deduction: { operatorCost: d?.operatorCost ?? 0, deliveryCost: d?.deliveryCost ?? 0, marketingCost: d?.marketingCost ?? 0, otherCost: d?.otherCost ?? 0, otherNote: d?.otherNote ?? '' } };
    }),
    balance: { openDays: b.openDays, openNet: b.openNet, pendingAdj: b.pendingAdj, pendingAdjCount: b.pendingAdjCount, balance: b.balance },
    openDays: b.days.filter((d) => d.status === OPEN),
    transferredDays: b.days.filter((d) => d.status === DONE),
    adjustments: adjAll.map((a) => adjView(a, ad)),
    orderDays: await orderStats(db, shop.id),
    // #175 C: 7 хоногийн цэвэр (график), сүүлийн шилжүүлгүүд
    spark: sparkOf(b.days, 7, 'net'), transfers: (await lastTransfers(db, [shop.id], 10)).get(shop.id) ?? [],
    login,
  };
}

// ───────────── Удирдлага: дэлгүүр, бараа, суутгал ─────────────

export async function saveShop(actor: UserActor, b: { id?: unknown; name?: unknown; contactName?: unknown; contactPhone?: unknown; codePrefix?: unknown; version?: unknown }) {
  assertAdmin(actor);
  const name = cleanText(b.name, 120);
  if (name.length < 2) throw badRequest('Дэлгүүрийн нэр бичнэ үү');
  // #253: кодын эхлэл — латин үсэг 2–10, том үсгээр; хоосон бол автомат оноолтгүй
  const pre = String(b.codePrefix ?? '').trim().toUpperCase();
  if (pre && !/^[A-Z]{2,10}$/.test(pre)) throw badRequest('Кодын эхлэл зөвхөн латин үсэг, 2–10 тэмдэгт (жишээ: TUS)', 'bad_prefix');
  const data = { name, contactName: cleanText(b.contactName, 120), contactPhone: cleanText(b.contactPhone, 40), ...(b.codePrefix !== undefined ? { codePrefix: pre || null } : {}) };
  try {
    if (b.id) {
      const id = shopIdOf(b.id);
      const r = await db.$transaction(async (tx) => {
        const n = await tx.supplierShop.updateMany({ where: { id, version: Number(b.version) }, data: { ...data, version: { increment: 1 } } });
        if (!n.count) throw conflict('Өөр хүн өөрчилсөн байна — дахин нээнэ үү', 'stale');
        await writeAudit(actor, 'supplier.shop_updated', 'SupplierShop', String(id), data, tx);
        return { id };
      });
      return r;
    }
    return await db.$transaction(async (tx) => {
      const s = await tx.supplierShop.create({ data });
      await writeAudit(actor, 'supplier.shop_created', 'SupplierShop', String(s.id), data, tx);
      return { id: s.id };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw conflict(String(e.meta?.target ?? '').includes('codePrefix') ? `«${pre}» кодын эхлэл өөр нийлүүлэгчид тохируулагдсан байна` : 'Ийм нэртэй дэлгүүр бүртгэлтэй байна', 'taken');
    }
    throw e;
  }
}

export async function setShopActive(actor: UserActor, idIn: unknown, active: unknown) {
  assertAdmin(actor);
  const id = shopIdOf(idIn);
  const isActive = active !== false;
  await db.$transaction(async (tx) => {
    const s = await tx.supplierShop.update({ where: { id }, data: { isActive, version: { increment: 1 } } }).catch(() => { throw notFound('Дэлгүүр олдсонгүй'); });
    if (s.userId) await tx.user.update({ where: { id: s.userId }, data: { isActive } });
    if (!isActive && s.userId) await tx.session.deleteMany({ where: { userId: s.userId } });
    await writeAudit(actor, isActive ? 'supplier.shop_activated' : 'supplier.shop_deactivated', 'SupplierShop', String(id), {}, tx);
  });
  return { ok: true };
}

/** Бараа хайх (хувиарлах) — аль дэлгүүрт оноогдсоныг харуулна */
export async function searchProducts(actor: UserActor, qIn: unknown) {
  assertAdmin(actor);
  const q = cleanText(qIn, 60);
  const ps = await db.product.findMany({
    where: { status: { not: 'ARCHIVED' }, ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { code: { contains: q, mode: 'insensitive' } }] } : {}) },
    select: { id: true, code: true, name: true, price: true }, orderBy: { name: 'asc' }, take: 30,
  });
  const open = await db.supplierProduct.findMany({ where: { productId: { in: ps.map((p) => p.id) }, toDate: null }, include: { shop: { select: { id: true, name: true } } } });
  const om = new Map(open.map((o) => [o.productId, o.shop]));
  return ps.map((p) => ({ ...p, shop: om.get(p.id) ?? null }));
}

export async function assignProduct(actor: UserActor, b: { shopId?: unknown; productId?: unknown; fromDate?: unknown; reason?: unknown }) {
  assertAdmin(actor);
  const shopId = shopIdOf(b.shopId);
  const productId = Number(b.productId);
  if (!Number.isInteger(productId) || productId <= 0) throw badRequest('Бараа сонгоно уу');
  const fromDate = b.fromDate ? cleanDate(b.fromDate, 'Эхлэх огноо') : ubDay();
  // Аудит #151 (эзний шийдвэр): хуучин огноогоор оноох (тэр өдрөөс хойшхи борлуулалтыг нөхөж олгоно) — хамгийн ихдээ 90 хоног, шалтгаантай
  const reason = cleanText(b.reason, 300);
  if (fromDate < ubDay()) {
    if (fromDate < addDays(ubDay(), -SYNC_DAYS)) throw badRequest(`Хуучин огноогоор хамгийн ихдээ ${SYNC_DAYS} хоногийн өмнөөс ононо`, 'too_old');
    if (reason.length < 5) throw badRequest('Хуучин огноогоор оноох шалтгаанаа бичнэ үү (тэр өдрөөс хойшхи борлуулалтыг нийлүүлэгчид нөхөж олгоно)', 'reason_required');
  }
  try {
    const res = await db.$transaction(async (tx): Promise<{ id: number; reopened?: boolean; fromDate?: string }> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7301, ${productId}::int)`;
      const [shop, product] = await Promise.all([tx.supplierShop.findUnique({ where: { id: shopId } }), tx.product.findUnique({ where: { id: productId }, select: { id: true, code: true, name: true, status: true } })]);
      if (!shop) throw notFound('Дэлгүүр олдсонгүй');
      if (!product) throw notFound('Бараа олдсонгүй');
      if (!shop.isActive) throw badRequest('Идэвхгүй дэлгүүрт бараа оноохгүй', 'inactive_shop');
      if (product.status === 'ARCHIVED') throw badRequest('Архивласан барааг оноохгүй', 'archived');
      const open = await tx.supplierProduct.findFirst({ where: { productId, toDate: null }, include: { shop: { select: { name: true } } } });
      if (open) {
        throw conflict(open.shopId === shopId
          ? 'Энэ бараа энэ дэлгүүрт аль хэдийн оноогдсон байна'
          : `Энэ бараа «${open.shop.name}» дэлгүүрт оноогдсон байна. Нэг барааг 2 нийлүүлэгчид давхар төлөхгүйн тулд эхлээд тэндээс хасна уу.`, 'already_assigned');
      }
      const last = await tx.supplierProduct.findFirst({ where: { productId }, orderBy: { toDate: 'desc' } });
      // #250: энэ дэлгүүрээс хассан барааг (хасалт хүчинтэй болоогүй эсвэл яг залгаа огноогоор) дахин нэмбэл хуучин хувиарлалтыг сэргээнэ
      if (last?.toDate && last.shopId === shopId && fromDate <= ymdOf(last.toDate)) {
        const oldFrom = ymdOf(last.fromDate);
        const newFrom = fromDate < oldFrom ? fromDate : oldFrom;
        if (newFrom < oldFrom) {
          const other = await tx.supplierProduct.findFirst({ where: { productId, id: { not: last.id }, toDate: { gt: dateOnly(newFrom) } }, include: { shop: { select: { name: true } } } });
          if (other) throw badRequest(`Энэ бараа ${ymdOf(other.toDate!)} хүртэл «${other.shop.name}»-д хамаарч байсан тул эхлэх огноо ${ymdOf(other.toDate!)}-аас хойш байна`);
        }
        await tx.supplierProduct.update({ where: { id: last.id }, data: { toDate: null, endedByName: null, fromDate: dateOnly(newFrom) } });
        await writeAudit(actor, 'supplier.product_assigned', 'SupplierShop', String(shopId), { product: `${product.code} ${product.name}`, fromDate: newFrom, reopened: true, removedUntil: ymdOf(last.toDate), ...(newFrom < ubDay() && newFrom < oldFrom ? { backdated: true, reason } : {}) }, tx, ['money']);
        return { id: last.id, reopened: true, fromDate: newFrom };
      }
      if (last?.toDate && fromDate < ymdOf(last.toDate)) {
        throw badRequest(`Энэ бараа ${ymdOf(last.toDate)}-ны өмнө өөр дэлгүүрт хамаарч байсан тул эхлэх огноо ${ymdOf(last.toDate)}-аас хойш байна`);
      }
      const a = await tx.supplierProduct.create({ data: { shopId, productId, fromDate: dateOnly(fromDate), createdByName: actor.name } });
      // Анхдагч суутгал автоматаар (#100) — өмнө тохируулсан бол хэвээр.
      // Аудит #151 (эзний шийдвэр): өөр дэлгүүрээс шилжиж ирвэл Супер админы тавьсан хуучин суутгал нь дагана
      const carried = await ensureDeduction(tx, shopId, productId, actor.name);
      await writeAudit(actor, 'supplier.product_assigned', 'SupplierShop', String(shopId), { product: `${product.code} ${product.name}`, fromDate, ...(fromDate < ubDay() ? { backdated: true, reason } : {}), ...(carried ? { deduction: carried } : {}) }, tx, ['money']);
      return { id: a.id };
    });
    // Хуучин огноогоор бол шилжүүлсэн өдрүүдэд нөхөн олголт (нэмэгдэл) шууд үүснэ
    if (fromDate < ubDay()) await syncAdjustments(shopId);
    return res;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw conflict('Энэ бараа өөр дэлгүүрт оноогдсон байна', 'already_assigned');
    throw e;
  }
}

/** Анхдагч суутгал (#100); өөр дэлгүүрээс шилжиж ирвэл Супер админы тавьсан хуучин суутгал дагана (#151). Буцаах: дагасан бол тайлбар */
async function ensureDeduction(tx: Tx, shopId: number, productId: number, byName: string): Promise<string | null> {
  if (await tx.supplierDeduction.findUnique({ where: { shopId_productId: { shopId, productId } } })) return null;
  const prev = await tx.supplierDeduction.findFirst({ where: { productId, shopId: { not: shopId } }, orderBy: { updatedAt: 'desc' } });
  const v = prev ? { operatorCost: prev.operatorCost, deliveryCost: prev.deliveryCost, marketingCost: prev.marketingCost, otherCost: prev.otherCost, otherNote: prev.otherNote } : await getDefaults(tx);
  await tx.supplierDeduction.create({ data: { shopId, productId, ...v, updatedByName: prev ? `${byName} (өмнөх дэлгүүрээс)` : `${byName} (анхдагч)` } });
  return prev ? `дэлгүүр #${prev.shopId}-ийн суутгал дагав` : null;
}

// ───────────── #253: кодын эхлэлээр автоматаар оноох ─────────────

/** Кодын эхний латин үсгүүд (TUS0240 → TUS) */
export const codePrefixOf = (code: string) => (code.match(/^[A-Za-z]+/)?.[0] ?? '').toUpperCase();

/**
 * Бараа үүсгэх (oldCode = null) / код солиход дуудна (барааны гүйлгээ дотор).
 * Шинэ бараа: эхлэл нь нийлүүлэгчийнх бол ӨНӨӨДРӨӨС оноогдоно.
 * Код солиход (эхлэл өөрчлөгдвөл): өнөөдрийн падаан хуучин нийлүүлэгчид, МАРГААШААС шинэд (эсвэл хасагдана) — «Хасах»-тай адил.
 * Гараар (эхлэлгүй) оноосон барааг өөр нийлүүлэгчийн эхлэл рүү солихоос бусад үед хөндөхгүй.
 */
export async function applyCodePrefix(tx: Tx, actor: { id: string | null; name: string }, productId: number, oldCode: string | null, newCode: string): Promise<string | null> {
  const newP = codePrefixOf(newCode); const oldP = oldCode === null ? null : codePrefixOf(oldCode);
  if (oldP !== null && oldP === newP) return null;
  const shop = newP ? await tx.supplierShop.findFirst({ where: { codePrefix: newP, isActive: true } }) : null;
  if (oldP === null && !shop) return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(7301, ${productId}::int)`;
  const today = ubDay(); const tomorrow = addDays(today, 1);
  const open = await tx.supplierProduct.findFirst({ where: { productId, toDate: null }, include: { shop: { select: { name: true, codePrefix: true } } } });
  if (open && open.shopId === shop?.id) return null;
  const p = await tx.product.findUnique({ where: { id: productId }, select: { code: true, name: true, status: true } });
  if (!p || p.status === 'ARCHIVED') return null;
  const label = `${p.code} ${p.name}`;
  const notes: string[] = [];
  let from = today;
  if (open) {
    // Гараар оноосныг зөвхөн өөр нийлүүлэгчийн эхлэл рүү шилжихэд л хасна
    if (!shop && open.shop.codePrefix !== oldP) return null;
    const of = ymdOf(open.fromDate);
    const until = of > tomorrow ? of : tomorrow;
    await tx.supplierProduct.update({ where: { id: open.id }, data: { toDate: dateOnly(until), endedByName: `${actor.name} (код ${oldP || '—'} → ${newP || '—'})` } });
    await writeAudit(actor, 'supplier.product_unassigned', 'SupplierShop', String(open.shopId), { product: label, until, auto: `код ${oldCode} → ${newCode}` }, tx, ['money']);
    notes.push(`«${open.shop.name}»-ээс ${until}-аас хасагдав`);
    from = until;
  }
  if (shop) {
    const last = await tx.supplierProduct.findFirst({ where: { productId, toDate: { not: null } }, orderBy: [{ toDate: 'desc' }, { id: 'desc' }] });
    if (last?.toDate && ymdOf(last.toDate) > from) from = ymdOf(last.toDate);
    // Энэ дэлгүүрийн хувиарлалт яг залгаа (хасалт хүчинтэй болоогүй) бол шинэ мөр биш — сэргээнэ
    const same = await tx.supplierProduct.findFirst({ where: { productId, shopId: shop.id, toDate: { gte: dateOnly(from) } }, orderBy: [{ toDate: 'desc' }, { id: 'desc' }] });
    if (same) {
      await tx.supplierProduct.update({ where: { id: same.id }, data: { toDate: null, endedByName: null } });
      // түүний дараа үүссэн (одоохондоо эхлээгүй) өөр дэлгүүрийн мөрийг хаана — давхцахгүй
      await tx.supplierProduct.updateMany({ where: { productId, id: { not: same.id }, fromDate: { gte: same.fromDate }, toDate: { gt: dateOnly(today) } }, data: { toDate: dateOnly(tomorrow) } });
    } else {
      await tx.supplierProduct.create({ data: { shopId: shop.id, productId, fromDate: dateOnly(from), createdByName: `${actor.name} (код ${newP})` } });
    }
    const carried = await ensureDeduction(tx, shop.id, productId, actor.name);
    await writeAudit(actor, 'supplier.product_assigned', 'SupplierShop', String(shop.id), { product: label, fromDate: from, auto: `код ${newP}`, ...(carried ? { deduction: carried } : {}) }, tx, ['money']);
    notes.push(`«${shop.name}»-д ${from}-аас оноогдов`);
  }
  bustSupplierOverview();
  return notes.length ? `Нийлүүлэгч (код ${newP || '—'}): ${notes.join('; ')}` : null;
}

/** Эхлэлтэй таарах, ямар ч нийлүүлэгчид (өнөөдөр, цаашид) оноогдоогүй бараа */
async function prefixCandidates(tx: Tx | typeof db, prefix: string) {
  const today = dateOnly(ubDay());
  return tx.$queryRaw<{ id: number; code: string; name: string }[]>`
    SELECT p.id, p.code, p.name FROM "Product" p
    WHERE p.status <> 'ARCHIVED' AND upper(substring(p.code from '^[A-Za-z]+')) = ${prefix}
      AND NOT EXISTS (SELECT 1 FROM "SupplierProduct" a WHERE a."productId" = p.id AND (a."toDate" IS NULL OR a."toDate" > ${today}::date))
    ORDER BY p.code LIMIT 500`;
}

/** Хуучин бараа: жагсаалтаас нэг товчоор ӨНӨӨДРӨӨС оноох (өмнөх өдрүүдийн тооцоо өөрчлөгдөхгүй) */
export async function assignByPrefix(actor: UserActor, shopIdIn: unknown) {
  assertAdmin(actor);
  const shopId = shopIdOf(shopIdIn);
  const res = await db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const shop = await tx.supplierShop.findUnique({ where: { id: shopId } });
    if (!shop) throw notFound('Дэлгүүр олдсонгүй');
    if (!shop.isActive) throw badRequest('Идэвхгүй дэлгүүрт бараа оноохгүй', 'inactive_shop');
    if (!shop.codePrefix) throw badRequest('Энэ дэлгүүрт кодын эхлэл тохируулаагүй байна');
    const list = await prefixCandidates(tx, shop.codePrefix);
    const today = ubDay();
    let n = 0;
    for (const p of list) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7301, ${p.id}::int)`;
      if (await tx.supplierProduct.findFirst({ where: { productId: p.id, OR: [{ toDate: null }, { toDate: { gt: dateOnly(today) } }] } })) continue;
      await tx.supplierProduct.create({ data: { shopId, productId: p.id, fromDate: dateOnly(today), createdByName: `${actor.name} (код ${shop.codePrefix})` } });
      const carried = await ensureDeduction(tx, shopId, p.id, actor.name);
      await writeAudit(actor, 'supplier.product_assigned', 'SupplierShop', String(shopId), { product: `${p.code} ${p.name}`, fromDate: today, auto: `код ${shop.codePrefix} (хуучин бараа)`, ...(carried ? { deduction: carried } : {}) }, tx, ['money']);
      n++;
    }
    return { assigned: n };
  }, { timeout: 30_000 });
  bustSupplierOverview();
  return res;
}

/**
 * #204 (эзний шийдвэр): аль хэдийн оноосон барааны «Эхлэх огноо»-г өөрчлөх — бараа бүрээр (ids) эсвэл дэлгүүрийн бүх идэвхтэй бараа (all).
 * Зөвхөн Супер админ, шалтгаан заавал, хамгийн ихдээ 90 хоногийн өмнө, өнөөдрөөс хойш биш; өмнө нь өөр дэлгүүрт хамаарч байсан хугацаатай давхцахгүй.
 * Эрт болговол тэр өдрүүдийн борлуулалт нийлүүлэгчид нэмэгдэнэ (шилжүүлсэн өдөр бол буцаалт/нэмэгдлээр дараагийн шилжүүлэгт).
 */
export async function changeFromDate(actor: UserActor, b: { shopId?: unknown; ids?: unknown; all?: unknown; fromDate?: unknown; reason?: unknown }) {
  if (!actor.roles.includes('SUPER_ADMIN')) throw forbidden('Эхлэх огноог зөвхөн Супер админ өөрчилнө');
  const shopId = shopIdOf(b.shopId);
  const fromDate = cleanDate(b.fromDate, 'Эхлэх огноо');
  const today = ubDay();
  if (fromDate > today) throw badRequest('Эхлэх огноо өнөөдрөөс хойш байж болохгүй');
  if (fromDate < addDays(today, -SYNC_DAYS)) throw badRequest(`Хамгийн ихдээ ${SYNC_DAYS} хоногийн өмнөөс`, 'too_old');
  const reason = cleanText(b.reason, 300);
  if (reason.length < 5) throw badRequest('Эхлэх огноог өөрчлөх шалтгаанаа бичнэ үү', 'reason_required');
  const ids = b.all === true ? null : Array.isArray(b.ids) ? [...new Set(b.ids.map(Number))].filter((n) => Number.isInteger(n) && n > 0) : [];
  if (ids && !ids.length) throw badRequest('Бараа сонгоно уу');
  const res = await db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const rows = await tx.supplierProduct.findMany({ where: { shopId, toDate: null, ...(ids ? { id: { in: ids } } : {}) } });
    if (!rows.length) throw notFound('Идэвхтэй бараа олдсонгүй');
    const info = await productInfo(tx, rows.map((r) => r.productId));
    let changed = 0; let kept = 0; const skipped: string[] = [];
    for (const r of rows) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7301, ${r.productId}::int)`;
      const old = ymdOf(r.fromDate);
      if (old === fromDate) continue;
      // #250: «Бүх бараа» нь зөвхөн хожуу эхэлсэн барааг ЭРТ болгоно — аль хэдийн эрт эхэлсэн барааг хойшлуулахгүй
      if (old < fromDate && !ids) { kept++; continue; }
      // Өмнө нь өөр (эсвэл энэ) дэлгүүрт хамаарч байсан хугацаатай давхцахгүй
      const prev = await tx.supplierProduct.findFirst({ where: { productId: r.productId, id: { not: r.id }, toDate: { gt: dateOnly(fromDate) } }, include: { shop: { select: { name: true } } } });
      const name = `${info.get(r.productId)?.code ?? ''} ${info.get(r.productId)?.name ?? ''}`.trim();
      if (prev) { skipped.push(`${name} — ${ymdOf(prev.toDate!)} хүртэл «${prev.shop.name}»-д хамаарч байсан`); continue; }
      // #250: хойшлуулбал шилжүүлсэн өдрийн борлуулалт буцаалт болно — тийм өдөр байвал хориглоно (бараа авахгүй бол «Хасах»)
      if (old < fromDate) {
        const paid = await tx.supplierDayItem.findFirst({ where: { productId: r.productId, qty: { gt: 0 }, day: { shopId, status: DONE, date: { gte: r.fromDate, lt: dateOnly(fromDate) } } }, include: { day: { select: { date: true } } } });
        if (paid) { skipped.push(`${name} — ${ymdOf(paid.day.date)}-ны борлуулалтыг аль хэдийн шилжүүлсэн тул эхлэх огноог хойшлуулахгүй (буцаалт болно). Цаашид энэ нийлүүлэгчийнх биш бол «Хасах» товчийг ашиглана уу`); continue; }
      }
      await tx.supplierProduct.update({ where: { id: r.id }, data: { fromDate: dateOnly(fromDate) } });
      await writeAudit(actor, 'supplier.product_from_changed', 'SupplierShop', String(shopId), { product: name, from: old, to: fromDate, reason }, tx, ['money']);
      changed++;
    }
    return { changed, kept, skipped };
  });
  // Шилжүүлсэн өдрүүдэд нөлөөлбөл буцаалт / нэмэгдэл үүснэ
  await syncAdjustments(shopId);
  return res;
}

/** Хасах — өнөөдрийн падаан хуучин дэлгүүрт тооцогдоно, маргаашаас хамаарахгүй */
export async function unassignProduct(actor: UserActor, idIn: unknown) {
  assertAdmin(actor);
  const id = Number(idIn);
  return db.$transaction(async (tx) => {
    const a = await tx.supplierProduct.findUnique({ where: { id } });
    if (!a || a.toDate) throw notFound('Хувиарлалт олдсонгүй');
    const tomorrow = addDays(ubDay(), 1);
    const from = ymdOf(a.fromDate);
    const to = from > tomorrow ? from : tomorrow;
    await tx.supplierProduct.update({ where: { id }, data: { toDate: dateOnly(to), endedByName: actor.name } });
    const p = await tx.product.findUnique({ where: { id: a.productId }, select: { code: true, name: true } });
    await writeAudit(actor, 'supplier.product_unassigned', 'SupplierShop', String(a.shopId), { product: `${p?.code} ${p?.name}`, until: to }, tx);
    return { ok: true, until: to };
  });
}

/**
 * Аудит #151 (эзний шийдвэр «өнөөдрөөс»): суутгал өөрчлөгдөхөд өмнөх (шилжүүлээгүй) өдрүүдийн дүн өөрчлөгдөхгүй —
 * тэр өдрүүдэд хуучин 1 ширхэгийн суутгалыг өдрийн тэмдэглэл болгон хадгална (Супер админы гараар засвар байвал хэвээр).
 */
type DedVals = { operatorCost: number; deliveryCost: number; marketingCost: number; otherCost: number };
async function freezePastDeductions(tx: Tx, shopId: number, olds: Map<number, DedVals>) {
  if (!olds.size) return 0;
  const today = ubDay();
  const from = addDays(today, -SYNC_DAYS); const to = addDays(today, -1);
  const items = (await liveItems(tx, shopId, from, to)).filter((i) => olds.has(i.productId));
  const byDate = new Map<string, Set<number>>();
  for (const i of items) { const set = byDate.get(i.date) ?? new Set<number>(); set.add(i.productId); byDate.set(i.date, set); }
  let n = 0;
  for (const [date, pids] of byDate) {
    const row = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } } });
    if (row?.status === DONE) continue;
    const ov = { ...((row?.overrides ?? {}) as Record<string, Override>) };
    let changed = false;
    for (const pid of pids) {
      if (ov[String(pid)]) continue;
      const o = olds.get(pid)!;
      ov[String(pid)] = { ...o, note: 'Суутгал өөрчлөгдөхөөс өмнөх (автомат)', perUnit: true };
      changed = true; n++;
    }
    if (!changed) continue;
    const json = ov as unknown as Prisma.InputJsonValue;
    if (row) await tx.supplierDay.update({ where: { id: row.id }, data: { overrides: json, version: { increment: 1 } } });
    else await tx.supplierDay.create({ data: { shopId, date: dateOnly(date), overrides: json } });
  }
  return n;
}

export async function saveDeduction(actor: UserActor, b: Record<string, unknown>) {
  assertSA(actor);
  const shopId = shopIdOf(b.shopId);
  const productId = Number(b.productId);
  const has = await db.supplierProduct.findFirst({ where: { shopId, productId } });
  if (!has) throw badRequest('Энэ бараа энэ дэлгүүрт хувиарлагдаагүй');
  const data = {
    operatorCost: cleanInt(b.operatorCost, 'Опп зардал', 10_000_000), deliveryCost: cleanInt(b.deliveryCost, 'Хүргэлт', 10_000_000),
    marketingCost: cleanInt(b.marketingCost, 'Маркетинг', 10_000_000), otherCost: cleanInt(b.otherCost, 'Бусад', 10_000_000), otherNote: cleanText(b.otherNote, 200),
  };
  await db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const old = await tx.supplierDeduction.findUnique({ where: { shopId_productId: { shopId, productId } } });
    if (old) await freezePastDeductions(tx, shopId, new Map([[productId, { operatorCost: old.operatorCost, deliveryCost: old.deliveryCost, marketingCost: old.marketingCost, otherCost: old.otherCost }]]));
    await tx.supplierDeduction.upsert({ where: { shopId_productId: { shopId, productId } }, create: { shopId, productId, ...data, updatedByName: actor.name }, update: { ...data, updatedByName: actor.name } });
    await writeAudit(actor, 'supplier.deduction_saved', 'SupplierShop', String(shopId), { productId, before: old ? { operatorCost: old.operatorCost, deliveryCost: old.deliveryCost, marketingCost: old.marketingCost, otherCost: old.otherCost } : null, after: data }, tx);
  });
  return { ok: true };
}

// ───────────── Анхдагч суутгал (#100): бүх дэлгүүрт нэг, бараа нэмэхэд автоматаар ─────────────
const KEY_DEFAULT = 'supplier.defaultDeduction';
export type DefaultDeduction = { operatorCost: number; deliveryCost: number; marketingCost: number; otherCost: number; otherNote: string };
export async function getDefaults(tx: Tx | typeof db): Promise<DefaultDeduction> {
  const r = await tx.appSetting.findUnique({ where: { key: KEY_DEFAULT } });
  const v = (r?.value ?? {}) as Partial<DefaultDeduction>;
  return { operatorCost: v.operatorCost ?? 0, deliveryCost: v.deliveryCost ?? 0, marketingCost: v.marketingCost ?? 0, otherCost: v.otherCost ?? 0, otherNote: v.otherNote ?? '' };
}

/** Анхдагч суутгал — зөвхөн Супер админ. applyAll: одоо оноогдсон бүх барааны суутгалыг ч шинэчилнэ (шилжүүлсэн өдөр өөрчлөгдөхгүй) */
export async function setDefaults(actor: UserActor, b: Record<string, unknown>) {
  assertSA(actor);
  const v: DefaultDeduction = {
    operatorCost: cleanInt(b.operatorCost, 'Опп зардал', 10_000_000), deliveryCost: cleanInt(b.deliveryCost, 'Хүргэлт', 10_000_000),
    marketingCost: cleanInt(b.marketingCost, 'Маркетинг', 10_000_000), otherCost: cleanInt(b.otherCost, 'Бусад', 10_000_000), otherNote: cleanText(b.otherNote, 200),
  };
  const applyAll = b.applyAll === true;
  return db.$transaction(async (tx) => {
    const before = await getDefaults(tx);
    const json = v as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: KEY_DEFAULT }, create: { key: KEY_DEFAULT, value: json, updatedById: actor.id }, update: { value: json, updatedById: actor.id } });
    let updated = 0;
    const prevs: { shopId: number; productId: number; before: DedVals | null }[] = [];
    if (applyAll) {
      const tomorrow = dateOnly(addDays(ubDay(), 1));
      const act = await tx.supplierProduct.findMany({ where: { OR: [{ toDate: null }, { toDate: { gte: tomorrow } }] }, select: { shopId: true, productId: true } });
      const seen = new Set<string>();
      const olds = await tx.supplierDeduction.findMany({ where: { OR: act.map((a) => ({ shopId: a.shopId, productId: a.productId })) } });
      const om = new Map(olds.map((o) => [`${o.shopId}:${o.productId}`, o]));
      // Аудит #151: өмнөх өдрүүдэд хуучин суутгал хэвээр (дэлгүүр тус бүрээр)
      const byShop = new Map<number, Map<number, DedVals>>();
      for (const o of olds) { const m = byShop.get(o.shopId) ?? new Map(); m.set(o.productId, { operatorCost: o.operatorCost, deliveryCost: o.deliveryCost, marketingCost: o.marketingCost, otherCost: o.otherCost }); byShop.set(o.shopId, m); }
      for (const [sid, m] of byShop) { await lockShop(tx, sid); await freezePastDeductions(tx, sid, m); }
      for (const a of act) {
        const k = `${a.shopId}:${a.productId}`; if (seen.has(k)) continue; seen.add(k);
        const o = om.get(k);
        prevs.push({ ...a, before: o ? { operatorCost: o.operatorCost, deliveryCost: o.deliveryCost, marketingCost: o.marketingCost, otherCost: o.otherCost } : null });
        await tx.supplierDeduction.upsert({ where: { shopId_productId: { shopId: a.shopId, productId: a.productId } }, create: { ...a, ...v, updatedByName: actor.name }, update: { ...v, updatedByName: actor.name } });
        updated++;
      }
    }
    await writeAudit(actor, 'supplier.default_deduction', 'AppSetting', KEY_DEFAULT, { before, after: v, applyAll, updated, items: prevs.slice(0, 500) } as unknown as Prisma.InputJsonValue, tx, ['money']);
    return { ok: true, updated };
  }, { timeout: 60_000, maxWait: 10_000 });
}

/** Тухайн өдрийн суутгалыг гараар засах — ЗӨВХӨН Супер админ (#98); шилжүүлсэн өдөрт болохгүй */
export async function overrideDay(actor: UserActor, b: Record<string, unknown>) {
  if (!isSA(actor)) throw forbidden('Суутгалыг гараар зөвхөн Супер админ засна');
  const shopId = shopIdOf(b.shopId);
  const date = cleanDate(b.date);
  const productId = Number(b.productId);
  if (!Number.isInteger(productId)) throw badRequest('Бараа буруу');
  const clear = b.clear === true;
  const ov: Override | null = clear ? null : {
    operatorCost: cleanInt(b.operatorCost, 'Опп зардал'), deliveryCost: cleanInt(b.deliveryCost, 'Хүргэлт'),
    marketingCost: cleanInt(b.marketingCost, 'Маркетинг'), otherCost: cleanInt(b.otherCost, 'Бусад'), note: cleanText(b.note, 200),
    // Аудит Б19 (эзний шийдвэр): гараар засах нь 1 ширхэгийн суутгал — хожим хүргэгдсэн ширхэгт ч автоматаар үржинэ
    perUnit: true,
  };
  return db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const row = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } } });
    if (row?.status === DONE) throw new AppError(423, 'Шилжүүлсэн өдрийг засахгүй (түгжигдсэн)', 'locked');
    if (row && (b.version === undefined || Number(b.version) !== row.version)) throw conflict('Өөр хүн өөрчилсөн байна — дахин ачаална уу', 'stale');
    const before = await computeDayTx(tx, shopId, date);
    const line = before.lines.find((l) => l.productId === productId);
    if (!line) throw badRequest('Энэ өдөр энэ бараа зарагдаагүй');
    const overrides = { ...((row?.overrides ?? {}) as Record<string, Override>) };
    if (ov) overrides[String(productId)] = ov; else delete overrides[String(productId)];
    const json = overrides as unknown as Prisma.InputJsonValue;
    if (row) await tx.supplierDay.update({ where: { id: row.id }, data: { overrides: json, version: { increment: 1 } } });
    else await tx.supplierDay.create({ data: { shopId, date: dateOnly(date), overrides: json } });
    await writeAudit(actor, 'supplier.deduction_override', 'SupplierShop', String(shopId), {
      date, product: `${line.code} ${line.name}`,
      before: { operatorCost: line.operatorCost, deliveryCost: line.deliveryCost, marketingCost: line.marketingCost, otherCost: line.otherCost },
      after: ov ?? 'тохиргоогоор', note: ov?.note ?? null,
    }, tx, ['money']);
    return { ok: true };
  }, { timeout: 20_000, maxWait: 10_000 });
}

/** «Шилжүүлсэн» — өдөр түгжигдэнэ; хүлээгдэж буй буцаалт/нэмэгдэл энэ шилжүүлэгт тооцогдоно */
export async function transferDay(actor: UserActor, b: Record<string, unknown>) {
  assertAdmin(actor);
  const shopId = shopIdOf(b.shopId);
  const date = cleanDate(b.date);
  if (date > ubDay()) throw badRequest('Ирээдүйн өдрийг шилжүүлэхгүй');
  // Аудит #151: 90 хоногоос хуучин өдрийг шилжүүлэхгүй (дараа нь гарсан буцаалт тооцогдохгүй болдог)
  if (date < addDays(ubDay(), -SYNC_DAYS)) throw badRequest(`${SYNC_DAYS} хоногоос хуучин өдрийг шилжүүлэхгүй`, 'too_old');
  // Давхар дарахад бүтэн тооцоо хийхгүй — эхлээд шалгана
  const pre = await db.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } }, select: { status: true } });
  if (pre?.status === DONE) throw conflict('Энэ өдөр аль хэдийн шилжүүлсэн', 'already_transferred');
  await syncAdjustments(shopId);
  const r = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
    await lockShop(tx, shopId);
    const row = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } } });
    if (row?.status === DONE) throw conflict('Энэ өдөр аль хэдийн шилжүүлсэн', 'already_transferred');
    // Аудит #151: хувилбар заавал (өөр хүн дөнгөж өөрчилсөн бол хуучин дүнгээр шилжүүлэхгүй)
    if (row && (b.version === undefined || Number(b.version) !== row.version)) throw conflict('Өөр хүн өөрчилсөн байна — дахин ачаална уу', 'stale');
    // Аудит #151 (эзний шийдвэр): өмнөх хасах (нийлүүлэгч өртэй) шилжүүлээгүй өдрүүдийг автоматаар хамт тооцож хасна
    const netted: { date: string; amount: number }[] = [];
    const earlier = await rangeDays(tx, shopId, addDays(ubDay(), -SYNC_DAYS), addDays(date, -1));
    for (const d of earlier.filter((x) => x.status === OPEN && x.net < 0 && x.unfinished === 0).sort((x, y) => x.date.localeCompare(y.date))) {
      const r0 = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(d.date) } } });
      const res = await transferInTx(tx, actor, shopId, d.date, r0, { noAdjustments: true, note: `${date}-ны шилжүүлэгт автоматаар хасагдав` });
      netted.push({ date: d.date, amount: res.raw });
    }
    const res = await transferInTx(tx, actor, shopId, date, row, {});
    return { ok: true, payable: res.payable, netted };
  }, { timeout: 30_000, maxWait: 10_000 });
  bustSupplierOverview();
  return r;
}

async function transferInTx(tx: Tx, actor: UserActor, shopId: number, date: string, row: DayRowDb | null, opts: { noAdjustments?: boolean; note?: string }) {
  const { calc, items: liveItemsList } = await computeDayFull(tx, shopId, date, { noAdjustments: opts.noAdjustments });
  if (calc.unfinished > 0) throw badRequest(`${date}: падааны ${calc.unfinished} захиалга дуусаагүй байна (хүргэлтэд эсвэл хүлээн аваагүй). Бүгд дууссаны дараа шилжүүлнэ.`, 'unfinished');
  if (calc.lines.length === 0 && calc.adjustments.length === 0) throw badRequest('Энэ өдөр шилжүүлэх зүйл алга');
  const raw = calc.totals.net + calc.adjTotal;
  const payable = Math.max(0, raw);
  const day = row
    ? await tx.supplierDay.update({ where: { id: row.id }, data: { status: DONE } })
    : await tx.supplierDay.create({ data: { shopId, date: dateOnly(date), status: DONE } });
  // Захиалга бүрт ногдох суутгал (мөрийн нийт суутгалыг тоогоор хувааж, нийлбэр яг тэнцэнэ)
  const byProduct = new Map<number, LiveItem[]>();
  for (const i of liveItemsList) { const a = byProduct.get(i.productId) ?? []; a.push(i); byProduct.set(i.productId, a); }
  const share = new Map<LiveItem, number>();
  for (const l of calc.lines) {
    const list = byProduct.get(l.productId) ?? [];
    let left = l.deduction;
    list.forEach((i, idx) => { const v = idx === list.length - 1 ? left : Math.round((l.deduction * i.qty) / (l.qty || 1)); left -= v; share.set(i, v); });
  }
  const items = liveItemsList.map((i) => ({ dayId: day.id, source: i.source, orderNumber: i.orderNumber, productId: i.productId, qty: i.qty, sales: i.sales, deduction: share.get(i) ?? 0 }));
  if (items.length) await tx.supplierDayItem.createMany({ data: items });
  if (calc.adjustments.length) await tx.supplierAdjustment.updateMany({ where: { id: { in: calc.adjustments.map((a) => a.id) }, appliedDayId: null }, data: { appliedDayId: day.id } });
  if (raw < 0) {
    await tx.supplierAdjustment.create({ data: { shopId, kind: 'CARRY', sourceDayId: day.id, sourceDate: dateOnly(date), amount: raw,
      reason: opts.note
        ? `${date}-ны өдөр нийлүүлэгч ${money(-raw)} өртэй гарсан (борлуулалт ${money(calc.totals.sales)} − суутгал ${money(calc.totals.deductions)}) — ${opts.note}`
        : `${date}-ны шилжүүлэгт багтаагүй хасалт ${money(-raw)} — дараагийн шилжүүлгээс хасагдана` } });
  }
  const snapshot = { ...calc, status: DONE, payable, carry: Math.min(0, raw) } as unknown as Prisma.InputJsonValue;
  await tx.supplierDay.update({ where: { id: day.id }, data: {
    snapshot, sales: calc.totals.sales, deductions: calc.totals.deductions, net: calc.totals.net, adjustments: calc.adjTotal, payable,
    transferredAt: new Date(), transferredByName: actor.name, version: { increment: 1 } } });
  await writeAudit(actor, 'supplier.transferred', 'SupplierShop', String(shopId), { date, sales: calc.totals.sales, deductions: calc.totals.deductions, net: calc.totals.net, adjustments: calc.adjTotal, payable, ...(opts.note ? { auto: opts.note } : {}) }, tx, ['money']);
  return { raw, payable };
}

/** «Шилжүүлсэн»-ийг буцаах — зөвхөн Супер админ, зөвхөн хамгийн сүүлд шилжүүлсэн өдөр (дараагийнх нь хөндөгдөхгүй) */
export async function undoTransfer(actor: UserActor, b: Record<string, unknown>) {
  if (!isSA(actor)) throw forbidden('Шилжүүлсэн тооцоог зөвхөн Супер админ буцаана');
  const shopId = shopIdOf(b.shopId);
  const date = cleanDate(b.date);
  return db.$transaction(async (tx) => {
    await lockShop(tx, shopId);
    const row = await tx.supplierDay.findUnique({ where: { shopId_date: { shopId, date: dateOnly(date) } } });
    if (!row || row.status !== DONE) throw notFound('Шилжүүлсэн тооцоо олдсонгүй');
    const later = await tx.supplierDay.findFirst({ where: { shopId, status: DONE, transferredAt: { gt: row.transferredAt ?? new Date(0) } } });
    if (later) throw badRequest(`Хойно нь ${ymdOf(later.date)}-ны тооцоо шилжүүлсэн тул зөвхөн хамгийн сүүлийнхийг буцаана`);
    const usedLater = await tx.supplierAdjustment.findFirst({ where: { sourceDayId: row.id, appliedDayId: { not: null } } });
    if (usedLater) throw badRequest('Энэ өдрөөс үүссэн буцаалт дараагийн шилжүүлэгт тооцогдсон тул буцаахгүй');
    await tx.supplierAdjustment.deleteMany({ where: { sourceDayId: row.id } });
    await tx.supplierAdjustment.updateMany({ where: { appliedDayId: row.id }, data: { appliedDayId: null } });
    await tx.supplierDayItem.deleteMany({ where: { dayId: row.id } });
    await tx.supplierDay.update({ where: { id: row.id }, data: { status: OPEN, snapshot: Prisma.DbNull, sales: 0, deductions: 0, net: 0, adjustments: 0, payable: 0, transferredAt: null, transferredByName: null, version: { increment: 1 } } });
    await writeAudit(actor, 'supplier.transfer_undone', 'SupplierShop', String(shopId), { date, payable: row.payable }, tx, ['money']);
    return { ok: true };
  }, { timeout: 20_000, maxWait: 10_000 });
}

// ───────────── Нэвтрэх эрх ─────────────

const creatingLogin = new Set<number>();
export async function createLogin(actor: UserActor, b: { shopId?: unknown; name?: unknown; phone?: unknown }) {
  assertAdmin(actor);
  const shopId = shopIdOf(b.shopId);
  const shop = await db.supplierShop.findUnique({ where: { id: shopId } });
  if (!shop) throw notFound('Дэлгүүр олдсонгүй');
  if (shop.userId) throw conflict('Нэвтрэх эрх аль хэдийн үүссэн');
  // Аудит #151: зэрэг дарахад хоёр эрх үүсэхгүй — дэлгүүрийн түгжээ
  if (creatingLogin.has(shopId)) throw conflict('Нэвтрэх эрх яг одоо үүсгэж байна', 'busy');
  creatingLogin.add(shopId);
  let r: Awaited<ReturnType<typeof createUser>>;
  try { r = await createUser(actor, { name: b.name || shop.contactName || shop.name, phone: b.phone, roles: ['SUPPLIER'] }); } finally { creatingLogin.delete(shopId); }
  await db.$transaction(async (tx) => {
    const n = await tx.supplierShop.updateMany({ where: { id: shopId, userId: null }, data: { userId: r.user.id, version: { increment: 1 } } });
    if (!n.count) { await tx.user.update({ where: { id: r.user.id }, data: { isActive: false } }); throw conflict('Нэвтрэх эрх аль хэдийн үүссэн'); }
    await writeAudit(actor, 'supplier.login_created', 'SupplierShop', String(shopId), { phone: r.user.phone }, tx);
  });
  return { phone: r.user.phone, temporaryPassword: r.temporaryPassword };
}

export async function resetLogin(actor: UserActor, b: { shopId?: unknown }) {
  assertAdmin(actor);
  const shop = await db.supplierShop.findUnique({ where: { id: shopIdOf(b.shopId) } });
  if (!shop?.userId) throw notFound('Нэвтрэх эрх үүсээгүй');
  const r = await resetPassword(actor, shop.userId);
  return { temporaryPassword: r.temporaryPassword };
}

/** Нийлүүлэгч өөрөө: өөрийн дэлгүүрийн дугаар */
export async function myShopId(actor: UserActor) {
  const shop = await shopOf(actor, null);
  return shop.id;
}
