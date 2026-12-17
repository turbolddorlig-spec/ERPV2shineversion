import type { Prisma } from '@prisma/client';
import { db } from '../../db';
import { badRequest, conflict, forbidden, notFound } from '../../errors';
import { writeAudit } from '../../audit';
import { canAssignDrivers, canDrive, canView } from '../../permissions';
import { isUB, UB_DISTRICTS, fullAddress } from '../../geo';
import { inTx, staleError, type UserActor } from '../orders/core';
import { bustCounts, serializeOrder } from '../orders/queries';
import { assertLockedDrivers, isGiven, lockDrivers, lockOrders, type Tx } from './core';

/**
 * #236 (эзэн):
 *  1) Ахлах жолооч хуваарилах захиалгын дүүрэг / хороог засна (хороо заавал биш). Падаан үүссэн, хүргэлтэд гарсан,
 *     дууссан, цуцлагдсан, орон нутгийн захиалгыг засахгүй (захиалга засах дүрэмтэй адил). Хүргэлтийн төлбөр өөрчлөгдөхгүй.
 *  2) Жолооч өөрт оноогдсон (падаан нь агуулахаас өгөгдөөгүй) захиалгад «🚩 Миний бүс биш» — захиалга жолоочид хэвээр.
 *     Ахлах: «↩ Жолоочид буцаах» (тэр жолооч хүргэнэ, дахин дарах боломжгүй) эсвэл өөр жолоочид хуваарилах (assignCore хаана).
 *     Ахлах юу ч хийхгүй бол жолооч ердийнхөөрөө авч явна.
 */
const assertLead = (a: UserActor) => { if (!canAssignDrivers(a.roles)) throw forbidden('Ахлах жолооч, админ хийнэ'); };
const assertDriver = (a: UserActor) => { if (!canDrive(a.roles)) throw forbidden('Энэ үйлдлийг жолооч хийнэ'); };
const cleanId = (v: unknown) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw notFound('Захиалга олдсонгүй'); return n; };
export type FlagStatus = 'OPEN' | 'RETURNED' | 'REASSIGNED';

/** Жолоочийн одоогийн түгжээ → захиалгын түгжээ (хуваарилалттай ижил дараалал) */
async function lockOne(tx: Tx, id: number) {
  const pre = await tx.order.findUnique({ where: { id }, select: { driverId: true } });
  if (!pre) throw notFound('Захиалга олдсонгүй');
  const locked = await lockDrivers(tx, [pre.driverId]);
  await lockOrders(tx, [id]);
  const o = await tx.order.findUniqueOrThrow({ where: { id } });
  assertLockedDrivers(locked, [o.driverId]);
  return o;
}
async function handoverGiven(tx: Tx | typeof db, handoverId: number | null) {
  if (!handoverId) return false;
  const h = await tx.handover.findUnique({ where: { id: handoverId }, select: { status: true } });
  return !!h && isGiven(h.status);
}

// ───────────── 1) Ахлах: дүүрэг / хороо засах ─────────────

