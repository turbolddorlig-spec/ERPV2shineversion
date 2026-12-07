import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #227 — «50-аас доош»: хувилбар бүрээр, босгоос дээшээс доош орсон, анх орсон нь дээр; СА нууна */
let db: typeof import('@/lib/db').db;
let P: typeof import('@/lib/services/products');
let W: typeof import('@/lib/services/stock/warehouses');
let D: typeof import('@/lib/services/stock/docs');
let L: typeof import('@/lib/services/stock/low-stock');
beforeAll(async () => {
  db = (await import('@/lib/db')).db;
  P = await import('@/lib/services/products'); W = await import('@/lib/services/stock/warehouses'); D = await import('@/lib/services/stock/docs');
  L = await import('@/lib/services/stock/low-stock');
});
let seq = 0;
async function actor(roles: Role[]): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(74950000 + seq), name: `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
beforeEach(async () => { await resetDb(db as never); });

describe('#227 бага үлдэгдэл', () => {
  it('50-аас доош орсон хувилбар; анхнаасаа бага — үгүй; анх орсон нь дээр; СА нууна, агуулахын хүнд харагдахгүй', async () => {
    const sa = await actor(['SUPER_ADMIN']); const wh = await actor(['WAREHOUSE']); const op = await actor(['OPERATOR']);
    const p = await P.createProduct(sa, { code: 'LS1', name: 'Гутал', price: 10000, sizes: ['38', '39', '40'] });
    const [a, b, c] = p.variants.map((v) => v.id) as [number, number, number];
    const w = await W.createWarehouse(sa, { name: 'Төв' });
    await D.createReceipt(wh, { warehouseId: w.id, lines: [{ variantId: a, qty: 50 }, { variantId: b, qty: 60 }, { variantId: c, qty: 10 }], idemKey: randomUUID() });
    const issue = (variantId: number, qty: number) => D.createIssue(wh, { warehouseId: w.id, reason: 'DAMAGE', lines: [{ variantId, qty }], note: 'Туршилт зарлага', idemKey: randomUUID() });
    expect((await L.lowStockList(wh, {})).items).toEqual([]);
    await issue(b, 15); // 60 → 45 (эхэлж доош)
    await new Promise((r) => setTimeout(r, 20));
    await issue(a, 1); // 50 → 49
    await issue(c, 5); // 10 → 5 — анхнаасаа бага, жагсаалтад ордоггүй
    let l = await L.lowStockList(wh, {});
    expect(l.items.map((x) => [x.variantId, x.total])).toEqual([[b, 45], [a, 49]]);
    expect(l.canHide).toBe(false);
    await expect(L.lowStockList(op, {})).rejects.toMatchObject({ status: 403 });
    await expect(L.setLowStockHidden(wh, a, true)).rejects.toMatchObject({ status: 403 });
    await L.setLowStockHidden(sa, a, true);
    expect((await L.lowStockList(wh, {})).items.map((x) => x.variantId)).toEqual([b]);
    const h = await L.lowStockList(sa, { tab: 'hidden' });
    expect([h.items.map((x) => x.variantId), h.counts.hidden]).toEqual([[a], 1]);
    // орлогоор 50-аас дээш гарвал жагсаалтаас гарна; нуусан нь буцаатал нуугдсан хэвээр
    await D.createReceipt(wh, { warehouseId: w.id, lines: [{ variantId: b, qty: 20 }], idemKey: randomUUID() });
    expect((await L.lowStockList(wh, {})).items).toEqual([]);
    await L.setLowStockHidden(sa, a, false);
    expect((await L.lowStockList(wh, {})).items.map((x) => x.variantId)).toEqual([a]);
    // босго 70: аль нь ч хэзээ ч 70-аас дээш байгаагүй тул «доош орсон» биш; 48 бол a (49) гарна, b (65) — үгүй
    await L.setLowStockThreshold(sa, 70);
    expect((await L.lowStockList(wh, {})).items).toEqual([]);
    await L.setLowStockThreshold(sa, 48);
    expect((await L.lowStockList(wh, {})).items).toEqual([]);
    await issue(a, 2); // 49 → 47
    expect((await L.lowStockList(wh, {})).items.map((x) => [x.variantId, x.total])).toEqual([[a, 47]]);
    await expect(L.setLowStockThreshold(sa, 0)).rejects.toMatchObject({ status: 400 });
  });
});
