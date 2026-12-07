import type { Prisma, Role } from '@prisma/client';
import { db } from '../../db';
import { badRequest, conflict, forbidden, notFound } from '../../errors';
import { writeAudit } from '../../audit';
import { canAssignDrivers, canView } from '../../permissions';
import { RURAL, UB, UB_DISTRICTS } from '../../geo';
import { dateOnly, ubDay, ubDayStart } from '../../ubdate';
import type { UserActor } from '../orders/core';
import { assignCore, releaseAutoOrders } from './assign';
import { addDays } from './core';

/**
 * #228 (эзний шийдвэр): автомат хуваарилалт — ОДОО БАЙГАА логикийг өөрчлөхгүй, шинээр нэмнэ.
 *  • Ахлах жолооч жолооч бүрд бүс зооно: УБ дүүрэг + хороо (хороогүй = бүх дүүрэг), орон нутаг — аймаг. «Бүс идэвхтэй» (амралт / өвчин).
 *  • «🤖 Автоматаар хуваарилах» — жолоочид бүрэн гарсан (өнөөдрийн падаан бүгд хүлээн авсан) үед л; дармагц хуваарилаагүй «Шинэ»
 *    (маргааш ба хоцорсон) захиалгыг онооно, тэр мөчөөс 00:00 хүртэл минут тутам шинээр орж ирснийг ч онооно.
 *  • Аль жолооч: 1) зоосон идэвхтэй жолооч (олон бол хамгийн бага ачаалалтай), 2) сүүлийн 30 хоногт тэр хороо / аймагт хамгийн олон
 *    хүргэсэн идэвхтэй жолооч, 3) аль нь ч үгүй бол «Хуваарилаагүй»-д үлдэнэ. Оноох нь ахлахын «Хуваарилах»-тай нэг зам (assignCore).
 */
const KEY = 'autoAssign';
const assertView = (a: UserActor) => { if (!canView(a.roles, 'driver-lead')) throw forbidden(); };
const assertLead = (a: UserActor) => { if (!canAssignDrivers(a.roles)) throw forbidden('Хуваарилалтыг ахлах жолооч, админ хийнэ'); };

async function activeDrivers() {
  const [users, settings] = await Promise.all([
    db.user.findMany({ where: { isActive: true, roles: { has: 'DRIVER' } }, select: { id: true, name: true, phone: true }, orderBy: { name: 'asc' } }),
    db.driverSetting.findMany({ select: { userId: true, zoneActive: true } }),
  ]);
  const off = new Set(settings.filter((s) => !s.zoneActive).map((s) => s.userId));
  return users.map((u) => ({ ...u, zoneActive: !off.has(u.id) }));
}

// ───────────── Бүс ─────────────

export async function zonesView(actor: UserActor) {
  assertView(actor);
  const [drivers, zones, state] = await Promise.all([activeDrivers(), db.driverZone.findMany({ orderBy: [{ province: 'asc' }, { district: 'asc' }, { khoroo: 'asc' }] }), autoState()]);
  const by = new Map<string, typeof zones>();
  for (const z of zones) { const a = by.get(z.driverId) ?? []; a.push(z); by.set(z.driverId, a); }
  return {
    canEdit: canAssignDrivers(actor.roles), ub: UB, districts: Object.entries(UB_DISTRICTS).map(([name, n]) => ({ name, khoroos: n })), rural: RURAL,
    auto: state,
    drivers: drivers.map((d) => ({ id: d.id, name: d.name, phone: d.phone, zoneActive: d.zoneActive, zones: (by.get(d.id) ?? []).map((z) => ({ id: z.id, province: z.province, district: z.district, khoroo: z.khoroo })) })),
  };
}