export async function leadSetAddress(actor: UserActor, idIn: unknown, input: { district?: unknown; khoroo?: unknown; version?: unknown }) {
  assertLead(actor);
  const id = cleanId(idIn);
  const district = String(input.district ?? '').trim();
  if (!(district in UB_DISTRICTS)) throw badRequest('Дүүргээ сонгоно уу', 'bad_district');
  let khoroo: number | null = null;
  if (input.khoroo !== undefined && input.khoroo !== null && input.khoroo !== '') {
    khoroo = Number(input.khoroo);
    if (!Number.isInteger(khoroo) || khoroo < 1 || khoroo > UB_DISTRICTS[district]!) throw badRequest('Хороо буруу', 'bad_khoroo');
  }
  const r = await inTx(async (tx) => {
    const o = await lockOne(tx, id);
    if (input.version !== undefined && Number(input.version) !== o.version) throw staleError();
    if (!['NEW', 'ASSIGNED'].includes(o.status)) throw conflict('Хүргэлтэд гарсан / дууссан / цуцлагдсан захиалгын хаягийг засахгүй', 'order_locked');
    if (o.handoverId) throw conflict('Падаан үүссэн захиалгын хаягийг засах боломжгүй', 'in_handover');
    if (!isUB(o.province)) throw conflict('Орон нутгийн захиалгад дүүрэг / хороо байхгүй', 'rural');
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (district !== o.district) changes.district = { from: o.district, to: district };
    if (khoroo !== o.khoroo) changes.khoroo = { from: o.khoroo, to: khoroo };
    if (!Object.keys(changes).length) return { order: o, changed: false };
    const u = await tx.order.update({ where: { id }, data: { district, khoroo, version: { increment: 1 } } });
    await writeAudit(actor, 'order.updated', 'Order', String(id), { number: o.number, by: 'driver-lead', changes } as Prisma.InputJsonValue, tx, ['order', 'delivery']);
    return { order: u, changed: true };
  });
  bustCounts();
  return { changed: r.changed, version: r.order.version, district: r.order.district, khoroo: r.order.khoroo, fullAddress: fullAddress(r.order) };
}

// ───────────── 2) Жолооч: «Миний бүс биш» ─────────────

export async function flagNotMine(actor: UserActor, idIn: unknown, input: { note?: unknown }) {
  assertDriver(actor);
  const id = cleanId(idIn);
  const note = String(input.note ?? '').trim().replace(/\s+/g, ' ').slice(0, 300) || null;
  return inTx(async (tx) => {
    const o = await lockOne(tx, id);
    if (o.driverId !== actor.id) throw notFound('Захиалга олдсонгүй');
    if (o.status !== 'ASSIGNED' || (await handoverGiven(tx, o.handoverId))) throw conflict('Падаан агуулахаас өгөгдсөн — ахлах жолоочид утсаар мэдэгдэнэ үү', 'handed_over');
    const ex = await tx.zoneFlag.findUnique({ where: { orderId_driverId: { orderId: id, driverId: actor.id } } });
    if (ex?.status === 'OPEN') return { status: 'OPEN' as FlagStatus, duplicate: true };
    if (ex?.status === 'RETURNED') throw conflict('Ахлах жолооч энэ захиалгыг танд буцаасан — та хүргэнэ', 'returned');
    const data = { status: 'OPEN', note, driverName: actor.name, createdAt: new Date(), resolvedAt: null, resolvedByName: null };
    if (ex) await tx.zoneFlag.update({ where: { id: ex.id }, data });
    else await tx.zoneFlag.create({ data: { orderId: id, driverId: actor.id, ...data } });
    await writeAudit(actor, 'order.zone_flag', 'Order', String(id), { number: o.number, note }, tx, ['order', 'delivery']);
    return { status: 'OPEN' as FlagStatus, duplicate: false };
  });
}

/** Жолоочийн жагсаалтад: захиалга → өөрийн тэмдэглэлийн төлөв */
export async function myFlags(driverId: string, orderIds: number[]): Promise<Map<number, FlagStatus>> {
  if (!orderIds.length) return new Map();
  const rows = await db.zoneFlag.findMany({ where: { driverId, orderId: { in: orderIds }, status: { in: ['OPEN', 'RETURNED'] } }, select: { orderId: true, status: true } });
  return new Map(rows.map((r) => [r.orderId, r.status as FlagStatus]));
}

// ───────────── 3) Ахлах: «Миний бүс биш» таб ─────────────

/** Харагдах = OPEN, захиалга тэр жолоочид хэвээр, «Оноосон», падаан нь өгөгдөөгүй */
const OPEN_SQL = `FROM "ZoneFlag" f JOIN "Order" o ON o.id = f."orderId" LEFT JOIN "Handover" h ON h.id = o."handoverId"
  WHERE f.status = 'OPEN' AND o."driverId" = f."driverId" AND o.status = 'ASSIGNED' AND (h.id IS NULL OR h.status NOT IN ('HANDED_OVER', 'RECEIVED'))`;

