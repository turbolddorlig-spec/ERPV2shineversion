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
/** Компанийн самбарын багана: Супер админ нэмээд хүмүүсийг сонгоно (#229b) */
const ccol = async (bid: number, name: string, viewers: UserActor[] = [pur]) => {
  const id = (await B.addColumn(sa, { boardId: bid, name })).id;
  await B.setColumnViewers(sa, { columnId: id, userIds: viewers.map((v) => v.id) });
  return id;
};
const card = async (who: UserActor, columnId: number, title: string, extra: Record<string, unknown> = {}) => (await B.addCard(who, { columnId, title, ...extra })).id;
const titles = async (who: UserActor, bid: number) => (await B.getBoard(who, bid)).columns.map((c) => [c.name, c.cards.map((k) => k.title)]);
/** /board-media URL → fileKey (canSeeImage) */
const fk = (url: string) => url.replace('/board-media/', '').replace(/-(sm|md|lg)\.webp$/, '');
const allTitles = async (who: UserActor, q?: string) => (await B.allCards(who, { q })).columns.map((c) => [c.boardName, c.name, c.cards.map((k) => k.title)]);
const png = () => sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 10, b: 10 } } }).png().toBuffer();

describe('#229 Бараа татах самбар', () => {
  it('хэн юу харах: СА бүгд; бараа захиалга зөвхөн компани; нийлүүлэгч зөвхөн өөрийн; маркетинг «Бүх бараа»; оператор хандахгүй', async () => {
    const saB = await B.boardsFor(sa);
    expect(saB.boards.map((b) => b.kind)).toEqual(['company', 'shop', 'shop']);
    expect(saB.all).toBe(true);
    // бараа захиалга: багана сонгогдоогүй бол самбаргүй
    await expect(B.boardsFor(pur)).rejects.toMatchObject({ status: 403 });
    await ccol(await boardId(sa, 'company'), 'Хүслэн татах');
    const pB = await B.boardsFor(pur);
    expect(pB.boards.map((b) => [b.kind, b.edit])).toEqual([['company', true]]);
    expect(pB.all).toBe(false);
    const s1 = await B.boardsFor(sup1);
    expect(s1.boards.map((b) => [b.name, b.edit])).toEqual([['Дэлгүүр А', true]]);
    const m = await B.boardsFor(mk);
    expect([m.boards.length, m.all]).toEqual([0, true]);
    // агуулах: багана сонгогдоогүй бол юу ч харахгүй (#229c — нийлүүлэгчийн самбар ч сонголтоор)
    await expect(B.boardsFor(wh)).rejects.toMatchObject({ status: 403 });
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
    const c1 = await ccol(comp, 'Төлбөр төлсөн', [pur, wh]);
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
    // маркетинг: сонгогдоогүй бол юу ч харахгүй; сонгосны дараа багана тус бүрээрээ
    expect(await allTitles(mk)).toEqual([]);
    await B.setColumnViewers(sa, { columnId: c1, userIds: [pur.id, wh.id, mk.id] });
    await B.setColumnViewers(sa, { columnId: sc, userIds: [mk.id] });
    expect(await allTitles(mk)).toEqual([[expect.any(String), 'Төлбөр төлсөн', ['12/11 нойлд наадаг юм']], ['Дэлгүүр А', 'Ирсэн', ['Нийлүүлэгчийн бараа']]]);
    const all = await B.allCards(mk, {});
    expect(all.columns.flatMap((c) => c.cards).every((x) => !('price' in x) && !('cargo' in x))).toBe(true);
    expect(await allTitles(mk, 'item.example')).toEqual([[expect.any(String), 'Төлбөр төлсөн', ['12/11 нойлд наадаг юм']]]);
    await expect(B.allCards(pur, {})).rejects.toMatchObject({ status: 403 });
    // үнэ засвар: агуулах / маркетинг түүхэнд ч харахгүй
    await B.updateCard(pur, k, { price: '420ю', title: '12/11 нойлд наадаг юм 2' });
    const dm = await B.cardDetail(mk, k);
    expect('price' in dm.card).toBe(false);
    expect(JSON.stringify(dm.history)).not.toContain('420'); // сонгогдсон маркетинг ч үнийн түүх харахгүй
    const dw = await B.cardDetail(wh, k);
    expect(JSON.stringify(dw.history)).not.toContain('420');
    expect(JSON.stringify(dw.history)).toContain('Нэр');
    const dp = await B.cardDetail(pur, k);
    expect(dp.card.price).toBe('420ю');
    expect(JSON.stringify(dp.history)).toContain('420');
    // эрхгүй хүн үнэ илгээсэн ч хадгалагдахгүй
    await B.updateCard(wh, k, { price: '1' });
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: k } })).price).toBe('420ю');
  });

  it('багана: нэмэх, нэр солих, чирж байр солих; хоосон биш баганыг устгахгүй', async () => {
    const comp = await boardId(sa, 'company');
    const a = await ccol(comp, 'А'); const b = await ccol(comp, 'Б'); const c = await ccol(comp, 'В');
    await expect(B.addColumn(pur, { boardId: comp, name: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(B.moveColumn(pur, { columnId: c, index: 0 })).rejects.toMatchObject({ status: 403 });
    await B.moveColumn(sa, { columnId: c, index: 0 });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['В', 'А', 'Б']);
    await B.moveColumn(sa, { columnId: c, index: 99 });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['А', 'Б', 'В']);
    await B.renameColumn(sa, { columnId: b, name: 'Эрээн дээр ирсэн' });
    await card(pur, a, 'x');
    await expect(B.removeColumn(sa, { columnId: a })).rejects.toMatchObject({ code: 'column_not_empty' });
    await B.removeColumn(sa, { columnId: c });
    expect((await titles(pur, comp)).map((x) => x[0])).toEqual(['А', 'Эрээн дээр ирсэн']);
    await expect(B.addColumn(sa, { boardId: comp, name: '  ' })).rejects.toMatchObject({ status: 400 });
    // нийлүүлэгч өөрийн самбарын баганыг өөрөө удирдана
    const sb = await boardId(sup1, 'shop');
    await col(sup1, sb, 'Миний багана');
  });

  it('карт: доор нэмэгдэнэ, багана хооронд / дотор чирж зөөнө, түүх; олон зөөлтөд дараалал зөв', async () => {
    const comp = await boardId(sa, 'company');
    const a = await ccol(comp, 'А'); const b = await ccol(comp, 'Б');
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
    const r1 = (await B.boardRev(pur, comp)).rev; await card(pur, a, 'шинэ'); expect((await B.boardRev(pur, comp)).rev).toBeGreaterThan(r1);
  });

  it('урт текст, олон карт (50-аар хуудаслагдана), архив → сэргээх (карт алга болохгүй)', async () => {
    const comp = await boardId(sa, 'company');
    const a = await ccol(comp, 'Агуулахад ирсэн', [pur, wh]);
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
    await expect(B.archiveCard(mk, id, true)).rejects.toMatchObject({ status: 403 }); // энэ баганад сонгогдоогүй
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
    expect(await B.canSeeImage(sup2, fk(i1.sm))).toBe(false);
    expect(await B.canSeeImage(mk, fk(i1.sm))).toBe(false); // баганад сонгогдоогүй
    await B.setColumnViewers(sa, { columnId: c, userIds: [mk.id] });
    expect(await B.canSeeImage(mk, fk(i1.sm))).toBe(true);
    expect(await B.canSeeImage(sa, fk(i1.sm))).toBe(true);
    await expect(B.setColumnViewers(sup1, { columnId: c, userIds: [] })).rejects.toMatchObject({ status: 403 }); // хүн сонгох — зөвхөн СА
    await expect(B.addCardImage(sup2, k, await png())).rejects.toMatchObject({ status: 403 });
    await expect(B.addCardImage(sup1, k, Buffer.from('not an image'))).rejects.toMatchObject({ status: 400 });
    // нэргүй, зураггүй карт болохгүй
    await expect(B.addCard(sup1, { columnId: c, title: ' ' })).rejects.toMatchObject({ status: 400 });
  });

  it('📥 Агуулахын орлого: агуулах / СА үүсгэнэ (бараа захиалга биш), журналаар, нэг картаас нэг удаа; үлдэгдэл зөрөхгүй', async () => {
    const comp = await boardId(sa, 'company');
    const c = await ccol(comp, 'Агуулахад ирсэн', [pur, wh, mk]);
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

  it('#229b багана хүнээр: шинэ багана зөвхөн СА-д; сонгосон хүн л харж, засна; бусад баганыг ямар ч замаар харахгүй', async () => {
    const comp = await boardId(sa, 'company');
    const khuslen = await actor(['PURCHASER'], 'Хүслэн');
    const r1 = await ccol(comp, 'Хүслэн өнөөдөр татах', [khuslen]);
    const r2 = await ccol(comp, 'Хүслэн төлөхөд бэлэн', [khuslen]);
    const ready = await ccol(comp, 'Ирсэн бэлэн бараа', [mk, wh]);
    const secret = (await B.addColumn(sa, { boardId: comp, name: 'Нууц' })).id; // хэнд ч сонгоогүй
    const ks = await card(sa, secret, 'нууц бараа', { price: '9ю' });
    const ksImg = await B.addCardImage(sa, ks, await png());
    const kr = await card(sa, ready, 'бэлэн бараа');
    const k1 = await card(khuslen, r1, 'судалсан бараа');
    // СА бүгдийг харна, хэнд харагдахыг ч
    const g = await B.getBoard(sa, comp);
    expect(g.columns.map((c) => [c.name, (c as { viewers?: { name: string }[] }).viewers?.map((v) => v.name)])).toEqual([
      ['Хүслэн өнөөдөр татах', ['Хүслэн']], ['Хүслэн төлөхөд бэлэн', ['Хүслэн']], ['Ирсэн бэлэн бараа', [mk.name, wh.name].sort()], ['Нууц', []]]);
    // Хүслэн: зөвхөн 2 багана, viewers-гүй, багана удирдахгүй
    const gk = await B.getBoard(khuslen, comp);
    expect(gk.columns.map((c) => c.name)).toEqual(['Хүслэн өнөөдөр татах', 'Хүслэн төлөхөд бэлэн']);
    expect(gk.columns.every((c) => !('viewers' in c))).toBe(true);
    expect(gk.rights).toMatchObject({ edit: true, columns: false });
    await B.moveCard(khuslen, { cardId: k1, columnId: r2, index: 0 });
    await expect(B.moveCard(khuslen, { cardId: k1, columnId: ready, index: 0 })).rejects.toMatchObject({ status: 403 });
    await expect(B.cardDetail(khuslen, ks)).rejects.toMatchObject({ status: 403 });
    await expect(B.cardDetail(khuslen, kr)).rejects.toMatchObject({ status: 403 });
    await expect(B.addCard(khuslen, { columnId: secret, title: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(B.columnCards(khuslen, secret, 0)).rejects.toMatchObject({ status: 403 });
    await expect(B.columnViewers(khuslen, r1)).rejects.toMatchObject({ status: 403 });
    expect(await B.canSeeImage(khuslen, fk(ksImg.sm))).toBe(false);
    // маркетинг: «Бүх бараа»-д зөвхөн «Ирсэн бэлэн бараа» (+ нийлүүлэгчийнх)
    expect((await allTitles(mk)).map((x) => [x[1], x[2]])).toEqual([['Ирсэн бэлэн бараа', ['бэлэн бараа']]]);
    await expect(B.cardDetail(mk, k1)).rejects.toMatchObject({ status: 403 });
    expect(await B.canSeeImage(mk, fk(ksImg.sm))).toBe(false);
    // маркетинг сонгогдсон ч засахгүй, самбарын таб харахгүй — зөвхөн «Бүх бараа»
    expect((await B.boardsFor(mk)).boards).toEqual([]);
    await expect(B.updateCard(mk, kr, { title: 'x' })).rejects.toMatchObject({ status: 403 });
    // СА хүн хасахад тэр даруй харагдахгүй
    await B.setColumnViewers(sa, { columnId: r2, userIds: [] });
    expect((await B.getBoard(khuslen, comp)).columns.map((c) => c.name)).toEqual(['Хүслэн өнөөдөр татах']);
    await expect(B.cardDetail(khuslen, k1)).rejects.toMatchObject({ status: 403 });
    // самбар ашиглах эрхгүй хүнийг (оператор) сонгохгүй
    await expect(B.setColumnViewers(sa, { columnId: r1, userIds: [op.id] })).rejects.toMatchObject({ status: 400 });
    const cand = await B.columnViewers(sa, r1);
    expect(cand.users.some((u) => u.id === op.id || u.id === sa.id)).toBe(false);
    expect(cand.selected).toEqual([khuslen.id]);
    // түүх
    expect(await db.auditLog.count({ where: { action: 'board.column_viewers' } })).toBeGreaterThan(0);
  });

  it('#229c огноо: үүссэн өдөр хэвээр; «огноо шинэчлэх» баганад орход тухайн өдөр. ⧉ Copy: зурагтай, үнэтэй, огноо өнөөдөр', async () => {
    const comp = await boardId(sa, 'company');
    const khuslen = await actor(['PURCHASER'], 'Хүслэн');
    const today = await ccol(comp, 'Хүслэн өнөөдөр татах', [khuslen, wh]);
    const ready = await ccol(comp, 'Төлөхөд бэлэн', [khuslen, wh]);
    const paid = await ccol(comp, 'Төлбөр төлсөн', [pur, wh]);
    await expect(B.setColumnResetsDate(khuslen, { columnId: paid, on: true })).rejects.toMatchObject({ status: 403 });
    await B.setColumnResetsDate(sa, { columnId: paid, on: true });
    expect((await B.getBoard(sa, comp)).columns.map((c) => c.resetsDate)).toEqual([false, false, true]);
    const k = await card(sa, today, 'Цүнх', { qty: 600, price: '35ю', cargo: '5k', link: 'https://x.example/1', note: 'хар өнгө' });
    const img = await B.addCardImage(sa, k, await png());
    const old = new Date('2026-12-01T03:00:00Z');
    await db.boardCard.update({ where: { id: k }, data: { createdAt: old } }); // тест: 15 хоногийн өмнө үүссэн
    const dateOf = async (id: number) => new Date((await B.cardDetail(sa, id)).card.date).getTime();
    expect(await dateOf(k)).toBe(old.getTime());
    await B.moveCard(khuslen, { cardId: k, columnId: ready, index: 0 });
    expect(await dateOf(k)).toBe(old.getTime()); // «төлөхөд бэлэн» — огноо хэвээр
    await B.moveCard(sa, { cardId: k, columnId: paid, index: 0 });
    expect(Date.now() - (await dateOf(k))).toBeLessThan(60_000); // «төлбөр төлсөн» — өнөөдөр
    await B.moveCard(sa, { cardId: k, columnId: paid, index: 0 }); // нэг баганад дотроо зөөхөд дахин шинэчлэхгүй
    expect((await B.cardDetail(sa, k)).history.filter((h) => (h.details as { redated?: boolean }).redated).length).toBe(1);

    // ⧉ Copy: Хүслэн «төлбөр төлсөн»-ийг харахгүй → хуулж чадахгүй; СА хуулна
    await expect(B.copyCard(khuslen, { cardId: k, columnId: today })).rejects.toMatchObject({ status: 403 });
    const c = await B.copyCard(sa, { cardId: k, columnId: today });
    const copy = await db.boardCard.findUniqueOrThrow({ where: { id: c.id }, include: { images: true } });
    expect([copy.columnId, copy.title, copy.qty, copy.link, copy.note, copy.price, copy.cargo, copy.receiptId, copy.datedAt]).toEqual([today, 'Цүнх', 600, 'https://x.example/1', 'хар өнгө', '35ю', '5k', null, null]);
    expect(Date.now() - copy.createdAt.getTime()).toBeLessThan(60_000);
    expect(copy.images.map((i) => i.fileKey)).toEqual([fk(img.sm)]);
    // зураг нэг файл ч Хүслэн хуулбараар нь харна (эх карт нь түүнд харагдахгүй баганад)
    expect(await B.canSeeImage(khuslen, fk(img.sm))).toBe(true);
    expect((await B.getBoard(khuslen, comp)).columns[0]!.cards.map((x) => x.title)).toEqual(['Цүнх']);
    // хуулбарын зургийг хасахад эх картынх хэвээр
    const ci = await db.boardCardImage.findFirstOrThrow({ where: { cardId: c.id } });
    await B.updateCardImage(sa, ci.id, 'delete');
    expect((await B.getBoard(sa, comp)).columns[2]!.cards[0]!.images).toBe(1);
    // үнэ харах эрхгүй (агуулах) хуулахад үнэ, карго хуулагдахгүй
    const c2 = await B.copyCard(wh, { cardId: k, columnId: today });
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: c2.id } })).price).toBe('');
    // өөр самбар руу хуулахгүй; харагдахгүй баганад хуулахгүй
    const sb = await boardId(sa, 'shop', 'Дэлгүүр А');
    const sc = await col(sa, sb, 'Х');
    await expect(B.copyCard(sa, { cardId: k, columnId: sc })).rejects.toMatchObject({ status: 400 });
    await expect(B.copyCard(khuslen, { cardId: c.id, columnId: paid })).rejects.toMatchObject({ status: 403 });
    expect(await db.auditLog.count({ where: { action: 'board.card_copied' } })).toBe(2);
  });

  it('#229c нийлүүлэгчийн багана: СА сонгосон хүнд л (харах төдий); маркетинг «Бүх бараа»-д багана тус бүрээр, холилдохгүй', async () => {
    const comp = await boardId(sa, 'company');
    const mine = await ccol(comp, 'Агуулахад ирсэн', [mk]);
    await card(sa, mine, 'миний бараа');
    const sb = await boardId(sup1, 'shop');
    const s1 = await col(sup1, sb, 'Захиалсан');
    const s2 = await col(sup1, sb, 'Агуулахад ирсэн');
    await card(sup1, s1, 'захиалсан бараа');
    const ks = await card(sup1, s2, 'Батын ирсэн бараа', { price: '7ю' });
    // сонгоогүй үед агуулах, маркетинг нийлүүлэгчийн баганыг харахгүй
    expect((await allTitles(mk)).map((x) => x[1])).toEqual(['Агуулахад ирсэн']);
    await expect(B.getBoard(wh, sb)).rejects.toMatchObject({ status: 403 });
    await B.setColumnViewers(sa, { columnId: s2, userIds: [mk.id, wh.id] });
    expect(await allTitles(mk)).toEqual([[expect.any(String), 'Агуулахад ирсэн', ['миний бараа']], ['Дэлгүүр А', 'Агуулахад ирсэн', ['Батын ирсэн бараа']]]);
    // агуулах: зөвхөн тэр багана, засахгүй, үнэгүй
    const w = await B.getBoard(wh, sb);
    expect([w.columns.map((c) => c.name), w.rights.edit, w.rights.price]).toEqual([['Агуулахад ирсэн'], false, false]);
    expect('price' in w.columns[0]!.cards[0]!).toBe(false);
    await expect(B.updateCard(wh, ks, { title: 'x' })).rejects.toMatchObject({ status: 403 });
    // СА: «Бүх бараа»-д хэн нэгэнд сонгогдсон баганууд
    expect((await allTitles(sa)).map((x) => [x[0], x[1]])).toEqual([[expect.any(String), 'Агуулахад ирсэн'], ['Дэлгүүр А', 'Агуулахад ирсэн']]);
    await expect(B.allCards(wh, {})).rejects.toMatchObject({ status: 403 });
    // нийлүүлэгч өөрийн самбарыг бүтнээр, бусад нийлүүлэгч огт харахгүй
    expect((await B.getBoard(sup1, sb)).columns.length).toBe(2);
    await expect(B.getBoard(sup2, sb)).rejects.toMatchObject({ status: 403 });
  });

  it('#229d ERP бараа: код/нэрээр хайж ERP нэрээр карт; нөөц зөвхөн СА/бараа захиалгад; 5 хүртэл линк', async () => {
    const comp = await boardId(sa, 'company');
    const c1 = await ccol(comp, 'Хүслэн өнөөдөр татах', [pur, wh]);
    const p = await P.createProduct(sa, { code: 'BRDX-77', name: 'Хар цүнх (ERP нэр)', price: 10000 });
    await P.createProduct(sa, { code: 'ZZZ-1', name: 'Өөр бараа', price: 5000 });
    // хайлт: кодоор, нэрээр; 1 үсгээр хайхгүй
    expect((await B.boardProducts(pur, c1, 'brdx')).items.map((x) => x.name)).toEqual(['Хар цүнх (ERP нэр)']);
    expect((await B.boardProducts(pur, c1, 'цүнх')).items.map((x) => x.code)).toEqual(['BRDX-77']);
    expect((await B.boardProducts(pur, c1, 'B')).items).toEqual([]);
    expect('stock' in (await B.boardProducts(pur, c1, 'BRDX')).items[0]!).toBe(true);
    expect('stock' in (await B.boardProducts(wh, c1, 'BRDX')).items[0]!).toBe(false); // агуулах нөөц харахгүй
    // ERP нэрээр карт
    const k = (await B.addCard(pur, { columnId: c1, productId: p.id, qty: 300 })).id;
    const g = await B.getBoard(pur, comp);
    expect(g.columns[0]!.cards[0]).toMatchObject({ title: 'Хар цүнх (ERP нэр)', productId: p.id, code: 'BRDX-77' });
    expect('stock' in g.columns[0]!.cards[0]!).toBe(true);
    expect('stock' in (await B.getBoard(wh, comp)).columns[0]!.cards[0]!).toBe(false);
    const det = await B.cardDetail(pur, k);
    expect(det.card.product).toMatchObject({ id: p.id, code: 'BRDX-77', variants: [{ variantId: p.variants[0]!.id }] });
    // нийлүүлэгчийн самбарт ERP бараа болохгүй, хайлт хоосон
    const sb = await boardId(sup1, 'shop');
    const sc = await col(sup1, sb, 'А');
    await expect(B.addCard(sup1, { columnId: sc, productId: p.id })).rejects.toMatchObject({ status: 400 });
    expect((await B.boardProducts(sup1, sc, 'BRDX')).items).toEqual([]);
    await expect(B.boardProducts(sup2, sc, 'BRDX')).rejects.toMatchObject({ status: 403 });
    // линк: 5 хүртэл, хоосныг хасна, эхнийх нь link
    await B.updateCard(pur, k, { links: ['https://a.example/1', ' ', 'https://b.example/2'] });
    const row = await db.boardCard.findUniqueOrThrow({ where: { id: k } });
    expect([row.links, row.link]).toEqual([['https://a.example/1', 'https://b.example/2'], 'https://a.example/1']);
    expect((await B.getBoard(pur, comp)).columns[0]!.cards[0]!.links).toEqual(['https://a.example/1', 'https://b.example/2']);
    await expect(B.updateCard(pur, k, { links: ['1', '2', '3', '4', '5', '6'] })).rejects.toMatchObject({ status: 400 });
    // хуучин карт (зөвхөн link) → links [link]
    const old = await card(pur, c1, 'хуучин', { link: 'https://old.example' });
    expect((await B.cardDetail(pur, old)).card.links).toEqual(['https://old.example']);
    // хуулахад бараа, линк хамт
    const cp = await B.copyCard(pur, { cardId: k, columnId: c1 });
    expect(await db.boardCard.findUniqueOrThrow({ where: { id: cp.id } })).toMatchObject({ productId: p.id, links: ['https://a.example/1', 'https://b.example/2'] });
  });

  it('#229d «🚚 Захиалсан» багана: ороход «Бараа татах»-д захиалсан; урагш зөөхөд хэвээр; буцаахад цуцлагдана; үлдэгдэлд хүрэхгүй', async () => {
    const comp = await boardId(sa, 'company');
    const ready = await ccol(comp, 'Төлөхөд бэлэн', [pur]);
    const paid = await ccol(comp, 'Төлбөр төлсөн', [pur]);
    const came = await ccol(comp, 'Агуулахад ирсэн', [pur]);
    await expect(B.setColumnMarksOrdered(pur, { columnId: paid, on: true })).rejects.toMatchObject({ status: 403 });
    await B.setColumnMarksOrdered(sa, { columnId: paid, on: true });
    expect((await B.getBoard(pur, comp)).columns.map((c) => c.marksOrdered)).toEqual([false, true, false]);
    const sb = await boardId(sup1, 'shop');
    await expect(B.setColumnMarksOrdered(sup1, { columnId: await col(sup1, sb, 'x'), on: true })).rejects.toMatchObject({ status: 400 });
    const p = await P.createProduct(sa, { code: 'ORD-1', name: 'Захиалах бараа', price: 10000 });
    const k = (await B.addCard(pur, { columnId: ready, productId: p.id, qty: 250 })).id;
    const plain = await card(pur, ready, 'ERP-гүй карт');
    await B.moveCard(pur, { cardId: plain, columnId: paid, index: 0 }); // ERP-гүй — тэмдэг үүсэхгүй
    expect(await db.reorderOrder.count()).toBe(0);
    await B.moveCard(pur, { cardId: k, columnId: paid, index: 0 });
    const o = await db.reorderOrder.findFirstOrThrow({ where: { productId: p.id } });
    expect([o.qty, o.scope, o.cancelledAt, o.byName]).toEqual([250, 'OWNER', null, pur.name]);
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: k } })).reorderId).toBe(o.id);
    // урагш (Агуулахад ирсэн) — хэвээр
    await B.moveCard(pur, { cardId: k, columnId: came, index: 0 });
    expect((await db.reorderOrder.findUniqueOrThrow({ where: { id: o.id } })).cancelledAt).toBeNull();
    // буцааж «Төлөхөд бэлэн» — цуцлагдана
    await B.moveCard(pur, { cardId: k, columnId: ready, index: 0 });
    expect((await db.reorderOrder.findUniqueOrThrow({ where: { id: o.id } })).cancelledAt).not.toBeNull();
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: k } })).reorderId).toBeNull();
    // дахин оруулахад шинэ тэмдэг
    await B.moveCard(pur, { cardId: k, columnId: paid, index: 0 });
    expect(await db.reorderOrder.count({ where: { productId: p.id, cancelledAt: null } })).toBe(1);
    // үлдэгдэлд хүрэхгүй
    expect(await db.stockMove.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'outflow.reorder' } })).toBe(2);
  });

  it('#229e ERP бараа дахин сонгоход өмнөх картаас бүгд дагана; анх удаа бол зөвхөн нэр, зураг', async () => {
    const comp = await boardId(sa, 'company');
    const c1 = await ccol(comp, 'Хүслэн өнөөдөр татах', [pur, wh]);
    const c2 = await ccol(comp, 'Төлбөр төлсөн', [pur, wh]);
    const p = await P.createProduct(sa, { code: 'PRV-1', name: 'Өмнө татсан бараа', price: 10000 });
    expect((await B.boardProducts(pur, c1, 'PRV')).items[0]!.prev).toBe(false);
    // анх удаа: ERP нэр, үлдсэн нь хоосон
    const first = await B.addCard(pur, { columnId: c1, productId: p.id });
    expect(first.fromCardId).toBeNull();
    expect(await db.boardCard.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ title: 'Өмнө татсан бараа', qty: null, price: '', links: [] });
    await B.updateCard(pur, first.id, { qty: 600, price: '399ю', cargo: '20k', note: 'хар өнгө', links: ['https://x.example/a', 'https://x.example/b'], title: 'Хүслэнгийн тэмдэглэсэн нэр' });
    const img = await B.addCardImage(pur, first.id, await png());
    await B.moveCard(pur, { cardId: first.id, columnId: c2, index: 0 });
    await B.archiveCard(pur, first.id, true); // архивласан ч өмнөх карт гэж тооцно
    expect((await B.boardProducts(pur, c1, 'PRV')).items[0]!.prev).toBe(true);
    // дахин сонгоход бүгд дагана, нэр нь ERP-ийнх, огноо өнөөдөр
    const again = await B.addCard(pur, { columnId: c1, productId: p.id });
    expect(again.fromCardId).toBe(first.id);
    const row = await db.boardCard.findUniqueOrThrow({ where: { id: again.id }, include: { images: true } });
    expect([row.title, row.qty, row.price, row.cargo, row.note, row.links, row.datedAt, row.receiptId]).toEqual(['Өмнө татсан бараа', 600, '399ю', '20k', 'хар өнгө', ['https://x.example/a', 'https://x.example/b'], null, null]);
    expect(row.images.map((i) => i.fileKey)).toEqual([fk(img.sm)]);
    // агуулах (үнэ харахгүй) нэмсэн ч өмнөх үнэ дагана (өөрөө харахгүй)
    const byWh = await B.addCard(wh, { columnId: c1, productId: p.id });
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: byWh.id } })).price).toBe('399ю');
    expect('price' in (await B.cardDetail(wh, byWh.id)).card).toBe(false);
    // «🔴 Татах»-аас: өмнөх карт байхгүй бол санал болгох тоо (fallbackQty)
    const p2 = await P.createProduct(sa, { code: 'PRV-2', name: 'Шинэ татах', price: 1000 });
    const fb = await B.addCard(pur, { columnId: c1, productId: p2.id, fallbackQty: 45 });
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: fb.id } })).qty).toBe(45);
  });

  it('#229e цоо шинэ бараа: «🆕 Шинэ бараа» карт → орлогын үед ERP-д бүртгэж (оносон нэр, картын зураг), холбоод орлого; үлдэгдэл зөрөхгүй', async () => {
    const comp = await boardId(sa, 'company');
    const c = await ccol(comp, 'Агуулахад ирсэн', [pur, wh, mk]);
    const k = await card(pur, c, 'Улаан цүнх 30см (таамаг нэр)', { isNew: true, qty: 600 });
    await B.addCardImage(pur, k, await png());
    expect((await B.cardDetail(wh, k)).canRegister).toBe(true);
    expect((await B.cardDetail(pur, k)).canRegister).toBe(false); // бараа захиалга «Бараа» засах эрхгүй
    await expect(B.registerCardProduct(pur, k, { code: 'NEW-1', name: 'x', price: 1000 })).rejects.toMatchObject({ status: 403 });
    await expect(B.registerCardProduct(mk, k, { code: 'NEW-1', name: 'x', price: 1000 })).rejects.toMatchObject({ status: 403 }); // маркетинг картыг засахгүй
    const r = await B.registerCardProduct(wh, k, { code: 'NEW-1', name: 'Улаан цүнх 30см (оносон нэр)', price: 39000, colors: ['Улаан'] });
    expect(r.imageFails).toEqual([]);
    const prod = await db.product.findUniqueOrThrow({ where: { id: r.productId }, include: { images: true, variants: true } });
    expect([prod.code, prod.name, prod.price, prod.images.length, prod.images[0]!.isMain, prod.variants.length]).toEqual(['NEW-1', 'Улаан цүнх 30см (оносон нэр)', 39000, 1, true, 1]);
    const d = await B.cardDetail(wh, k);
    expect([d.card.title, d.card.product?.code, d.card.isNew]).toEqual(['Улаан цүнх 30см (оносон нэр)', 'NEW-1', true]);
    await expect(B.registerCardProduct(wh, k, { code: 'NEW-2', name: 'Дахин нэр', price: 1000 })).rejects.toMatchObject({ code: 'already_linked' });
    // давхар код → алдаа, карт холбогдохгүй
    const k2 = await card(pur, c, 'өөр шинэ', { isNew: true });
    await expect(B.registerCardProduct(wh, k2, { code: 'NEW-1', name: 'Өөр нэр', price: 1000 })).rejects.toMatchObject({ code: 'code_taken' });
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: k2 } })).productId).toBeNull();
    // байгаа бараатай холбох
    await B.linkCardProduct(pur, k2, r.productId);
    expect((await db.boardCard.findUniqueOrThrow({ where: { id: k2 } })).title).toBe('Улаан цүнх 30см (оносон нэр)');
    // орлого — журналаар, үлдэгдэл = орлогын тоо
    const w = await W.createWarehouse(sa, { name: 'Төв' });
    await B.cardReceipt(wh, k, { warehouseId: w.id, lines: [{ variantId: prod.variants[0]!.id, qty: 300 }] });
    expect((await db.stockBalance.aggregate({ where: { variantId: prod.variants[0]!.id }, _sum: { qty: true } }))._sum.qty).toBe(300);
    expect((await db.stockMove.aggregate({ where: { variantId: prod.variants[0]!.id }, _sum: { qty: true } }))._sum.qty).toBe(300);
    // нийлүүлэгчийн самбарт бүртгэхгүй
    const sb = await boardId(sup1, 'shop');
    const sk = await card(sup1, await col(sup1, sb, 'А'), 'нийлүүлэгчийн', { isNew: true });
    await expect(B.registerCardProduct(sa, sk, { code: 'NEW-9', name: 'Нийлүүлэгчийн нэр', price: 1000 })).rejects.toMatchObject({ status: 400 });
    expect(await db.auditLog.count({ where: { action: { in: ['board.card_registered', 'board.card_linked'] } } })).toBe(2);
  });
});
