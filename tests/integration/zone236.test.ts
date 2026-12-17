import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #236 — ахлах дүүрэг/хороо засах; жолоочийн «Миний бүс биш» → ахлах буцаах / өөр жолоочид */
let db: typeof import('@/lib/db').db;
let P: typeof import('@/lib/services/products');
let W: typeof import('@/lib/services/stock/warehouses');
let D: typeof import('@/lib/services/stock/docs');
let O: typeof import('@/lib/services/orders/orders');
let A: typeof import('@/lib/services/orders/admin');
let L: typeof import('@/lib/services/delivery/assign');
let H: typeof import('@/lib/services/delivery/handover');
let AA: typeof import('@/lib/services/delivery/auto-assign');
let Z: typeof import('@/lib/services/delivery/zone-flag');
let DR: typeof import('@/lib/services/delivery/driver');
let U: typeof import('@/lib/ubdate');
beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  P = await import('@/lib/services/products'); W = await import('@/lib/services/stock/warehouses'); D = await import('@/lib/services/stock/docs');
  O = await import('@/lib/services/orders/orders'); A = await import('@/lib/services/orders/admin');
  L = await import('@/lib/services/delivery/assign'); H = await import('@/lib/services/delivery/handover');
  AA = await import('@/lib/services/delivery/auto-assign'); Z = await import('@/lib/services/delivery/zone-flag'); DR = await import('@/lib/services/delivery/driver'); U = await import('@/lib/ubdate');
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
  const acc = await actor(['ACCOUNTING']);
  for (const d of [bataa, dorj]) await H.setTrusted(acc, { driverId: d.id, trusted: true });
});

async function checkAll(id: number) { const d = await H.handoverDetail(wh, id); for (const i of d.items) await H.setCheck(wh, id, { variantId: i.variantId, checked: true }); }
const tomorrow = () => U.ubDay(new Date(), 1);
const ord = async (id: number) => db.order.findUniqueOrThrow({ where: { id } });
const card = async (drv: UserActor, id: number) => (await DR.driverOrders(drv, 'tomorrow')).items.find((x) => x.id === id);

describe('#236 ахлах дүүрэг / хороо засах', () => {
  it('Шинэ, оноосон (падаангүй) — засна; хороо заавал биш; төлбөр өөрчлөгдөхгүй; падаан, орон нутаг, хуучин хувилбар, эрх', async () => {
    const a = await order({ district: 'Чингэлтэй', khoroo: 7 });
    const fee = (await ord(a.id)).deliveryFee;
    const r = await Z.leadSetAddress(lead, a.id, { district: 'Баянзүрх', khoroo: 26, version: a.version });
    expect(r).toMatchObject({ changed: true, district: 'Баянзүрх', khoroo: 26 });
    expect(r.fullAddress).toContain('26-р хороо');
    expect(await ord(a.id)).toMatchObject({ district: 'Баянзүрх', khoroo: 26, deliveryFee: fee, addressDetail: 'Тест' });
    const au = await db.auditLog.findFirstOrThrow({ where: { action: 'order.updated', entityId: String(a.id) }, orderBy: { id: 'desc' } });
    expect((au.details as { changes: unknown }).changes).toEqual({ district: { from: 'Чингэлтэй', to: 'Баянзүрх' }, khoroo: { from: 7, to: 26 } });
    // хороо тодорхойгүй
    const r2 = await Z.leadSetAddress(sa, a.id, { district: 'Баянзүрх', khoroo: '' });
    expect(r2).toMatchObject({ changed: true, khoroo: null });
    await expect(Z.leadSetAddress(lead, a.id, { district: 'Баянзүрх', khoroo: 99 })).rejects.toMatchObject({ status: 400 });
    await expect(Z.leadSetAddress(lead, a.id, { district: 'Хаа нэг газар' })).rejects.toMatchObject({ status: 400 });
    await expect(Z.leadSetAddress(lead, a.id, { district: 'Баянзүрх', version: a.version })).rejects.toMatchObject({ status: 409 }); // хуучин хувилбар
    await expect(Z.leadSetAddress(op, a.id, { district: 'Баянзүрх' })).rejects.toMatchObject({ status: 403 });
    await expect(Z.leadSetAddress(bataa, a.id, { district: 'Баянзүрх' })).rejects.toMatchObject({ status: 403 });
    // оноосон, падаангүй — засна; падаан үүссэн — үгүй
    await L.assignOrders(lead, { ids: [a.id], driverId: bataa.id });
    await Z.leadSetAddress(lead, a.id, { district: 'Хан-Уул', khoroo: 3 });
    expect((await ord(a.id)).driverId).toBe(bataa.id); // жолооч хэвээр
    await H.createHandover(wh, { driverId: bataa.id, date: tomorrow(), orderIds: [a.id] });
    await expect(Z.leadSetAddress(lead, a.id, { district: 'Баянзүрх' })).rejects.toMatchObject({ status: 409, code: 'in_handover' });
    // орон нутаг
    const rural = await order({ province: 'Ховд', district: null, khoroo: null });
    await db.order.update({ where: { id: rural.id }, data: { status: 'NEW' } }); // (тест) орон нутаг ихэвчлэн «Төлбөр хүлээж буй»
    await expect(Z.leadSetAddress(lead, rural.id, { district: 'Баянзүрх' })).rejects.toMatchObject({ status: 409, code: 'rural' });
  });
});