let countCache: { at: number; n: number } | null = null;
export async function openFlagCount(): Promise<number> {
  if (countCache && Date.now() - countCache.at < 5000) return countCache.n;
  const r = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n ${OPEN_SQL}`);
  countCache = { at: Date.now(), n: r[0]?.n ?? 0 };
  return countCache.n;
}
export const bustFlagCount = () => { countCache = null; };

const PAGE = 50;
export async function leadFlags(actor: UserActor, p: { page?: number }) {
  if (!canView(actor.roles, 'driver-lead')) throw forbidden();
  const page = Math.max(1, Math.min(200, Math.floor(Number(p.page) || 1)));
  const fl = await db.$queryRawUnsafe<{ id: number; orderId: number; driverName: string; note: string | null; createdAt: Date }[]>(
    `SELECT f.id, f."orderId", f."driverName", f.note, f."createdAt" ${OPEN_SQL} ORDER BY f."createdAt" ASC, f.id ASC LIMIT ${PAGE + 1} OFFSET ${(page - 1) * PAGE}`);
  const list = fl.slice(0, PAGE);
  const orders = list.length ? await db.order.findMany({ where: { id: { in: list.map((f) => f.orderId) } }, include: { lines: true } }) : [];
  const om = new Map(orders.map((o) => [o.id, o]));
  const hs = await db.handover.findMany({ where: { id: { in: orders.map((o) => o.handoverId).filter((x): x is number => !!x) } }, select: { id: true, number: true, status: true } });
  const hm = new Map(hs.map((h) => [h.id, h]));
  return {
    page, hasMore: fl.length > PAGE, count: await openFlagCount(), canAssign: canAssignDrivers(actor.roles),
    items: list.filter((f) => om.has(f.orderId)).map((f) => {
      const o = om.get(f.orderId)!;
      return { ...serializeOrder(o), handover: o.handoverId ? hm.get(o.handoverId) ?? null : null, flag: { id: f.id, driverName: f.driverName, note: f.note, createdAt: f.createdAt } };
    }),
  };
}

/** «↩ Жолоочид буцаах» — захиалга тэр жолоочид үлдэнэ, жолооч дахин дарах боломжгүй */
export async function returnFlag(actor: UserActor, flagIdIn: unknown) {
  assertLead(actor);
  const fid = Number(flagIdIn);
  if (!Number.isInteger(fid) || fid <= 0) throw notFound('Олдсонгүй');
  const f0 = await db.zoneFlag.findUnique({ where: { id: fid } });
  if (!f0) throw notFound('Олдсонгүй');
  const r = await inTx(async (tx) => {
    const o = await lockOne(tx, f0.orderId);
    const f = await tx.zoneFlag.findUniqueOrThrow({ where: { id: fid } });
    if (f.status !== 'OPEN' || o.driverId !== f.driverId) throw conflict('Энэ захиалгыг аль хэдийн шийдсэн эсвэл өөр жолоочид шилжсэн байна', 'stale');
    await tx.zoneFlag.update({ where: { id: fid }, data: { status: 'RETURNED', resolvedAt: new Date(), resolvedByName: actor.name } });
    await writeAudit(actor, 'order.zone_flag_returned', 'Order', String(o.id), { number: o.number, driver: f.driverName }, tx, ['order', 'delivery']);
    return { number: o.number, driver: f.driverName };
  });
  bustFlagCount();
  return r;
}

/** Хуваарилалт (ахлах / автомат / жолооч өөрөө) — тэр захиалгын нээлттэй тэмдэглэлүүдийг хаана (assignChunk-аас) */
export async function closeFlagsOnAssign(tx: Tx, orderId: number, byName: string) {
  const n = await tx.zoneFlag.updateMany({ where: { orderId, status: 'OPEN' }, data: { status: 'REASSIGNED', resolvedAt: new Date(), resolvedByName: byName } });
  if (n.count) bustFlagCount();
}