/** Жолоочийн бүсийг бүхэлд нь солино: { driverId, zones: [{ province, district?, khoroo? }] } */
export async function setDriverZones(actor: UserActor, input: { driverId?: unknown; zones?: unknown }) {
  assertLead(actor);
  const driverId = String(input.driverId ?? '');
  const drv = /^[0-9a-f-]{36}$/i.test(driverId) ? await db.user.findUnique({ where: { id: driverId }, select: { id: true, name: true, roles: true } }) : null;
  if (!drv || !drv.roles.includes('DRIVER')) throw notFound('Жолооч олдсонгүй');
  const raw = Array.isArray(input.zones) ? input.zones.slice(0, 300) : [];
  const seen = new Set<string>();
  const zones: { province: string; district: string | null; khoroo: number | null }[] = [];
  for (const x of raw) {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const province = String(o.province ?? '');
    let district: string | null = null; let khoroo: number | null = null;
    if (province === UB) {
      district = String(o.district ?? '');
      if (!(district in UB_DISTRICTS)) throw badRequest('Дүүрэг буруу');
      if (o.khoroo !== undefined && o.khoroo !== null && o.khoroo !== '') {
        khoroo = Number(o.khoroo);
        if (!Number.isInteger(khoroo) || khoroo < 1 || khoroo > UB_DISTRICTS[district]!) throw badRequest(`${district}: хороо 1–${UB_DISTRICTS[district]}`);
      }
    } else if (!RURAL.includes(province)) throw badRequest('Аймаг / дүүрэг буруу');
    const k = `${province}|${district ?? ''}|${khoroo ?? ''}`;
    if (!seen.has(k)) { seen.add(k); zones.push({ province, district, khoroo }); }
  }
  const before = await db.driverZone.findMany({ where: { driverId }, select: { province: true, district: true, khoroo: true } });
  await db.$transaction(async (tx) => {
    await tx.driverZone.deleteMany({ where: { driverId } });
    if (zones.length) await tx.driverZone.createMany({ data: zones.map((z) => ({ driverId, ...z, createdByName: actor.name })) });
    await writeAudit(actor, 'driver.zones', 'User', driverId, { driver: drv.name, from: before, to: zones } as unknown as Prisma.InputJsonValue, tx, ['delivery']);
  });
  return { ok: true, count: zones.length };
}

export async function setZoneActive(actor: UserActor, input: { driverId?: unknown; active?: unknown }) {
  assertLead(actor);
  const driverId = String(input.driverId ?? '');
  const drv = /^[0-9a-f-]{36}$/i.test(driverId) ? await db.user.findUnique({ where: { id: driverId }, select: { name: true, roles: true } }) : null;
  if (!drv || !drv.roles.includes('DRIVER')) throw notFound('Жолооч олдсонгүй');
  const active = input.active === true;
  await db.$transaction(async (tx) => {
    await tx.driverSetting.upsert({ where: { userId: driverId }, create: { userId: driverId, zoneActive: active, updatedBy: actor.name }, update: { zoneActive: active, updatedBy: actor.name } });
    await writeAudit(actor, 'driver.zone_active', 'User', driverId, { driver: drv.name, active }, tx, ['delivery']);
  });
  return { ok: true };
}

// ───────────── Автомат горим ─────────────

interface AutoState { until: string; byId: string; byName: string; startedAt: string }
export async function autoState(): Promise<(AutoState & { active: boolean }) | null> {
  const r = await db.appSetting.findUnique({ where: { key: KEY } });
  const v = r?.value as AutoState | null | undefined;
  if (!v?.until) return null;
  return { ...v, active: Date.parse(v.until) > Date.now() };
}

