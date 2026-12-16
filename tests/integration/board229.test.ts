import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Role } from '@prisma/client';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #229 — Бараа татах самбар: эрх, үнэ нуух, багана/карт зөөх, зураг, архив, агуулахын орлого (журналаар) */
let db: typeof import('@/lib/db').db;
let B: typeof import('@/lib/services/board');
let P: typeof import('@/lib/services/products');
let W: typeof import('@/lib/services/stock/warehouses');
beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  process.env.UPLOAD_DIR = `/tmp/board229-${process.pid}`;
  db = (await import('@/lib/db')).db;
  B = await import('@/lib/services/board'); P = await import('@/lib/services/products'); W = await import('@/lib/services/stock/warehouses');
});
let seq = 0;
async function actor(roles: Role[], name?: string): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(74970000 + seq), name: name ?? `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
let sa: UserActor, pur: UserActor, sup1: UserActor, sup2: UserActor, mk: UserActor, wh: UserActor, op: UserActor;
let shop1: number, shop2: number;
beforeEach(async () => {
  await resetDb(db as never);
  sa = await actor(['SUPER_ADMIN']); pur = await actor(['PURCHASER']); mk = await actor(['MARKETING']); wh = await actor(['WAREHOUSE']); op = await actor(['OPERATOR']);
  sup1 = await actor(['SUPPLIER'], 'Нийлүүлэгч 1'); sup2 = await actor(['SUPPLIER'], 'Нийлүүлэгч 2');
  shop1 = (await db.supplierShop.create({ data: { name: 'Дэлгүүр А', userId: sup1.id } })).id;
  shop2 = (await db.supplierShop.create({ data: { name: 'Дэлгүүр Б', userId: sup2.id } })).id;
});
const boardId = async (who: UserActor, kind: 'company' | 'shop', name?: string) => (await B.boardsFor(who)).boards.find((b) => b.kind === kind && (!name || b.name === name))!.id;
const col = async (who: UserActor, bid: number, name: string) => (await B.addColumn(who, { boardId: bid, name })).id;
const card = async (who: UserActor, columnId: number, title: string, extra: Record<string, unknown> = {}) => (await B.addCard(who, { columnId, title, ...extra })).id;
const titles = async (who: UserActor, bid: number) => (await B.getBoard(who, bid)).columns.map((c) => [c.name, c.cards.map((k) => k.title)]);
const png = () => sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 10, b: 10 } } }).png().toBuffer();

describe('#229 Бараа татах самбар', () => {
  it('хэн юу харах: СА бүгд; бараа захиалга зөвхөн компани; нийлүүлэгч зөвхөн өөрийн; маркетинг «Бүх бараа»; оператор хандахгүй', async () => {
    const saB = await B.boardsFor(sa);
    expect(saB.boards.map((b) => b.kind)).toEqual(['company', 'shop', 'shop']);
    expect(saB.all).toBe(true);
    const pB = await B.boardsFor(pur);
    expect(pB.boards.map((b) => [b.kind, b.edit])).toEqual([['company', true]]);
    expect(pB.all).toBe(false);
    const s1 = await B.boardsFor(sup1);
    expect(s1.boards.map((b) => [b.name, b.edit])).toEqual([['Дэлгүүр А', true]]);
    const m = await B.boardsFor(mk);
    expect([m.boards.length, m.all]).toEqual([0, true]);
    const w = await B.boardsFor(wh);
    expect(w.boards.map((b) => b.edit)).toEqual([false, false, false]);
    await expect(B.boardsFor(op)).rejects.toMatchObject({ status: 403 });
    // нийлүүлэгч бусдын самбарт хүрэхгүй
    const b2 = await boardId(sa, 'shop', 'Дэлгүүр Б');
    await expect(B.getBoard(sup1, b2)).rejects.toMatchObject({ status: 403 });
    await expect(B.addColumn(sup1, { boardId: b2, name: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(B.addColumn(wh, { boardId: b2, name: 'x' })).rejects.toMatchObject({ status: 403 });
    const comp = await boardId(sa, 'company');
    await expect(B.getBoard(sup1, comp)).rejects.toMatchObject({ status: 403 });
    await expect(B.getBoard(mk, comp)).rejects.toMatchObject({ status: 403 });
  });

  it('үнэ: СА, бараа захиалга (компани), нийлүүлэгч (өөрийн) харна; агуулах, маркетинг харахгүй — түүхэнд ч', async () => {
    const comp = await boardId(sa, 'company');
    const c1 = await col(pur, comp, 'Төлбөр төлсөн');
    const k = await card(pur, c1, '12/11 нойлд наадаг юм', { qty: 200, price: '399ю', cargo: '20k', link: 'https://item.example/1' });
    const shopB = await boardId(sup1, 'shop');
    const sc = await col(sup1, shopB, 'Ирсэн');
    await card(sup1, sc, 'Нийлүүлэгчийн бараа', { price: '50ю' });
    const seen = async (who: UserActor, bid: number) => (await B.getBoard(who, bid)).columns[0]!.cards[0]!.price;
    expect(await seen(pur, comp)).toBe('399ю');
    expect(await seen(sa, comp)).toBe('399ю');
    expect(await seen(wh, comp)).toBeUndefined();
    expect(await seen(sup1, shopB)).toBe('50ю');
    expect(await seen(sa, shopB)).toBe('50ю');
    // маркетинг: бүх самбарын картууд, үнэгүй
    const all = await B.allCards(mk, {});
    expect(all.items.map((x) => x.title).sort()).toEqual(['12/11 нойлд наадаг юм', 'Нийлүүлэгчийн бараа']);
    expect(all.items.every((x) => !('price' in x) && !('cargo' in x))).toBe(true);
    expect(all.items.find((x) => x.boardName === 'Дэлгүүр А')).toBeTruthy();
    expect((await B.allCards(mk, { q: 'item.example' })).total).toBe(1);
    await expect(B.allCards(pur, {})).rejects.toMatchObject({ status: 403 });
    // үнэ засвар: агуулах / маркетинг түүхэнд ч харахгүй
    await B.updateCard(pur, k, { price: '420ю', title: '12/11 нойлд наадаг юм 2' });
    const dm = await B.cardDetail(mk, k);
    expect('price' in dm.card).toBe(false);
    expect(dm.history).toEqual([]);
    const dw = await B.cardDetail(wh, k);
    expect(JSON.stringify(dw.history)).not.toContain('420');
    expect(JSON.stringify(dw.history)).toContain('Нэр');
    const dp = await B.cardDetail(pur, k);
    expect(dp.card.price).toBe('420ю');
    expect(JSON.stringify(dp.history)).toContain('420');
    // эрхгүй хүн үнэ илгээсэн ч хадгалагдахгүй
    await expect(B.updateCard(wh, k, { price: '1' })).rejects.toMatchObject({ status: 403 });
  });

  it('багана: нэмэх, нэр солих, чирж байр солих; хоосон биш баганыг устгахгүй', async () => {
    const comp = await boardId(sa, 'company');
    const a = await col(pur, comp, 'А'); const b = await col(pur, comp, 'Б'); const c = await col(pur, comp, 'В');
    await B.moveColumn(pur, { columnId: c, index: 0 });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['В', 'А', 'Б']);
    await B.moveColumn(pur, { columnId: c, index: 99 });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['А', 'Б', 'В']);
    await B.renameColumn(pur, { columnId: b, name: 'Эрээн дээр ирсэн' });
    await card(pur, a, 'x');
    await expect(B.removeColumn(pur, { columnId: a })).rejects.toMatchObject({ code: 'column_not_empty' });
    await B.removeColumn(pur, { columnId: c });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['А', 'Эрээн дээр ирсэн']);
    await expect(B.addColumn(pur, { boardId: comp, name: '  ' })).rejects.toMatchObject({ status: 400 });
  });

  it('карт: доор нэмэгдэнэ, багана хооронд / дотор чирж зөөнө, түүх; олон зөөлтөд дараалал зөв', async () => {
    const comp = await boardId(sa, 'company');
    const a = await col(pur, comp, 'А'); const b = await col(pur, comp, 'Б');
    const k1 = await card(pur, a, '1'); const k2 = await card(pur, a, '2'); const k3 = await card(pur, a, '3');
    expect(await titles(pur, comp)).toEqual([['А', ['1', '2', '3']], ['Б', []]]);
    await B.moveCard(pur, { cardId: k3, columnId: a, index: 0 });
    expect((await titles(pur, comp))[0]![1]).toEqual(['3', '1', '2']);
    await B.moveCard(pur, { cardId: k1, columnId: b, index: 0 });
    await B.moveCard(pur, { cardId: k2, columnId: b, index: 0 });
    expect(await titles(pur, comp)).toEqual([['А', ['3']], ['Б', ['2', '1']]]);
    await B.moveCard(pur, { cardId: k3, columnId: b, index: 1_000_000 });
    expect((await titles(pur, comp))[1]![1]).toEqual(['2', '1', '3']);
    const g = await B.getBoard(pur, comp);
    expect(g.columns.map((c) => c.total)).toEqual([0, 3]);
    // 40 удаа нэг байрлалд оруулахад ч (зай багасна → дахин дугаарлана) дараалал зөв
    for (let i = 0; i < 40; i++) await B.moveCard(pur, { cardId: i % 2 ? k1 : k2, columnId: b, index: 1 });
    expect(new Set((await titles(pur, comp))[1]![1])).toEqual(new Set(['1', '2', '3']));
    const h = await B.cardDetail(pur, k1);
    expect(h.history.some((x) => x.action === 'board.card_moved' && (x.details as { to: string }).to === 'Б')).toBe(true);
    // өөр самбарын багана руу зөөхгүй
    const sb = await boardId(sa, 'shop', 'Дэлгүүр А');
    const sc = await col(sa, sb, 'Х');
    await expect(B.moveCard(sa, { cardId: k1, columnId: sc, index: 0 })).rejects.toMatchObject({ status: 400 });
    // rev өсдөг (бусдын дэлгэц шинэчлэгдэнэ)
    const r1 = (await B.boardRev(wh, comp)).rev; await card(pur, a, 'шинэ'); expect((await B.boardRev(wh, comp)).rev).toBeGreaterThan(r1);
  });

  it('урт текст, олон карт (50-аар хуудаслагдана), архив → сэргээх (карт алга болохгүй)', async () => {
    const comp = await boardId(sa, 'company');
    const a = await col(pur, comp, 'Агуулахад ирсэн');
    const long = 'Маш урт нэртэй бараа '.repeat(40);
    await card(pur, a, long);
    expect((await B.getBoard(pur, comp)).columns[0]!.cards[0]!.title).toBe(long.trim().slice(0, 500));
    for (let i = 0; i < 60; i++) await card(pur, a, `k${i}`);
    const g = await B.getBoard(pur, comp);
    expect([g.columns[0]!.cards.length, g.columns[0]!.total]).toEqual([50, 61]);
    const more = await B.columnCards(pur, a, 50);
    expect(more.cards.length).toBe(11);
    const id = g.columns[0]!.cards[1]!.id;
    await B.archiveCard(pur, id, true);
    expect((await B.getBoard(pur, comp)).columns[0]!.total).toBe(60);
    const ar = await B.archivedCards(pur, comp);
    expect(ar.items.map((x) => x.id)).toEqual([id]);
    await B.archiveCard(pur, id, false);
    expect((await B.getBoard(pur, comp)).columns[0]!.total).toBe(61);
    await expect(B.archiveCard(wh, id, true)).rejects.toMatchObject({ status: 403 });
  });

  it('зураг: нэмэх (нүүр), нүүр солих, хасах; бусад нийлүүлэгч зургийг харахгүй', async () => {
    const sb = await boardId(sup1, 'shop');
    const c = await col(sup1, sb, 'А');
    const k = await card(sup1, c, '', { withImage: true });
    const i1 = await B.addCardImage(sup1, k, await png());
    const i2 = await B.addCardImage(sup1, k, await png());
    let g = await B.getBoard(sup1, sb);
    expect(g.columns[0]!.cards[0]!.cover!.sm).toBe(i1.sm);
    expect(g.columns[0]!.cards[0]!.images).toBe(2);
    await B.updateCardImage(sup1, i2.id, 'cover');
    g = await B.getBoard(sup1, sb);
    expect(g.columns[0]!.cards[0]!.cover!.sm).toBe(i2.sm);
    await B.updateCardImage(sup1, i2.id, 'delete');
    g = await B.getBoard(sup1, sb);
    expect([g.columns[0]!.cards[0]!.cover!.sm, g.columns[0]!.cards[0]!.images]).toEqual([i1.sm, 1]);
    expect(await B.canSeeImage(sup2, k)).toBe(false);
    expect(await B.canSeeImage(mk, k)).toBe(true);
    expect(await B.canSeeImage(sa, k)).toBe(true);
    await expect(B.addCardImage(sup2, k, await png())).rejects.toMatchObject({ status: 403 });
    await expect(B.addCardImage(sup1, k, Buffer.from('not an image'))).rejects.toMatchObject({ status: 400 });
    // нэргүй, зураггүй карт болохгүй
    await expect(B.addCard(sup1, { columnId: c, title: ' ' })).rejects.toMatchObject({ status: 400 });
  });

  it('📥 Агуулахын орлого: агуулах / СА үүсгэнэ (бараа захиалга биш), журналаар, нэг картаас нэг удаа; үлдэгдэл зөрөхгүй', async () => {
    const comp = await boardId(sa, 'company');
    const c = await col(pur, comp, 'Агуулахад ирсэн');
    const k = await card(pur, c, 'Цүнх 600ш');
    const p = await P.createProduct(sa, { code: 'BRD1', name: 'Цүнх (2-оор)', price: 10000 });
    const v = p.variants[0]!.id;
    const w = await W.createWarehouse(sa, { name: 'Төв' });
    await expect(B.cardReceipt(pur, k, { warehouseId: w.id, lines: [{ variantId: v, qty: 300 }] })).rejects.toMatchObject({ status: 403 });
    await expect(B.cardReceipt(mk, k, { warehouseId: w.id, lines: [{ variantId: v, qty: 300 }] })).rejects.toMatchObject({ status: 403 });
    const r = await B.cardReceipt(wh, k, { warehouseId: w.id, lines: [{ variantId: v, qty: 300 }] });
    expect(r.qty).toBe(300);
    const bal = await db.stockBalance.aggregate({ where: { variantId: v }, _sum: { qty: true } });
    expect(bal._sum.qty).toBe(300);
    const moves = await db.stockMove.aggregate({ where: { variantId: v, type: 'RECEIPT' }, _sum: { qty: true } });
    expect(moves._sum.qty).toBe(300);
    await expect(B.cardReceipt(wh, k, { warehouseId: w.id, lines: [{ variantId: v, qty: 300 }] })).rejects.toMatchObject({ code: 'already_received' });
    expect((await db.stockBalance.aggregate({ where: { variantId: v }, _sum: { qty: true } }))._sum.qty).toBe(300);
    const g = await B.getBoard(pur, comp);
    expect(g.columns[0]!.cards[0]!.receipt).toMatchObject({ id: r.receiptId, qty: 300, by: wh.name });
    expect((await B.getBoard(wh, comp)).rights.receipt).toBe(true);
    expect((await B.getBoard(pur, comp)).rights.receipt).toBe(false);
    // idemKey: картын дугаараар — нэг картаас хоёр баримт үүсэхгүй
    expect(await db.stockReceipt.count({ where: { idemKey: `board-card-${k}` } })).toBe(1);
    void randomUUID;
  });
});
