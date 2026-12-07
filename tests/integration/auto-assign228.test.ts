import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #228 — автомат хуваарилалт: бүс (хороо / дүүрэг / аймаг) → түүх → үлдэнэ; жолоочид гараагүй бол дарагдахгүй; 00:00 хүртэл */
let db: typeof import('@/lib/db').db;
let P: typeof import('@/lib/services/products');
let W: typeof import('@/lib/services/stock/warehouses');
let D: typeof import('@/lib/services/stock/docs');
let O: typeof import('@/lib/services/orders/orders');
let A: typeof import('@/lib/services/orders/admin');
let L: typeof import('@/lib/services/delivery/assign');
let H: typeof import('@/lib/services/delivery/handover');
let AA: typeof import('@/lib/services/delivery/auto-assign');
let U: typeof import('@/lib/ubdate');
beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  P = await import('@/lib/services/products'); W = await import('@/lib/services/stock/warehouses'); D = await import('@/lib/services/stock/docs');
  O = await import('@/lib/services/orders/orders'); A = await import('@/lib/services/orders/admin');
  L = await import('@/lib/services/delivery/assign'); H = await import('@/lib/services/delivery/handover');
  AA = await import('@/lib/services/delivery/auto-assign'); U = await import('@/lib/ubdate');
});
let seq = 0;
async function actor(roles: Role[], name?: string): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(74960000 + seq), name: name ?? `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
let sa: UserActor, op: UserActor, lead: UserActor, wh: UserActor, bataa: UserActor, dorj: UserActor, bold: UserActor, page1: number, v1: number;
let ph = 0;
const order = async (over: Record<string, unknown>) => (await O.createOrder(op, { phone: String(99300000 + ++ph), province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 7, addressDetail: 'Тест',
  pageId: page1, lines: [{ variantId: v1, qty: 1 }], idemKey: randomUUID(), deliveryDate: U.ubDay(new Date(), 1), ...over })).order;
const driverOf = async (id: number) => (await db.order.findUniqueOrThrow({ where: { id } })).driverId;
beforeEach(async () => {
  await resetDb(db as never);
  sa = await actor(['SUPER_ADMIN']); op = await actor(['OPERATOR']); lead = await actor(['DRIVER_LEAD']); wh = await actor(['WAREHOUSE']);
  bataa = await actor(['DRIVER'], 'Батаа'); dorj = await actor(['DRIVER'], 'Дорж'); bold = await actor(['DRIVER'], 'Болд');
  page1 = (await A.savePage(sa, { name: 'Шоп' })).id;
  const p = await P.createProduct(sa, { code: 'AA1', name: 'Бараа', price: 10000 });
  v1 = p.variants[0]!.id;
  const w = await W.createWarehouse(sa, { name: 'Төв' });
  await D.createReceipt(wh, { warehouseId: w.id, lines: [{ variantId: v1, qty: 100 }], idemKey: randomUUID() });
});

describe('#228 автомат хуваарилалт', () => {
  it('бүс: хороо / бүх дүүрэг / аймаг; олон бол бага ачаалалтай; бүсгүй бол үлдэнэ; амарч байгаа жолоочид оноохгүй', async () => {
    await AA.setDriverZones(lead, { driverId: bataa.id, zones: [{ province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 7 }, { province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 8 }, { province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 10 }] });
    await AA.setDriverZones(lead, { driverId: dorj.id, zones: [{ province: 'Улаанбаатар', district: 'Сонгинохайрхан' }, { province: 'Ховд' }] });
    await expect(AA.setDriverZones(lead, { driverId: dorj.id, zones: [{ province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 99 }] })).rejects.toMatchObject({ status: 400 });
    await expect(AA.setDriverZones(op, { driverId: dorj.id, zones: [] })).rejects.toMatchObject({ status: 403 });
    const a = await order({ district: 'Чингэлтэй', khoroo: 8 });
    const b = await order({ district: 'Сонгинохайрхан', khoroo: 13 });
    const c = await order({ district: 'Баянзүрх', khoroo: 1 }); // бүсгүй, түүхгүй
    const nk = await order({ district: 'Сонгинохайрхан', khoroo: null }); // хороо сонгоогүй → оноохгүй (Дорж бүх дүүрэгтэй ч)
    const r = await AA.startAutoAssign(lead);
    expect([r.assigned, r.left, r.byZone]).toEqual([2, 2, 2]);
    expect([await driverOf(a.id), await driverOf(b.id), await driverOf(c.id), await driverOf(nk.id)]).toEqual([bataa.id, dorj.id, null, null]);
    const au = await db.auditLog.findFirstOrThrow({ where: { action: 'order.auto_assigned', entityId: String(a.id) } });
    expect(String((au.details as { auto: string }).auto)).toContain('Чингэлтэй 8-р хороо');
    // хоёр жолооч нэг хороонд — бага ачаалалтай нь (Болд 0 < Батаа 1)
    await AA.setDriverZones(lead, { driverId: bold.id, zones: [{ province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 7 }] });
    const d = await order({ district: 'Чингэлтэй', khoroo: 7 });
    expect((await AA.autoAssignTick())?.assigned).toBe(1);
    expect(await driverOf(d.id)).toBe(bold.id);
    // Болд амарч байна → Батаа
    await AA.setZoneActive(lead, { driverId: bold.id, active: false });
    const e = await order({ district: 'Чингэлтэй', khoroo: 7 });
    await AA.autoAssignTick();
    expect(await driverOf(e.id)).toBe(bataa.id);
    // зогсоовол шинээр орж ирснийг оноохгүй
    await AA.stopAutoAssign(lead);
    const f = await order({ district: 'Чингэлтэй', khoroo: 7 });
    expect(await AA.autoAssignTick()).toBeNull();
    expect(await driverOf(f.id)).toBeNull();
  });

  it('бүсгүй бол сүүлийн 30 хоногийн түүхээр; орон нутаг аймгаар', async () => {
    await AA.setDriverZones(lead, { driverId: dorj.id, zones: [{ province: 'Ховд' }] });
    // Болд Баянзүрх 1-д өмнө нь хүргэсэн
    const old = await order({ district: 'Баянзүрх', khoroo: 1 });
    await db.order.update({ where: { id: old.id }, data: { status: 'DELIVERED', driverId: bold.id, driverName: bold.name, deliveredAt: new Date(Date.now() - 2 * 86_400_000) } });
    const x = await order({ district: 'Баянзүрх', khoroo: 1 });
    const y = await order({ province: 'Ховд', district: null, khoroo: null, prepaidWait: true });
    await db.order.update({ where: { id: y.id }, data: { status: 'NEW', confirmedAt: new Date(), deliveryDate: U.dateOnly(U.ubDay(new Date(), 1)) } });
    const r = await AA.startAutoAssign(lead);
    expect([r.byZone, r.byHistory]).toEqual([1, 1]);
    expect([await driverOf(x.id), await driverOf(y.id)]).toEqual([bold.id, dorj.id]);
  });

  it('жолоочид бүрэн гараагүй (өнөөдрийн падаан хүлээн аваагүй) бол дарагдахгүй', async () => {
    const o = await order({ deliveryDate: U.ubDay() });
    await L.assignOrders(lead, { ids: [o.id], driverId: bataa.id });
    await H.setTrusted(await actor(['ACCOUNTING']), { driverId: bataa.id, trusted: true });
    await db.order.update({ where: { id: o.id }, data: { deliveryDate: U.dateOnly(U.ubDay()) } }); // өнөөдрийн падаан
    await H.createHandover(wh, { driverId: bataa.id, date: U.ubDay(), orderIds: [o.id] });
    expect(await AA.driversNotOut()).toEqual(['Батаа']);
    await expect(AA.startAutoAssign(lead)).rejects.toMatchObject({ status: 409, code: 'drivers_not_out' });
    expect((await AA.autoState())).toBeNull();
  });

  it('«🔁 Шинэ бүсээр дахин хуваарилах»: өнөөдөр автоматаар оноогдсоныг шинэ бүсээр; гараар оноосон, өөрөө авсанд хүрэхгүй', async () => {
    // бүс зоогоогүй — түүхээр Болд руу очно
    const old = await order({ district: 'Чингэлтэй', khoroo: 8 });
    await db.order.update({ where: { id: old.id }, data: { status: 'DELIVERED', driverId: bold.id, driverName: bold.name, deliveredAt: new Date(Date.now() - 86_400_000) } });
    const a = await order({ district: 'Чингэлтэй', khoroo: 8 });
    const b = await order({ district: 'Чингэлтэй', khoroo: 8 });
    const m = await order({ district: 'Чингэлтэй', khoroo: 8 }); // ахлах гараар
    await L.assignOrders(lead, { ids: [m.id], driverId: bold.id });
    await AA.startAutoAssign(lead);
    expect([await driverOf(a.id), await driverOf(b.id)]).toEqual([bold.id, bold.id]);
    // ахлах b-г гараар Доржид шилжүүлсэн — дахин хуваарилахад хүрэхгүй
    await L.assignOrders(lead, { ids: [b.id], driverId: dorj.id });
    // одоо бүс зоосон: Чингэлтэй 8 → Батаа
    await AA.setDriverZones(lead, { driverId: bataa.id, zones: [{ province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 8 }] });
    await expect(AA.reassignAuto(op)).rejects.toMatchObject({ status: 403 });
    const r = await AA.reassignAuto(lead);
    expect([r.checked, r.moved]).toEqual([1, 1]);
    expect([await driverOf(a.id), await driverOf(b.id), await driverOf(m.id)]).toEqual([bataa.id, dorj.id, bold.id]);
    const au = await db.auditLog.findFirstOrThrow({ where: { action: 'order.auto_assigned', entityId: String(a.id) }, orderBy: { id: 'desc' } });
    expect(String((au.details as { auto: string }).auto)).toContain('бүс: Чингэлтэй 8-р хороо');
    // дахин дарвал өөрчлөлтгүй
    expect((await AA.reassignAuto(lead)).moved).toBe(0);
  });

  it('#228c дахин хуваарилах: өчигдөр автоматаар оноогдсон ч хамрагдана; хороогүй нь «Хуваарилаагүй» рүү буцна', async () => {
    // Өмнөх хувилбараар (хороогүй ч) өчигдөр автоматаар оноогдсон 2 захиалга
    const nk = await order({ district: 'Чингэлтэй', khoroo: null });
    const k = await order({ district: 'Чингэлтэй', khoroo: 8 });
    await L.assignCore(lead, [nk.id, k.id], { id: bold.id, name: bold.name }, { auto: new Map([[nk.id, 'бүс: Чингэлтэй (бүх хороо)'], [k.id, 'бүс: Чингэлтэй (бүх хороо)']]) });
    // (AuditLog-ийг засах боломжгүй — өдрийн хязгаар байхгүй тул огноо хамаагүй)
    expect([await driverOf(nk.id), await driverOf(k.id)]).toEqual([bold.id, bold.id]);
    await AA.setDriverZones(lead, { driverId: bataa.id, zones: [{ province: 'Улаанбаатар', district: 'Чингэлтэй', khoroo: 8 }] });
    const r = await AA.reassignAuto(lead);
    expect([r.checked, r.moved, r.released]).toEqual([2, 1, 1]);
    expect([await driverOf(nk.id), await driverOf(k.id)]).toEqual([null, bataa.id]);
    expect((await db.order.findUniqueOrThrow({ where: { id: nk.id } })).status).toBe('NEW');
    expect(await db.auditLog.count({ where: { action: 'order.auto_released', entityId: String(nk.id) } })).toBe(1);
    // буцсан захиалгыг дахин дарахад оноохгүй
    const r2 = await AA.reassignAuto(lead);
    expect([r2.moved, r2.released]).toEqual([0, 0]);
    expect(await driverOf(nk.id)).toBeNull();
  });
});