/** Жолоочид бүрэн гараагүй: өнөөдрийн падаан хүлээн аваагүй / падаангүй оноосон захиалгатай жолоочид */
export async function driversNotOut(): Promise<string[]> {
  const today = dateOnly(ubDay());
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT DISTINCT u.name FROM "Handover" h JOIN "User" u ON u.id = h."driverId"
    WHERE h.date = ${today}::date AND h.status <> 'RECEIVED'
      AND EXISTS (SELECT 1 FROM "HandoverOrder" ho WHERE ho."handoverId" = h.id AND ho."removedAt" IS NULL)
    UNION
    SELECT DISTINCT u.name FROM "Order" o JOIN "User" u ON u.id = o."driverId"
    WHERE o.status = 'ASSIGNED' AND o."deliveryDate" = ${today}::date AND o."handoverId" IS NULL
    ORDER BY 1`;
  return rows.map((r) => r.name);
}

export async function startAutoAssign(actor: UserActor) {
  assertLead(actor);
  const notOut = await driversNotOut();
  if (notOut.length) throw conflict(`Жолоочид бүрэн гарч дуусаагүй байна (${notOut.slice(0, 10).join(', ')}${notOut.length > 10 ? '…' : ''}) — бүгд падаанаа хүлээн авсны дараа дарна уу`, 'drivers_not_out');
  const until = ubDayStart(addDays(ubDay(), 1)); // өнөөдрийн 24:00 (УБ)
  const v: AutoState = { until: until.toISOString(), byId: actor.id, byName: actor.name, startedAt: new Date().toISOString() };
  await db.$transaction(async (tx) => {
    await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: v as unknown as Prisma.InputJsonValue, updatedById: actor.id }, update: { value: v as unknown as Prisma.InputJsonValue, updatedById: actor.id } });
    await writeAudit(actor, 'driver.auto_assign_started', 'AppSetting', KEY, { until: v.until }, tx, ['delivery']);
  });
  const r = await runAutoAssign(actor);
  return { ...r, until: v.until };
}

export async function stopAutoAssign(actor: UserActor) {
  assertLead(actor);
  const cur = await autoState();
  if (!cur?.active) return { ok: true };
  const v = { ...cur, until: new Date().toISOString() };
  await db.$transaction(async (tx) => {
    await tx.appSetting.update({ where: { key: KEY }, data: { value: v as unknown as Prisma.InputJsonValue, updatedById: actor.id } });
    await writeAudit(actor, 'driver.auto_assign_stopped', 'AppSetting', KEY, {}, tx, ['delivery']);
  });
  return { ok: true };
}

/** Арын ажил (минут тутам): автомат горим идэвхтэй бол шинээр орж ирснийг онооно */
export async function autoAssignTick() {
  const st = await autoState();
  if (!st?.active) return null;
  const by = await db.user.findUnique({ where: { id: st.byId }, select: { id: true, name: true, roles: true } });
  if (!by) return null;
  return runAutoAssign({ id: by.id, name: by.name, roles: by.roles as Role[], ip: 'auto' });
}

let running = false;
type Target = { id: number; province: string; district: string | null; khoroo: number | null };
/** Захиалга бүрд жолооч сонгох төлөвлөгөө: бүс → түүх. exclude — эдгээр захиалгыг одоогийн ачааллаас хасна (дахин хуваарилахад) */
async function planFor(orders: Target[], exclude: { id: number; driverId: string | null }[] = []) {
  const drivers = (await activeDrivers()).filter((d) => d.zoneActive);
  const dm = new Map(drivers.map((d) => [d.id, d]));
  const zones = (await db.driverZone.findMany()).filter((z) => dm.has(z.driverId));
  // Ачаалал: оноогдсон, хүргэлтэнд гараагүй захиалга
  const loads = await db.order.groupBy({ by: ['driverId'], where: { status: 'ASSIGNED', driverId: { in: [...dm.keys()] } }, _count: true });
  const load = new Map(loads.map((l) => [l.driverId!, l._count]));
  for (const x of exclude) if (x.driverId && load.has(x.driverId)) load.set(x.driverId, Math.max(0, load.get(x.driverId)! - 1));
  // Түүх: сүүлийн 30 хоногт хүргэсэн (хороо / аймгаар)
  const hist = await db.$queryRaw<{ province: string; district: string | null; khoroo: number | null; driverId: string; n: number }[]>`
    SELECT province, district, khoroo, "driverId", count(*)::int AS n FROM "Order"
    WHERE status = 'DELIVERED' AND "deliveredAt" >= ${new Date(Date.now() - 30 * 86_400_000)} AND "driverId" IS NOT NULL
    GROUP BY 1, 2, 3, 4`;
  const hk = (p: string, d: string | null, k: number | null) => (p === UB ? `${p}|${d ?? ''}|${k ?? ''}` : p);
  const histBy = new Map<string, { driverId: string; n: number }[]>();
  for (const h of hist) { if (!dm.has(h.driverId)) continue; const k = hk(h.province, h.district, h.khoroo); const a = histBy.get(k) ?? []; a.push({ driverId: h.driverId, n: h.n }); histBy.set(k, a); }
  const least = (ids: string[]) => ids.sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0) || dm.get(a)!.name.localeCompare(dm.get(b)!.name))[0]!;
  const pick = new Map<number, { driverId: string; why: string; zone: boolean }>();
  for (const o of orders) {
    // Эзэн: УБ-ын захиалгад хороо сонгоогүй бол автоматаар оноохгүй (буруу танихаас сэргийлнэ) — ахлах гараар онооно
    if (o.province === UB && o.khoroo == null) continue;
    let driverId: string | null = null; let why = ''; let zone = false;
    const zc = zones.filter((z) => o.province === UB
      ? z.province === UB && z.district === o.district && (z.khoroo === null || z.khoroo === o.khoroo)
      : z.province === o.province);
    if (zc.length) {
      driverId = least([...new Set(zc.map((z) => z.driverId))]);
      const z = zc.find((x) => x.driverId === driverId)!;
      why = `бүс: ${z.province === UB ? `${z.district}${z.khoroo ? ` ${z.khoroo}-р хороо` : ' (бүх хороо)'}` : z.province}`; zone = true;
    } else {
      const h = (histBy.get(hk(o.province, o.district, o.khoroo)) ?? []).sort((a, b) => b.n - a.n);
      if (h.length) { driverId = h[0]!.driverId; why = `түүх: сүүлийн 30 хоногт энд ${h[0]!.n} хүргэлт`; }
    }
    if (!driverId) continue;
    load.set(driverId, (load.get(driverId) ?? 0) + 1);
    pick.set(o.id, { driverId, why, zone });
  }
  return { pick, dm };
}

async function applyPlan(actor: UserActor, pick: Map<number, { driverId: string; why: string }>, dm: Map<string, { id: string; name: string }>) {
  const by = new Map<string, Map<number, string>>();
  for (const [id, x] of pick) { const m = by.get(x.driverId) ?? new Map<number, string>(); m.set(id, x.why); by.set(x.driverId, m); }
  let assigned = 0;
  for (const [driverId, m] of by) {
    const d = dm.get(driverId)!;
    try { const r = await assignCore(actor, [...m.keys()], { id: d.id, name: d.name }, { auto: m }); assigned += r.assigned.length; }
    catch (e) { console.error('[auto-assign]', d.name, (e as Error).message); }
  }
  return assigned;
}

/** Хуваарилаагүй «Шинэ» (маргааш ба хоцорсон) захиалгыг бүс → түүх дарааллаар онооно */
export async function runAutoAssign(actor: UserActor) {
  if (running) return { assigned: 0, left: 0, byZone: 0, byHistory: 0 };
  running = true;
  try {
    const tomorrow = dateOnly(ubDay(new Date(), 1));
    const orders = await db.order.findMany({ where: { status: 'NEW', driverId: null, deliveryDate: { lte: tomorrow } }, select: { id: true, province: true, district: true, khoroo: true }, orderBy: { id: 'asc' }, take: 2000 });
    if (!orders.length) return { assigned: 0, left: 0, byZone: 0, byHistory: 0 };
    const { pick, dm } = await planFor(orders);
    const byZone = [...pick.values()].filter((x) => x.zone).length;
    const assigned = await applyPlan(actor, pick, dm);
    return { assigned, left: orders.length - assigned, byZone, byHistory: pick.size - byZone };
  } finally { running = false; }
}

/**
 * #228 (эзэн): «🔁 Шинэ бүсээр дахин хуваарилах» — ӨНӨӨДӨР автоматаар оноогдсон (сүүлийн оноолт нь автомат — ахлах гараар солиогүй,
 * жолооч өөрөө аваагүй), «Оноосон» төлөвтэй, падаан нь агуулахаас өгөгдөөгүй захиалгыг одоогийн бүсээр дахин онооно. Тохирох жолооч олдохгүй бол хэвээр.
 */
export async function reassignAuto(actor: UserActor) {
  assertLead(actor);
  if (running) throw conflict('Автомат хуваарилалт яг одоо ажиллаж байна — түр хүлээгээд дахин дарна уу', 'busy');
  running = true;
  try {
    // #228c (эзэн): өдрөөс үл хамааран — одоо «Оноосон» төлөвтэй, сүүлд автоматаар оноогдсон захиалга
    const orders = await db.order.findMany({ where: { status: 'ASSIGNED' }, select: { id: true, province: true, district: true, khoroo: true, driverId: true, handoverId: true } });
    if (!orders.length) return { checked: 0, moved: 0, released: 0 };
    const logs = await db.$queryRaw<{ id: number }[]>`
      SELECT x."entityId"::int AS id FROM (
        SELECT DISTINCT ON (a."entityId") a."entityId", a.action FROM "AuditLog" a
        WHERE a."entityType" = 'Order' AND a.action IN ('order.assigned', 'order.picked_up', 'order.auto_assigned')
          AND a."entityId" = ANY(${orders.map((o) => String(o.id))}::text[])
        ORDER BY a."entityId", a.id DESC) x
      WHERE x.action = 'order.auto_assigned'`;
    const autoIds = new Set(logs.map((x) => x.id));
    const hs = await db.handover.findMany({ where: { id: { in: orders.map((o) => o.handoverId).filter((x): x is number => !!x) } }, select: { id: true, status: true } });
    const given = new Set(hs.filter((h) => h.status === 'HANDED_OVER' || h.status === 'RECEIVED').map((h) => h.id));
    const all = orders.filter((o) => autoIds.has(o.id) && (!o.handoverId || !given.has(o.handoverId)));
    if (!all.length) return { checked: 0, moved: 0, released: 0 };
    // Хороо сонгоогүй УБ захиалга → «Хуваарилаагүй» рүү (ахлах гараар онооно)
    const noK = all.filter((o) => o.province === UB && o.khoroo == null);
    const released = noK.length ? await releaseAutoOrders(actor, noK.map((o) => o.id), 'Хороо сонгоогүй — автомат хуваарилалтаас буцаав') : 0;
    const cand = all.filter((o) => !(o.province === UB && o.khoroo == null));
    const { pick, dm } = await planFor(cand, cand);
    const cur = new Map(cand.map((o) => [o.id, o.driverId]));
    for (const [id, x] of [...pick]) if (cur.get(id) === x.driverId) pick.delete(id);
    const moved = await applyPlan(actor, pick, dm);
    await writeAudit(actor, 'driver.auto_reassigned', 'AppSetting', KEY, { checked: all.length, moved, released }, db, ['delivery']);
    return { checked: all.length, moved, released };
  } finally { running = false; }
}
