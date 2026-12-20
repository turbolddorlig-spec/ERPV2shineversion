import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import sharp from 'sharp';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

let db: typeof import('@/lib/db').db;
let P: typeof import('@/lib/services/products');
let C: typeof import('@/lib/services/catalog');
let I: typeof import('@/lib/services/product-images');
let H: typeof import('@/lib/services/product-history');
let UPLOAD_DIR: string;

beforeAll(async () => {
  process.env.UPLOAD_DIR = await mkdtemp(path.join(os.tmpdir(), 'erp-uploads-'));
  db = (await import('@/lib/db')).db;
  P = await import('@/lib/services/products');
  C = await import('@/lib/services/catalog');
  I = await import('@/lib/services/product-images');
  H = await import('@/lib/services/product-history');
  UPLOAD_DIR = (await import('@/lib/storage')).UPLOAD_DIR;
});

let seq = 0;
async function actor(roles: Role[]): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(76000000 + seq), name: `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}

async function err(p: Promise<unknown>, status: number, code?: string): Promise<AppError> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).status).toBe(status);
    if (code) expect((e as AppError).code).toBe(code);
    return e as AppError;
  }
  throw new Error(`Алдаа гарах ёстой байсан (${status})`);
}

const png = (w = 1200, h = 900) => sharp({ create: { width: w, height: h, channels: 3, background: '#e8590c' } }).png().toBuffer();
const R = 'Нийлүүлэгч үнэ өсгөсөн';

beforeEach(async () => {
  await resetDb(db as never);
});

describe('бараа үүсгэх', () => {
  it('өнгө/хэмжээгүй бараа → нэг үндсэн хувилбар', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: '0412', name: 'Кашемир ороолт', price: 165000 });
    expect(p.variants).toHaveLength(1);
    expect(p.variants[0]).toMatchObject({ code: '0412', color: '', size: '', label: 'Үндсэн', price: 165000 });
  });
  it('өнгө × хэмжээ → бүх хослол, код автомат', async () => {
    const a = await actor(['ADMIN']);
    const p = await P.createProduct(a, { code: '0887', name: 'Цагаан пүүз', price: 195000, costPrice: 110000, colors: ['Цагаан', 'Хар'], sizes: ['37', '38'] });
    expect(p.variants.map((v) => v.code)).toEqual(['0887-ЦАГААН-37', '0887-ЦАГААН-38', '0887-ХАР-37', '0887-ХАР-38']);
    expect(p.costPrice).toBe(110000);
  });
  it('давхар код → 409; зэрэг 5 хүсэлт → яг 1', async () => {
    const a = await actor(['MARKETING']);
    await P.createProduct(a, { code: 'A1', name: 'Нэг', price: 1000 });
    await err(P.createProduct(a, { code: 'a1', name: 'Хоёр', price: 1000 }), 409, 'code_taken');
    const r = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => P.createProduct(a, { code: 'B2', name: `Зэрэг ${i}`, price: 1000 })));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });
  it('буруу өгөгдөл', async () => {
    const a = await actor(['MARKETING']);
    await err(P.createProduct(a, { code: 'X 1', name: 'Зайтай код', price: 1000 }), 400);
    await err(P.createProduct(a, { code: 'X1', name: 'А', price: 1000 }), 400);
    await err(P.createProduct(a, { code: 'X1', name: 'Үнэгүй', price: 0 }), 400);
    await err(P.createProduct(a, { code: 'X1', name: 'Сөрөг', price: -5 }), 400);
    await err(P.createProduct(a, { code: 'X1', name: 'Бутархай', price: 10.5 }), 400);
    await err(P.createProduct(a, { code: 'X1', name: 'Ангилалгүй', price: 1000, categoryId: 999 }), 400);
  });
  it('маркетинг анх бүртгэхдээ өртөг оруулна (харахгүй, засахгүй); оператор, торгууль бараа үүсгэхгүй', async () => {
    const mk = await actor(['MARKETING']);
    const c1 = await P.createProduct(mk, { code: 'C1', name: 'Өртөгтэй', price: 1000, costPrice: 500 });
    expect('costPrice' in c1).toBe(false);
    expect((await db.product.findUniqueOrThrow({ where: { id: c1.id } })).costPrice).toBe(500);
    await err(P.updateProduct(mk, c1.id, { costPrice: 600 }, { reason: 'Өртөг засах оролдлого', version: c1.version }), 403);
    const adm = await actor(['ADMIN']);
    expect((await P.getProduct(adm, c1.id)).costPrice).toBe(500);
    await err(P.createProduct(await actor(['OPERATOR']), { code: 'C2', name: 'Оператор', price: 1000 }), 403);
    await err(P.createProduct(await actor(['PENALTY_OFFICER']), { code: 'C3', name: 'Торгууль', price: 1000 }), 403);
  });
});

describe('засвар — тайлбар заавал (#29)', () => {
  it('тайлбаргүй / 5-аас богино → reason_required, админ ч бас', async () => {
    const adm = await actor(['SUPER_ADMIN']);
    const p = await P.createProduct(adm, { code: 'D1', name: 'Бараа', price: 1000 });
    await err(P.updateProduct(adm, p.id, { price: 2000 }, { reason: '', version: p.version }), 400, 'reason_required');
    await err(P.updateProduct(adm, p.id, { price: 2000 }, { reason: 'аа  бб', version: p.version }), 400, 'reason_required');
    const r = await P.updateProduct(adm, p.id, { price: 2000 }, { reason: R, version: p.version });
    expect(r.product.price).toBe(2000);
  });
  it('түүхэнд хэн, хуучин→шинэ, тайлбар, "price" тэмдэг', async () => {
    const mk = await actor(['MARKETING']);
    const p = await P.createProduct(mk, { code: 'D2', name: 'Бараа', price: 1000 });
    await P.updateProduct(mk, p.id, { price: 1500, name: 'Шинэ нэр' }, { reason: R, version: p.version });
    const h = await H.listProductHistory(mk, { productId: p.id });
    const e = h.items.find((i) => i.action === 'product.updated')!;
    expect(e.actorName).toBe(mk.name);
    expect(e.important).toBe(true);
    expect(e.details).toMatchObject({ reason: R, changes: { price: { from: 1000, to: 1500 }, name: { from: 'Бараа', to: 'Шинэ нэр' } } });
  });
  it('зэрэг 2 хүн засвал хоёр дахь нь "stale" — чимээгүй дарахгүй', async () => {
    const a = await actor(['MARKETING']);
    const b = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'D3', name: 'Бараа', price: 1000 });
    await P.updateProduct(a, p.id, { price: 1100 }, { reason: R, version: p.version });
    await err(P.updateProduct(b, p.id, { price: 1200 }, { reason: R, version: p.version }), 409, 'stale');
  });
  it('өөрчлөлтгүй хадгалахад түүх бичигдэхгүй', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'D4', name: 'Бараа', price: 1000 });
    const r = await P.updateProduct(a, p.id, { price: 1000 }, { reason: R, version: p.version });
    expect(r.changed).toBe(false);
  });
  it('код солих: зөвхөн админ; хувилбарын код дагаж солигдоно', async () => {
    const mk = await actor(['MARKETING']);
    const adm = await actor(['ADMIN']);
    const p = await P.createProduct(adm, { code: 'OLD', name: 'Пүүз', price: 1000, colors: ['Хар'], sizes: ['38'] });
    await err(P.updateProduct(mk, p.id, { code: 'NEW' }, { reason: R, version: p.version }), 403);
    const r = await P.updateProduct(adm, p.id, { code: 'NEW' }, { reason: 'Кодын алдаа засав', version: p.version });
    expect(r.product.code).toBe('NEW');
    expect(r.product.variants[0]!.code).toBe('NEW-ХАР-38');
  });
  it('өртөг: маркетинг харахгүй (get, list, түүх)', async () => {
    const adm = await actor(['ADMIN']);
    const mk = await actor(['MARKETING']);
    const p = await P.createProduct(adm, { code: 'E1', name: 'Бараа', price: 1000, costPrice: 400 });
    await P.updateProduct(adm, p.id, { costPrice: 450 }, { reason: 'Өртөг шинэчлэв', version: p.version });
    // Санамсаргүй UUID-д «450» таарахаас сэргийлж утгыг яг тааруулна
    expect(JSON.stringify(await P.getProduct(mk, p.id))).not.toMatch(/costPrice|[:\[,]4[05]0[,}\]]/);
    expect(JSON.stringify(await P.listProducts(mk, {}))).not.toMatch(/costPrice/);
    const h = JSON.stringify(await H.listProductHistory(mk, { productId: p.id }));
    expect(h).not.toMatch(/[:\[,"]4[05]0[,}\]"]/);
    expect(JSON.stringify(await P.getProduct(adm, p.id))).toMatch(/"costPrice":450/);
  });
});

describe('хувилбар', () => {
  it('тэнхлэгээс хасвал устгахгүй — идэвхгүй; буцааж нэмбэл сэргэнэ; ID хэвээр', async () => {
    const a = await actor(['MARKETING']);
    let p = await P.createProduct(a, { code: 'V1', name: 'Пүүз', price: 1000, colors: ['Хар', 'Цагаан'] });
    const ids = p.variants.map((v) => v.id);
    p = (await P.updateProduct(a, p.id, { colors: ['Хар'] }, { reason: 'Цагаан дууссан', version: p.version })).product;
    expect(p.variants.find((v) => v.color === 'Цагаан')!.isActive).toBe(false);
    p = (await P.updateProduct(a, p.id, { colors: ['Хар', 'Цагаан'] }, { reason: 'Цагаан дахин ирсэн', version: p.version })).product;
    expect(p.variants.every((v) => v.isActive)).toBe(true);
    expect(p.variants.map((v) => v.id).sort()).toEqual(ids.sort());
  });
  it('өнгөгүй → өнгөтэй: үндсэн хувилбар идэвхгүй, шинэ хувилбарууд', async () => {
    const a = await actor(['MARKETING']);
    let p = await P.createProduct(a, { code: 'V2', name: 'Ороолт', price: 1000 });
    p = (await P.updateProduct(a, p.id, { colors: ['Саарал', 'Хар'] }, { reason: 'Өнгө нэмэв', version: p.version })).product;
    expect(p.variants.filter((v) => v.isActive).map((v) => v.code)).toEqual(['V2-САААРАЛ'.replace('САААРАЛ', 'СААРАЛ'), 'V2-ХАР']);
    expect(p.variants.find((v) => v.code === 'V2')!.isActive).toBe(false);
  });
  it('хувилбарт өөр үнэ; гараар идэвхгүй болгосныг тэнхлэг солиход хадгална', async () => {
    const a = await actor(['MARKETING']);
    let p = await P.createProduct(a, { code: 'V3', name: 'Пүүз', price: 1000, sizes: ['38', '45'] });
    const big = p.variants.find((v) => v.size === '45')!;
    const s38 = p.variants.find((v) => v.size === '38')!;
    p = (await P.updateProduct(a, p.id, { variants: [{ id: big.id, priceOverride: 1200 }, { id: s38.id, isActive: false }] }, { reason: 'Том размер үнэтэй', version: p.version })).product;
    expect(p.variants.find((v) => v.id === big.id)!.price).toBe(1200);
    p = (await P.updateProduct(a, p.id, { sizes: ['38', '45', '46'] }, { reason: '46 размер нэмэв', version: p.version })).product;
    expect(p.variants.find((v) => v.id === s38.id)!.isActive).toBe(false);
    expect(p.variants.find((v) => v.size === '46')!.isActive).toBe(true);
  });
  it('бүх хувилбарыг идэвхгүй болгож болохгүй', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'V4', name: 'Бараа', price: 1000 });
    await err(P.updateProduct(a, p.id, { variants: [{ id: p.variants[0]!.id, isActive: false }] }, { reason: R, version: p.version }), 400);
  });
});

describe('төлөв (#25, #27)', () => {
  it('маркетинг солихгүй; ахлах маркетинг солино, тайлбартай; архив жагсаалтаас нуугдана', async () => {
    const mk = await actor(['MARKETING']);
    const ml = await actor(['MARKETING_LEAD']);
    const p = await P.createProduct(mk, { code: 'S1', name: 'Бараа', price: 1000 });
    await err(P.setProductStatus(mk, p.id, { status: 'ARCHIVED', reason: R, version: p.version }), 403);
    await err(P.setProductStatus(ml, p.id, { status: 'ARCHIVED', reason: '', version: p.version }), 400, 'reason_required');
    await P.setProductStatus(ml, p.id, { status: 'ARCHIVED', reason: 'Улирал дууссан', version: p.version });
    expect((await P.listProducts(mk, {})).total).toBe(0);
    expect((await P.listProducts(mk, { status: 'archived' })).total).toBe(1);
    expect(await P.searchVariants(await actor(['OPERATOR']), 'S1')).toHaveLength(0);
  });
});

describe('аудит Б11, Б12: үлдэгдэлтэй бараа / хувилбар', () => {
  async function stockFor(variantId: number, qty: number) {
    const W = await import('@/lib/services/stock/warehouses'); const D = await import('@/lib/services/stock/docs');
    const sa = await actor(['SUPER_ADMIN']);
    const w = await W.createWarehouse(sa, { name: `Агуулах ${seq}` });
    await D.createReceipt(sa, { warehouseId: w.id, lines: [{ variantId, qty }], idemKey: `rc-${seq}-${variantId}-xxxxxxxx` });
  }
  it('#210: үлдэгдлээр эрэмбэлэх — ихээс бага, багаас их (хуудаслалттай)', async () => {
    const mk = await actor(['MARKETING']);
    const a = await P.createProduct(mk, { code: 'SRT1', name: 'Эрэмбэ 1', price: 1000 });
    const b = await P.createProduct(mk, { code: 'SRT2', name: 'Эрэмбэ 2', price: 1000, sizes: ['S', 'M'] });
    await P.createProduct(mk, { code: 'SRT3', name: 'Эрэмбэ 3', price: 1000 });
    await stockFor(a.variants[0]!.id, 5);
    await stockFor(b.variants[0]!.id, 7); await stockFor(b.variants[1]!.id, 4);
    const desc = await P.listProducts(mk, { q: 'SRT', sort: 'stock_desc' });
    expect(desc.total).toBe(3);
    expect(desc.items.map((i) => [i.code, i.stock.total])).toEqual([['SRT2', 11], ['SRT1', 5], ['SRT3', 0]]);
    const asc = await P.listProducts(mk, { q: 'SRT', sort: 'stock_asc' });
    expect(asc.items.map((i) => i.code)).toEqual(['SRT3', 'SRT1', 'SRT2']);
    expect((await P.listProducts(mk, { q: 'SRT', sort: 'stock_asc', page: 2 })).items).toHaveLength(0);
  });
  it('Б11: үлдэгдэлтэй барааг архивлахгүй; үлдэгдэлгүй бол болно', async () => {
    const adm = await actor(['ADMIN']);
    const p = await P.createProduct(adm, { code: 'AR1', name: 'Архив бараа', price: 10000 });
    await stockFor(p.variants[0]!.id, 5);
    await err(P.setProductStatus(adm, p.id, { status: 'ARCHIVED', reason: R, version: p.version }), 409, 'has_stock');
    await err(P.setProductStatus(adm, p.id, { status: 'ARCHIVED', reason: R, version: undefined }), 400, 'version_required');
    // #249: хаана байгааг нэрлэнэ
    await expect(P.setProductStatus(adm, p.id, { status: 'ARCHIVED', reason: R, version: p.version })).rejects.toThrow(/5 ширхэг үлдэгдэлтэй: Агуулах \d+ — 5ш\./);
    await P.setProductStatus(adm, p.id, { status: 'DISCONTINUED', reason: R, version: p.version }); // зогсоох болно
    const q = await P.createProduct(adm, { code: 'AR2', name: 'Үлдэгдэлгүй', price: 10000 });
    expect((await P.setProductStatus(adm, q.id, { status: 'ARCHIVED', reason: R, version: q.version })).status).toBe('ARCHIVED');
  });
  it('#249: нээлттэй захиалгатай бол захиалгын дугаар, төлөвийг нэрлэнэ; өнгөтэй бол өнгөөр', async () => {
    const sa = await actor(['SUPER_ADMIN']); const op = await actor(['OPERATOR']);
    const A = await import('@/lib/services/orders/admin'); const O = await import('@/lib/services/orders/orders'); const U = await import('@/lib/ubdate');
    const p = await P.createProduct(sa, { code: 'AR249', name: 'Захиалгатай', price: 10000, colors: ['Улаан', 'Хар'] });
    const red = p.variants.find((v) => v.color === 'Улаан')!;
    await stockFor(red.id, 3);
    const page = (await A.savePage(sa, { name: 'p249' })).id;
    const { order } = await O.createOrder(op, { phone: '99249001', province: 'Улаанбаатар', district: 'Баянзүрх', khoroo: 13, addressDetail: 'Тест 1-р байр',
      pageId: page, lines: [{ variantId: red.id, qty: 1 }], idemKey: `o249-${seq}-aaaaaaaaaaaa`, deliveryDate: U.ubDay(new Date(), 1) });
    const e = await P.setProductStatus(sa, p.id, { status: 'ARCHIVED', reason: R, version: p.version }).catch((x: Error) => x);
    expect(String((e as Error).message)).toMatch(new RegExp(`3 ширхэг үлдэгдэлтэй: Агуулах \\d+ — Улаан 3ш\\. Захиалга: №${order.number} \\(Шинэ\\)\\.`));
    // өнгө хасах үед ч
    const e2 = await P.updateProduct(sa, p.id, { colors: ['Хар'] }, { reason: R, version: p.version }).catch((x: Error) => x);
    expect(String((e2 as Error).message)).toMatch(new RegExp(`Үлдэгдэл: Агуулах \\d+ — Улаан 3ш\\. Захиалга: №${order.number}`));
  });
  it('#187 олноор архивлах: зөвхөн зогсоосон, үлдэгдэлгүй; «АРХИВ» үгтэй; бусдыг алгасна; түүхэнд бичигдэнэ', async () => {
    const adm = await actor(['ADMIN']); const mk = await actor(['MARKETING']);
    const mkP = async (code: string, status: 'ACTIVE' | 'DISCONTINUED') => {
      const p = await P.createProduct(adm, { code, name: `Бараа ${code}`, price: 10000 });
      if (status === 'DISCONTINUED') await P.setProductStatus(adm, p.id, { status, reason: R, version: p.version });
      return p;
    };
    const a = await mkP('BA1', 'DISCONTINUED'); const b = await mkP('BA2', 'DISCONTINUED');
    const c = await mkP('BA3', 'DISCONTINUED'); await stockFor(c.variants[0]!.id, 3); // үлдэгдэлтэй
    const d = await mkP('BA4', 'ACTIVE'); // идэвхтэй
    expect(await P.archivableCount(adm)).toMatchObject({ archivable: 2, discontinued: 3, word: 'АРХИВ' });
    await err(P.archivableCount(mk), 403);
    await err(P.bulkArchive(mk, { all: true, confirm: 'АРХИВ' }), 403);
    await err(P.bulkArchive(adm, { all: true, confirm: 'архи' }), 400, 'confirm_required');
    await err(P.bulkArchive(adm, { productIds: [], confirm: 'АРХИВ' }), 400);
    // сонгосноор: идэвхтэй, үлдэгдэлтэй нь алгасагдана
    expect(await P.bulkArchive(adm, { productIds: [a.id, c.id, d.id], confirm: 'архив' })).toEqual({ archived: 1, skipped: 2 });
    const st = async (id: number) => (await db.product.findUniqueOrThrow({ where: { id } })).status;
    expect([await st(a.id), await st(c.id), await st(d.id)]).toEqual(['ARCHIVED', 'DISCONTINUED', 'ACTIVE']);
    // бүгдийг: үлдсэн нэг үлдэгдэлгүй зогсоосон
    expect(await P.bulkArchive(adm, { all: true, confirm: 'АРХИВ' })).toEqual({ archived: 1, skipped: 0 });
    expect([await st(b.id), await st(c.id)]).toEqual(['ARCHIVED', 'DISCONTINUED']);
    expect(await db.auditLog.count({ where: { action: 'product.status', entityId: { in: [String(a.id), String(b.id)] }, details: { path: ['bulk'], equals: true } } })).toBe(2);
    expect(await P.archivableCount(adm)).toMatchObject({ archivable: 0, discontinued: 1 });
    // архиваас сэргээж болно
    const bb = await db.product.findUniqueOrThrow({ where: { id: b.id } });
    expect((await P.setProductStatus(adm, b.id, { status: 'DISCONTINUED', reason: R, version: bb.version })).status).toBe('DISCONTINUED');
  });
  it('Б13: Excel — өнгө / хэмжээ бүрээр, үлдэгдэлтэй; өртөг зөвхөн СА / Админд', async () => {
    const adm = await actor(['ADMIN']); const mk = await actor(['MARKETING']);
    const p = await P.createProduct(adm, { code: 'EX1', name: 'Цамц', price: 20000, colors: ['Хар', 'Цагаан'], sizes: ['M'] });
    await stockFor(p.variants[0]!.id, 7);
    const e = await P.exportRows(adm);
    const row = e.rows.find((r) => r.code === 'EX1')!;
    expect(row.variants).toHaveLength(2);
    expect(e.stock.get(p.variants[0]!.id)).toEqual({ total: 7, available: 7 });
    expect(e.showCost).toBe(true);
    expect((await P.exportRows(mk)).showCost).toBe(false);
  });
  it('Б12: үлдэгдэлтэй өнгийг хасахгүй; «нэр солих»-оор үлдэгдэл, хувилбар хэвээр шинэ нэртэй', async () => {
    const adm = await actor(['ADMIN']);
    const p = await P.createProduct(adm, { code: 'NR1', name: 'Цамц', price: 20000, colors: ['Хар', 'Цагаан'] });
    const black = p.variants.find((v) => v.color === 'Хар')!;
    await stockFor(black.id, 5);
    await err(P.updateProduct(adm, p.id, { colors: ['Цагаан', 'Хар өнгө'] }, { reason: R, version: p.version }), 409, 'variant_has_stock');
    const r = await P.updateProduct(adm, p.id, { colors: ['Цагаан', 'Хар өнгө'], renames: [{ axis: 'color', from: 'Хар', to: 'Хар өнгө' }] }, { reason: R, version: p.version });
    const v = r.product.variants.find((x) => x.id === black.id)!;
    expect([v.color, v.isActive]).toEqual(['Хар өнгө', true]);
    expect(r.product.variants).toHaveLength(2); // шинэ хоосон хувилбар үүсээгүй
    const bal = await db.stockBalance.aggregate({ where: { variantId: black.id }, _sum: { qty: true } });
    expect(bal._sum.qty).toBe(5);
    // үлдэгдэлгүй өнгийг хасвал хуучин шиг идэвхгүй болно
    const r2 = await P.updateProduct(adm, p.id, { colors: ['Хар өнгө'] }, { reason: R, version: r.product.version });
    expect(r2.product.variants.find((x) => x.color === 'Цагаан')?.isActive).toBe(false);
  });
  it('#246: өнгөний нэрийг шууд засах — 2 өнгийг нэг дор, үлдэгдэл, код, байрлал хэвээр', async () => {
    const adm = await actor(['ADMIN']);
    const p = await P.createProduct(adm, { code: 'NR246', name: 'Сав', price: 11000, colors: ['Шаргал бор', 'Цайвар ягаан', 'Хүрэн бор'] });
    for (const v of p.variants) await stockFor(v.id, 3);
    const r = await P.updateProduct(adm, p.id, { name: 'Сав шинэ', colors: ['Шаргал', 'Цайвар ягаан', 'Хүрэн'], renames: [{ axis: 'color', from: 'Шаргал бор', to: 'Шаргал' }, { axis: 'color', from: 'Хүрэн бор', to: 'Хүрэн' }] }, { reason: R, version: p.version });
    expect(r.product.name).toBe('Сав шинэ');
    expect(r.product.variants.map((v) => [v.id, v.color, v.code, v.isActive])).toEqual([
      [p.variants[0]!.id, 'Шаргал', 'NR246-ШАРГАЛ', true], [p.variants[1]!.id, 'Цайвар ягаан', 'NR246-ЦАЙВАР_ЯГААН', true], [p.variants[2]!.id, 'Хүрэн', 'NR246-ХҮРЭН', true]]);
    const bal = await db.stockBalance.groupBy({ by: ['variantId'], where: { variantId: { in: p.variants.map((v) => v.id) } }, _sum: { qty: true } });
    expect(bal.map((b) => b._sum.qty)).toEqual([3, 3, 3]);
  });
});

describe('хайлт (Модуль 3-т)', () => {
  it('оператор хайна, үр дүнд өртөг байхгүй, хувилбарын үнэ зөв', async () => {
    const adm = await actor(['ADMIN']);
    const p = await P.createProduct(adm, { code: '0887', name: 'Цагаан пүүз', price: 195000, costPrice: 100000, sizes: ['38', '45'] });
    await P.updateProduct(adm, p.id, { variants: [{ id: p.variants[1]!.id, priceOverride: 205000 }] }, { reason: R, version: p.version });
    const op = await actor(['OPERATOR']);
    const r = await P.searchVariants(op, 'пүүз');
    expect(r.map((x) => [x.variantCode, x.price])).toEqual([['0887-38', 195000], ['0887-45', 205000]]);
    expect(JSON.stringify(r)).not.toMatch(/cost|100000/);
    // Модуль 5 (#74): жолооч нэмэлт бараа хайна; нягтлан (бараа, захиалга, жолоочийн хуудасгүй) хайхгүй
    expect((await P.searchVariants(await actor(['DRIVER']), 'пүүз')).length).toBe(2);
    await err(P.searchVariants(await actor(['ACCOUNTING']), 'пүүз'), 403);
  });
  it('ганц өнгө, ганц хэмжээтэй бараа энгийн бараа шиг нэг мөр (#34)', async () => {
    const mk = await actor(['MARKETING']);
    await P.createProduct(mk, { code: 'JC1', name: 'Жигнүүрийн цаас', price: 5000, colors: ['Улаан'], sizes: ['38см'] });
    await P.createProduct(mk, { code: 'JC2', name: 'Жигнүүрийн цаас олон', price: 5000, sizes: ['28см', '32см'] });
    await P.createProduct(mk, { code: 'JC3', name: 'Энгийн', price: 5000 });
    const items = (await P.listProducts(mk, {})).items;
    const one = items.find((i) => i.code === 'JC1')!;
    expect(one).toMatchObject({ hasVariants: false, attrs: 'Улаан · 38см', variants: [] });
    const many = items.find((i) => i.code === 'JC2')!;
    expect(many.hasVariants).toBe(true);
    expect(many.variants.map((v) => v.label)).toEqual(['28см', '32см']);
    expect(items.find((i) => i.code === 'JC3')).toMatchObject({ hasVariants: false, attrs: null, variants: [] });
    const r = await P.searchVariants(await actor(['OPERATOR']), 'Жигнүүр');
    expect(r.find((x) => x.productCode === 'JC1')!.fullName).toBe('Жигнүүрийн цаас · Улаан · 38см');
    expect(r.filter((x) => x.productCode === 'JC1')).toHaveLength(1);
  });
});

describe('ангилал, улирал', () => {
  it('ахлах маркетинг удирдана, маркетинг удирдахгүй; олноор оноохдоо тайлбар', async () => {
    const ml = await actor(['MARKETING_LEAD']);
    const mk = await actor(['MARKETING']);
    await err(C.createCatalogItem(mk, 'categories', { name: 'Гутал' }), 403);
    const cat = await C.createCatalogItem(ml, 'categories', { name: 'Гутал', color: 'orange' });
    await err(C.createCatalogItem(ml, 'categories', { name: 'Гутал' }), 409);
    const a = await P.createProduct(mk, { code: 'K1', name: 'Пүүз 1', price: 1000 });
    const b = await P.createProduct(mk, { code: 'K2', name: 'Пүүз 2', price: 1000 });
    await err(P.bulkAssignCategory(mk, { productIds: [a.id, b.id], categoryId: cat.id, reason: '' }), 400, 'reason_required');
    const r = await P.bulkAssignCategory(mk, { productIds: [a.id, b.id], categoryId: cat.id, reason: 'Гутлууд ангилав' });
    expect(r.changed).toBe(2);
    expect((await P.listProducts(mk, { categoryId: cat.id })).total).toBe(2);
    const list = await C.listCatalog(mk, 'categories');
    expect(list[0]).toMatchObject({ name: 'Гутал', productCount: 2 });
  });
});

describe('зураг', () => {
  it('3 хэмжээ үүснэ, анхны нь үндсэн, тайлбар заавал', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'I1', name: 'Бараа', price: 1000, colors: ['Хар'] });
    await err(I.addProductImage(a, p.id, await png(), { reason: '' }), 400, 'reason_required');
    const img = await I.addProductImage(a, p.id, await png(), { reason: 'Зураг нэмэв', color: 'Хар' });
    expect(img.isMain).toBe(true);
    for (const s of ['sm', 'md', 'lg']) expect(existsSync(path.join(UPLOAD_DIR, img[s as 'sm'].replace('/media/', '')))).toBe(true);
    const meta = await sharp(path.join(UPLOAD_DIR, img.sm.replace('/media/', ''))).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(320);
  });
  it('буруу файл, байхгүй өнгө, 9 дэх зураг татгалзана', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'I2', name: 'Бараа', price: 1000 });
    await err(I.addProductImage(a, p.id, Buffer.from('энэ зураг биш'), { reason: 'Зураг нэмэв' }), 400, 'image_invalid');
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } }).gif().toBuffer();
    await err(I.addProductImage(a, p.id, gif, { reason: 'Зураг нэмэв' }), 400, 'image_type');
    await err(I.addProductImage(a, p.id, await png(), { reason: 'Зураг нэмэв', color: 'Ягаан' }), 400);
    const small = await png(50, 50);
    for (let i = 0; i < 8; i++) await I.addProductImage(a, p.id, small, { reason: 'Зураг нэмэв' });
    await err(I.addProductImage(a, p.id, small, { reason: 'Зураг нэмэв' }), 400, 'too_many_images');
  });
  it('өнгө тус бүрд 8 зураг (#32); дараалал зөвхөн ижил өнгийн дотор солигдоно', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'I4', name: 'Бараа', price: 1000, colors: ['Хар', 'Цагаан'] });
    const small = await png(40, 40);
    for (let i = 0; i < 8; i++) await I.addProductImage(a, p.id, small, { reason: 'Зураг нэмэв' });
    for (let i = 0; i < 8; i++) await I.addProductImage(a, p.id, small, { reason: 'Хар зураг', color: 'Хар' });
    await err(I.addProductImage(a, p.id, small, { reason: 'Хар зураг', color: 'Хар' }), 400, 'too_many_images');
    const w1 = await I.addProductImage(a, p.id, small, { reason: 'Цагаан зураг', color: 'Цагаан' });
    const w2 = await I.addProductImage(a, p.id, small, { reason: 'Цагаан зураг', color: 'Цагаан' });
    // Дүүрсэн өнгө рүү зураг шилжүүлэхгүй
    await err(I.updateProductImage(a, w1.id, { color: 'Хар', reason: 'Өнгө солих' }), 400, 'too_many_images');
    // w2-г урагшлуулахад Цагаан бүлэг дотор w1-тэй байр солино (өөр өнгийнхтэй биш)
    await I.updateProductImage(a, w2.id, { move: 'up', reason: 'Дараалал солив' });
    const white = (await P.getProduct(a, p.id)).images.filter((i) => i.color === 'Цагаан').map((i) => i.id);
    expect(white).toEqual([w2.id, w1.id]);
    expect((await P.getProduct(a, p.id)).images).toHaveLength(18);
  });
  it('үндсэн зураг хасвал дараагийнх нь үндсэн болно; давтан хасахад 404/409', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'I3', name: 'Бараа', price: 1000 });
    const one = await I.addProductImage(a, p.id, await png(60, 60), { reason: 'Зураг нэмэв' });
    const two = await I.addProductImage(a, p.id, await png(60, 60), { reason: 'Зураг нэмэв' });
    await I.deleteProductImage(a, one.id, 'Чанар муу зураг');
    const full = await P.getProduct(a, p.id);
    expect(full.images).toHaveLength(1);
    expect(full.images[0]).toMatchObject({ id: two.id, isMain: true });
    await err(I.deleteProductImage(a, one.id, 'Чанар муу зураг'), 404);
  });
});

describe('засварын түүх хуудас (#29)', () => {
  it('чухал шүүлт, шалгах: өөрийнхийгөө шалгахгүй, давтан дарахад нэг бичлэг, маркетинг шалгахгүй', async () => {
    const mk = await actor(['MARKETING']);
    const ml = await actor(['MARKETING_LEAD']);
    const p = await P.createProduct(mk, { code: 'H1', name: 'Бараа', price: 1000 });
    const r1 = await P.updateProduct(mk, p.id, { name: 'Нэр засав' }, { reason: 'Үсгийн алдаа', version: p.version });
    await P.updateProduct(mk, p.id, { price: 900 }, { reason: 'Хямдрал', version: r1.product.version });
    const all = await H.listProductHistory(ml, {});
    expect(all.items).toHaveLength(3);
    const imp = await H.listProductHistory(ml, { important: true });
    expect(imp.items).toHaveLength(1);
    expect(await H.unreviewedCount(ml, { fresh: true })).toBe(2);
    const id = imp.items[0]!.id;
    await err(H.reviewProductEdit(mk, id), 403);
    await H.reviewProductEdit(ml, id);
    await H.reviewProductEdit(ml, id);
    expect(await db.auditReview.count()).toBe(1);
    expect(await H.unreviewedCount(ml, { fresh: true })).toBe(1);
    const un = await H.listProductHistory(ml, { unreviewed: true });
    expect(un.items.map((i) => i.id)).not.toContain(id);
    // #124-10: шүүлтүүрийн үр дүн ба тоо = цэсний тоо; шалгасныг түүхэнд бичнэ, «Барааны засвар»-т шинэ мөр нэмэхгүй
    expect([un.total, un.items.length, un.items.every((i) => i.review === null)]).toEqual([1, 1, true]);
    expect((await H.listProductHistory(ml, { unreviewed: true, important: true })).total).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'product.edit_reviewed', entityType: 'AuditReview' } })).toBe(1);
    expect((await H.listProductHistory(ml, {})).total).toBe(3);
    const own = await P.updateProduct(ml, p.id, { name: 'Ахлагч засав' }, { reason: 'Ахлагчийн засвар', version: (await P.getProduct(ml, p.id)).version });
    expect(own.changed).toBe(true);
    const mine = (await H.listProductHistory(ml, { actorId: ml.id })).items[0]!;
    await err(H.reviewProductEdit(ml, mine.id), 403);
  });
  it('Супер админ өөрийн засварыг шалгаж болно; «Бүгдийг шалгасан» зөвхөн Супер админ', async () => {
    const sa = await actor(['SUPER_ADMIN']);
    const adm = await actor(['ADMIN']);
    const ml = await actor(['MARKETING_LEAD']);
    const p = await P.createProduct(sa, { code: 'SA1', name: 'Бараа', price: 1000 });
    const r1 = await P.updateProduct(sa, p.id, { name: 'СА засав' }, { reason: 'Нэр тодруулав', version: p.version });
    const mine = (await H.listProductHistory(sa, { actorId: sa.id, unreviewed: true })).items[0]!;
    await H.reviewProductEdit(sa, mine.id);
    expect(await H.unreviewedCount(sa, { fresh: true })).toBe(0);
    // Админ өөрийнхөө засварыг шалгахгүй хэвээр
    const r2 = await P.updateProduct(adm, p.id, { price: 900 }, { reason: 'Үнэ буулгав', version: r1.product.version });
    const admOwn = (await H.listProductHistory(adm, { actorId: adm.id })).items[0]!;
    await err(H.reviewProductEdit(adm, admOwn.id), 403);
    await P.updateProduct(ml, p.id, { name: 'ML засав' }, { reason: 'Ахлагч засав', version: r2.product.version });
    expect(await H.unreviewedCount(sa, { fresh: true })).toBe(2);
    await err(H.reviewAllProductEdits(adm), 403);
    await err(H.reviewAllProductEdits(ml), 403);
    expect(await H.reviewAllProductEdits(sa)).toEqual({ count: 2 });
    expect(await H.unreviewedCount(sa, { fresh: true })).toBe(0);
    expect(await H.reviewAllProductEdits(sa)).toEqual({ count: 0 });
    expect(await db.auditLog.count({ where: { action: 'product.review_all' } })).toBe(1);
    // «Бүгдийг шалгасан» үйлдэл барааны засварын жагсаалтад холилдохгүй
    expect((await H.listProductHistory(sa, {})).items.every((i) => i.action !== 'product.review_all')).toBe(true);
  });
  it('өртөг: СА/А тайлбаргүй засна, шалгах жагсаалтад орохгүй; өөр талбартай бол тайлбар заавал (#32)', async () => {
    const adm = await actor(['ADMIN']);
    const ml = await actor(['MARKETING_LEAD']);
    const p = await P.createProduct(adm, { code: 'CO1', name: 'Бараа', price: 1000, costPrice: 400 });
    const r = await P.updateProduct(adm, p.id, { costPrice: 450 }, { reason: undefined, version: p.version });
    expect(r.changed).toBe(true);
    expect(r.product.costPrice).toBe(450);
    const row = await db.auditLog.findFirstOrThrow({ where: { entityId: String(p.id) }, orderBy: { id: 'desc' } });
    expect(row.action).toBe('product.cost');
    expect(row.tags).toContain('cost');
    expect(await H.unreviewedCount(ml, { fresh: true })).toBe(0);
    const hist = await H.listProductHistory(ml, { productId: p.id });
    const costRow = hist.items.find((i) => i.action === 'product.cost')!;
    expect(costRow.reviewable).toBe(false);
    expect(JSON.stringify(costRow.details)).not.toContain('450');
    await err(H.reviewProductEdit(ml, costRow.id), 400);
    await err(P.updateProduct(adm, p.id, { costPrice: 500, name: 'Шинэ нэр' }, { reason: '', version: r.product.version }), 400, 'reason_required');
  });
  it('харах эрх: агуулах, торгууль харна; оператор харахгүй', async () => {
    await H.listProductHistory(await actor(['WAREHOUSE']), {});
    await H.listProductHistory(await actor(['PENALTY_OFFICER']), {});
    await err(H.listProductHistory(await actor(['OPERATOR']), {}), 403);
  });
});

describe('эвдэрхий зураг', () => {
  it('толгой нь зөв, дотор нь эвдэрсэн PNG → 400 image_invalid (500 биш)', async () => {
    const a = await actor(['MARKETING']);
    const p = await P.createProduct(a, { code: 'BROKEN', name: 'Бараа', price: 1000 });
    const good = await png(300, 300);
    const corrupt = Buffer.concat([good.subarray(0, 60), Buffer.alloc(200, 7)]);
    await err(I.addProductImage(a, p.id, corrupt, { reason: 'Зураг нэмэв' }), 400, 'image_invalid');
  });
});

describe('#238 Бараа: «💤 Бүүстгүй» таб, Татах самбарын линк', () => {
  beforeEach(async () => { await resetDb(db as never); });
  it('бүүст 0 идэвхтэй бараа үлдэгдэл ихээс бага; линк = сүүлд засварласан линктэй карт (http(s) л); маркетинг харна', async () => {
    const sa = await actor(['SUPER_ADMIN']); const mk = await actor(['MARKETING']);
    const W = await import('@/lib/services/stock/warehouses'); const D = await import('@/lib/services/stock/docs');
    const B = await import('@/lib/services/board'); const OF = await import('@/lib/services/outflow');
    const { randomUUID } = await import('node:crypto');
    const a = await P.createProduct(sa, { code: 'UB-A', name: 'Бага үлдэгдэл', price: 1000 });
    const b = await P.createProduct(sa, { code: 'UB-B', name: 'Их үлдэгдэл', price: 1000 });
    const c = await P.createProduct(sa, { code: 'UB-C', name: 'Бүүсттэй', price: 1000 });
    const d = await P.createProduct(sa, { code: 'UB-D', name: 'Зогсоосон', price: 1000 });
    await db.product.update({ where: { id: d.id }, data: { status: 'DISCONTINUED' } });
    const wh = (await W.createWarehouse(sa, { name: 'Төв' })).id;
    await D.createReceipt(sa, { warehouseId: wh, lines: [{ variantId: a.variants[0]!.id, qty: 5 }, { variantId: b.variants[0]!.id, qty: 50 }, { variantId: c.variants[0]!.id, qty: 99 }], idemKey: randomUUID() });
    await OF.saveBoost(sa, { productId: c.id, zones: 1 });
    await OF.saveBoost(sa, { productId: a.id, zones: 0 }); // бүүст унтарсан → бүүстгүй
    const ub = await P.listProducts(mk, { status: 'unboosted' });
    expect(ub.items.map((x) => x.code)).toEqual(['UB-B', 'UB-A']);
    expect((await P.listProducts(mk, { status: 'unboosted', q: 'бага' })).items.map((x) => x.code)).toEqual(['UB-A']);

    // линк: Татах самбарын картаас (сүүлд засварласан, линктэй); javascript: гэх мэт хасагдана
    const bid = (await B.boardsFor(sa)).boards.find((x) => x.kind === 'company')!.id;
    const col = (await B.addColumn(sa, { boardId: bid, name: 'Татах' })).id;
    const mk1 = (over: Record<string, unknown>) => db.boardCard.create({ data: { boardId: bid, columnId: col, position: 1, createdByName: 'x', productId: b.id, ...over } });
    await mk1({ links: ['https://old.example.com/1'], updatedAt: new Date(Date.now() - 86_400_000) });
    await mk1({ links: ['https://detail.1688.com/offer/9.html', 'javascript:alert(1)', 'https://item.taobao.com/x'], archivedAt: new Date() });
    await mk1({ links: [], link: '' }); // линкгүй шинэ карт — тооцохгүй
    await db.boardCard.create({ data: { boardId: bid, columnId: col, position: 2, createdByName: 'x', productId: a.id, link: 'https://shop.example.mn/a' } });
    const r = await P.listProducts(mk, { status: 'unboosted' });
    expect(r.items.map((x) => [x.code, x.links])).toEqual([
      ['UB-B', ['https://detail.1688.com/offer/9.html', 'https://item.taobao.com/x']],
      ['UB-A', ['https://shop.example.mn/a']],
    ]);
    expect((await P.listProducts(sa, { q: 'UB-C' })).items[0]!.links).toEqual([]);
  });
});

describe('#240 Бараа: бүүстээр шүүх (0 / 1 / 2 / 3+ / огт бүүстлээгүй)', () => {
  beforeEach(async () => { await resetDb(db as never); });
  it('1 Active кампанит = 1 бүүст; «огт бүүстлээгүй» = орлогоос хойш захиалгагүй (цуцалсан ч тооцно), бүүст 0, орлогогүй бол орохгүй', async () => {
    const sa = await actor(['SUPER_ADMIN']); const op = await actor(['OPERATOR']);
    const W = await import('@/lib/services/stock/warehouses'); const D = await import('@/lib/services/stock/docs');
    const OF = await import('@/lib/services/outflow'); const O = await import('@/lib/services/orders/orders'); const A = await import('@/lib/services/orders/admin');
    const U = await import('@/lib/ubdate');
    const { randomUUID } = await import('node:crypto');
    const mkP = async (code: string) => P.createProduct(sa, { code, name: code, price: 1000 });
    const [z0, z1, z2, z3, z5, nv, sold, canc, norec, pre] = await Promise.all(['Z0', 'Z1', 'Z2', 'Z3', 'Z5', 'NV', 'SOLD', 'CANC', 'NOREC', 'PRE'].map(mkP));
    for (const [p, n] of [[z1, 1], [z2, 2], [z3, 3], [z5, 5]] as const) await OF.saveBoost(sa, { productId: p.id, zones: n });
    const codes = async (boost: 'none' | '1' | '2' | '3' | 'never') => (await P.listProducts(sa, { boost, q: '' })).items.map((x) => x.code).sort();
    expect(await codes('1')).toEqual(['Z1']);
    expect(await codes('2')).toEqual(['Z2']);
    expect(await codes('3')).toEqual(['Z3', 'Z5']);
    expect((await P.listProducts(sa, { q: 'Z5' })).items[0]!.boost).toBe(5);

    // орлого: «PRE»-д орлогын өмнө захиалга (тооцохгүй), SOLD/CANC-д орлогын дараа
    const page = (await A.savePage(sa, { name: 'p240' })).id;
    let ph = 0;
    const order = async (variantId: number) => (await O.createOrder(op, { phone: String(99240000 + ++ph), province: 'Улаанбаатар', district: 'Баянзүрх', khoroo: 13, addressDetail: 'Тест', pageId: page, lines: [{ variantId, qty: 1 }], idemKey: randomUUID(), deliveryDate: U.ubDay(new Date(), 1) })).order.id;
    const wh = (await W.createWarehouse(sa, { name: 'Төв' })).id;
    const preOrder = await order(pre.variants[0]!.id).catch(() => null); // үлдэгдэлгүй бол захиалга үүсэхгүй байж болно
    if (preOrder) await db.order.update({ where: { id: preOrder }, data: { createdAt: new Date(Date.now() - 86_400_000) } });
    await D.createReceipt(sa, { warehouseId: wh, lines: [z0, z1, nv, sold, canc, pre].map((p) => ({ variantId: p.variants[0]!.id, qty: 10 })), idemKey: randomUUID() });
    await order(sold.variants[0]!.id);
    const c = await order(canc.variants[0]!.id);
    await db.order.update({ where: { id: c }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    await P.neverSoldIds(true);
    expect(await codes('never')).toEqual(['NV', 'PRE', 'Z0']); // Z1 бүүсттэй, NOREC орлогогүй
    expect(await codes('none')).toEqual(['CANC', 'NOREC', 'NV', 'PRE', 'SOLD', 'Z0']);
    void norec;
  });
});

describe('#241 Ангилал устгах, мөрөөс ангилах, барааны линк (Бараа ↔ Trello)', () => {
  beforeEach(async () => { await resetDb(db as never); });
  it('ангилал устгахад бараа ангилалгүй (version +1); зөвхөн СА; мөрөөс ангилах зөвхөн СА', async () => {
    const sa = await actor(['SUPER_ADMIN']); const adm = await actor(['ADMIN']);
    const cat = await C.createCatalogItem(sa, 'categories', { name: 'Цүнх' });
    const p = await P.createProduct(sa, { code: 'CT-1', name: 'Цүнх 1', price: 1000, categoryId: cat.id });
    const v0 = (await P.getProduct(sa, p.id)).version;
    await err(C.deleteCategory(adm, cat.id), 403);
    expect(await C.deleteCategory(sa, cat.id)).toEqual({ ok: true, products: 1 });
    const after = await P.getProduct(sa, p.id);
    expect([after.category, after.version]).toEqual([null, v0 + 1]);
    expect(await db.category.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'category.deleted' } })).toBe(1);
    // хуучин цонхоор хадгалахад «өөр хүн засчихсан»
    await err(P.updateProduct(sa, p.id, { name: 'x1' }, { reason: 'тест засвар', version: v0 }), 409, 'stale');
    await err(C.deleteCategory(sa, 99999), 404);

    const cat2 = await C.createCatalogItem(sa, 'categories', { name: 'Гутал' });
    await err(P.quickCategory(adm, p.id, { categoryId: cat2.id }), 403);
    expect((await P.quickCategory(sa, p.id, { categoryId: cat2.id })).category?.name).toBe('Гутал');
    expect((await P.getProduct(sa, p.id)).category?.name).toBe('Гутал');
    await P.quickCategory(sa, p.id, { categoryId: null });
    expect((await P.getProduct(sa, p.id)).category).toBeNull();
  });

  it('линк: Бараа хуудсанд бичвэл Trello картад; Trello-д бичвэл бараанд; хоосон бол сүүлийн картынх; ERP бараагүй карт өөрийнхөөрөө', async () => {
    const sa = await actor(['SUPER_ADMIN']);
    const B = await import('@/lib/services/board');
    const p = await P.createProduct(sa, { code: 'LK-1', name: 'Линктэй', price: 1000 });
    const bid = (await B.boardsFor(sa)).boards.find((x) => x.kind === 'company')!.id;
    const col = (await B.addColumn(sa, { boardId: bid, name: 'Татах' })).id;
    // хуучин карт (линк зөвхөн картад) → бараа хуудсанд fallback
    const old = await db.boardCard.create({ data: { boardId: bid, columnId: col, position: 1, createdByName: 'x', title: 'Хуучин карт', productId: p.id, links: ['https://old.1688.com/a'] } });
    expect((await P.listProducts(sa, { q: 'LK-1' })).items[0]!.links).toEqual(['https://old.1688.com/a']);
    expect((await P.getProduct(sa, p.id)).links).toEqual(['https://old.1688.com/a']);
    // Бараа хуудсанд бичих → бараа, картад
    const v = (await P.getProduct(sa, p.id)).version;
    await P.updateProduct(sa, p.id, { links: ['https://detail.1688.com/x', 'https://item.taobao.com/y'] }, { reason: 'линк нэмэв', version: v });
    expect((await P.listProducts(sa, { q: 'LK-1' })).items[0]!.links).toEqual(['https://detail.1688.com/x', 'https://item.taobao.com/y']);
    expect((await B.cardDetail(sa, old.id)).card.links).toEqual(['https://detail.1688.com/x', 'https://item.taobao.com/y']);
    expect((await B.getBoard(sa, bid)).columns[0]!.cards[0]!.links).toEqual(['https://detail.1688.com/x', 'https://item.taobao.com/y']);
    await err(P.updateProduct(sa, p.id, { links: ['javascript:alert(1)'] }, { reason: 'муу линк', version: v + 1 }), 400);
    // Trello-д бичих → бараанд (version +1, засварын түүх)
    await B.updateCard(sa, old.id, { links: ['https://new.1688.com/z'] });
    expect((await P.getProduct(sa, p.id)).links).toEqual(['https://new.1688.com/z']);
    const au = await db.auditLog.findMany({ where: { action: 'product.updated', entityId: String(p.id) }, select: { details: true } });
    expect(au.filter((x) => !!((x.details as { changes?: Record<string, unknown> }).changes?.links)).length).toBe(2);
    // шинэ карт нэмэхэд барааны линк харагдана
    const c2 = await B.addCard(sa, { columnId: col, productId: p.id });
    expect((await B.cardDetail(sa, c2.id)).card.links).toEqual(['https://new.1688.com/z']);
    // ERP бараагүй карт
    const free = await B.addCard(sa, { columnId: col, title: 'Гар карт', links: ['https://x.com/1'] });
    expect((await B.cardDetail(sa, free.id)).card.links).toEqual(['https://x.com/1']);
    expect((await P.getProduct(sa, p.id)).links).toEqual(['https://new.1688.com/z']);
  });
});