describe('#236 «Миний бүс биш»', () => {
  it('жолооч дарна → захиалга түүнд хэвээр; ахлах буцаавал дахин дарахгүй', async () => {
    const a = await order({});
    await L.assignOrders(lead, { ids: [a.id], driverId: bataa.id });
    expect((await card(bataa, a.id))?.can.notMine).toBe(true);
    await expect(Z.flagNotMine(dorj, a.id, {})).rejects.toMatchObject({ status: 404 }); // бусдын захиалга
    await expect(Z.flagNotMine(lead, a.id, {})).rejects.toMatchObject({ status: 403 });
    expect(await Z.flagNotMine(bataa, a.id, { note: '  Баянзүрх   26 — миний бүс биш ' })).toEqual({ status: 'OPEN', duplicate: false });
    expect((await Z.flagNotMine(bataa, a.id, {})).duplicate).toBe(true);
    expect(await ord(a.id)).toMatchObject({ driverId: bataa.id, status: 'ASSIGNED' });
    expect(await card(bataa, a.id)).toMatchObject({ zoneFlag: 'OPEN', can: { notMine: false } });
    Z.bustFlagCount();
    expect(await Z.openFlagCount()).toBe(1);
    const lf = await Z.leadFlags(lead, {});
    expect(lf.items.map((x) => [x.id, x.flag.driverName, x.flag.note])).toEqual([[a.id, 'Батаа', 'Баянзүрх 26 — миний бүс биш']]);
    await expect(Z.returnFlag(bataa, lf.items[0]!.flag.id)).rejects.toMatchObject({ status: 403 });
    expect(await Z.returnFlag(lead, lf.items[0]!.flag.id)).toEqual({ number: a.number, driver: 'Батаа' });
    await expect(Z.returnFlag(lead, lf.items[0]!.flag.id)).rejects.toMatchObject({ status: 409 });
    expect(await Z.openFlagCount()).toBe(0);
    expect(await card(bataa, a.id)).toMatchObject({ zoneFlag: 'RETURNED', can: { notMine: false } });
    await expect(Z.flagNotMine(bataa, a.id, {})).rejects.toMatchObject({ status: 409, code: 'returned' });
    expect(await ord(a.id)).toMatchObject({ driverId: bataa.id, status: 'ASSIGNED' });
    expect(await db.auditLog.count({ where: { action: { in: ['order.zone_flag', 'order.zone_flag_returned'] }, entityId: String(a.id) } })).toBe(2);
  });

  it('өөр жолоочид хуваарилбал тэмдэглэл хаагдана; шинэ жолооч дарж болно; падаан өгөгдсөн бол үгүй (жагсаалтаас ч алга)', async () => {
    const a = await order({}); const b = await order({});
    await L.assignOrders(lead, { ids: [a.id, b.id], driverId: bataa.id });
    await Z.flagNotMine(bataa, a.id, {}); await Z.flagNotMine(bataa, b.id, {});
    await L.assignOrders(lead, { ids: [a.id], driverId: dorj.id });
    expect((await db.zoneFlag.findFirstOrThrow({ where: { orderId: a.id } })).status).toBe('REASSIGNED');
    expect((await Z.leadFlags(lead, {})).items.map((x) => x.id)).toEqual([b.id]);
    expect(await card(bataa, a.id)).toBeUndefined();
    expect((await card(dorj, a.id))?.can.notMine).toBe(true);
    // b-ийн падаан үүссэн (өгөөгүй) — жагсаалтад хэвээр; агуулах өгвөл алга, дарах боломжгүй
    const h = await H.createHandover(wh, { driverId: bataa.id, date: tomorrow(), orderIds: [b.id] });
    expect((await Z.leadFlags(lead, {})).items.map((x) => x.id)).toEqual([b.id]);
    await H.prepareHandover(wh, h.id); await checkAll(h.id); await H.confirmHandover(wh, h.id);
    Z.bustFlagCount();
    expect((await Z.leadFlags(lead, {})).items).toEqual([]);
    expect(await Z.openFlagCount()).toBe(0);
    await L.assignOrders(lead, { ids: [a.id], driverId: bataa.id }); // a буцаад Батаад (падаан өгөгдсөн өдөр → дараагийн өдөр)
    expect(await Z.flagNotMine(bataa, a.id, {})).toMatchObject({ status: 'OPEN' }); // хаагдсан тэмдэглэл дахин нээгдэнэ
  });
});
