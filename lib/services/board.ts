import { Prisma } from '@prisma/client';
import type { Role } from '@prisma/client';
import { db } from '../db';
import { writeAudit } from '../audit';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { canEdit, canOperateStock } from '../permissions';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { UPLOAD_DIR, boardMediaUrl, mediaUrl, saveBoardImage } from '../storage';
import { createProduct } from './products';
import { addProductImage } from './product-images';
import { cancelReorderOf, createReorder, stockBrief, type StockBrief } from './outflow';
import { getBrand, brandText } from './brand';
import { createReceipt } from './stock/docs';
import type { UserActor } from './users';

/**
 * #229 (эзэн): «Бараа татах самбар» — Trello шиг багана, карт, хулганаар чирж зөөнө, Ctrl+V зураг.
 *  - Компанийн самбар (key 'company'): Супер админ + Бараа захиалгын ажилтан засна, үнэ харна.
 *  - Нийлүүлэгч бүрийн самбар ('shop:<id>'): нийлүүлэгч өөрийнхөө самбарыг засна, өөрийн үнийг харна.
 *  - Супер админ бүх самбарыг тус тусад нь харж засна.
 *  - Админ, Агуулах: бүх самбарыг харна (үнэгүй), «📥 Агуулахын орлого» үүсгэнэ.
 *  - #229b/c: багана бүрийг Супер админ сонгосон хүмүүст л харуулна (компани + нийлүүлэгчийн самбар).
 *  - Маркетинг: зөвхөн «Бүх бараа» — тэдэнд сонгогдсон баганууд, багана тус бүрээрээ, үнэгүй, зөвхөн харна.
 *  - #229c: картын огноо (datedAt ?? createdAt); «огноо шинэчлэх» баганад орход тухайн өдрөөр. «⧉ Copy».
 *  - #229d: карт ↔ ERP бараа (код/нэрээр хайж), нөөц карт дээр (үнэ харах эрхтэнд), «🚚 Захиалсан» багана, 5 хүртэл линк.
 *  - #229e: ERP бараа сонгоход өмнөх картаас бүгд дагана; цоо шинэ барааг орлогын үед ERP-д бүртгэнэ (картын зураг → барааны зураг).
 *  Үнэ (price), карго (cargo) — сервер талаас хасаж өгнө.
 *  Карт устахгүй: «Архивлах» (нуух) → «Архив»-аас сэргээнэ.
 */

type Tx = Prisma.TransactionClient;
const has = (roles: Role[], list: Role[]) => roles.some((r) => list.includes(r));
const SA: Role[] = ['SUPER_ADMIN'];
const MARKETING: Role[] = ['MARKETING', 'MARKETING_LEAD'];
export const CARDS_PAGE = 50;
const MAX_IMAGES = 20;
const MAX_LINKS = 5;

interface BoardRef { id: number; key: string; shopId: number | null }

async function myShopId(actor: UserActor): Promise<number | null> {
  if (!actor.roles.includes('SUPPLIER')) return null;
  const s = await db.supplierShop.findFirst({ where: { userId: actor.id, isActive: true }, select: { id: true } });
  return s?.id ?? null;
}

/** Баганад сонгож болох хүмүүс (самбар хуудас нээх эрхтэй роль). Супер админ үргэлж бүгдийг харна */
const VIEWER_ROLES: Role[] = ['PURCHASER', 'MARKETING', 'MARKETING_LEAD', 'WAREHOUSE', 'ADMIN'];

interface Rights { view: boolean; edit: boolean; price: boolean; receipt: boolean; columns: boolean; cols: Set<number> | null }

/** Маркетинг (бусад самбар ашигладаг үүрэггүй): зөвхөн «Бүх бараа» харна, засахгүй */
const marketingOnly = (r: Role[]) => has(r, MARKETING) && !has(r, ['SUPER_ADMIN', 'PURCHASER', 'SUPPLIER', 'WAREHOUSE', 'ADMIN']);

/** Энэ самбарт энэ хэрэглэгчид сонгогдсон баганууд */
async function myColumns(actor: UserActor, boardId: number) {
  const v = await db.boardColumnViewer.findMany({ where: { userId: actor.id, column: { boardId, archivedAt: null } }, select: { columnId: true } });
  return new Set(v.map((x) => x.columnId));
}

/**
 * Энэ хэрэглэгч энэ самбарт юу хийж чадах вэ.
 * Компанийн самбар (#229b, эзэн): Супер админ бүгдийг; бусад нь зөвхөн тэдэнд сонгогдсон баганыг харж, засна (cols).
 * Багана нэмэх/засах/хүн сонгох — Супер админ. Үнэ — Супер админ, бараа захиалгын ажилтан.
 * Нийлүүлэгчийн самбар: нийлүүлэгч өөрийнхөө, Супер админ засна; Админ, Агуулах харна.
 */
async function rights(actor: UserActor, b: BoardRef): Promise<Rights> {
  const r = actor.roles;
  if (b.key === 'company') {
    if (has(r, SA)) return { view: true, edit: true, price: true, receipt: canOperateStock(r), columns: true, cols: null };
    const cols = await myColumns(actor, b.id);
    const view = cols.size > 0;
    return { view, edit: view && !marketingOnly(r), price: view && r.includes('PURCHASER'), receipt: view && canOperateStock(r), columns: false, cols };
  }
  const shop = b.shopId !== null ? await myShopId(actor) : null;
  const own = b.shopId !== null && shop === b.shopId;
  if (has(r, SA) || own) return { view: true, edit: true, price: true, receipt: canOperateStock(r), columns: true, cols: null };
  // #229c (эзэн): нийлүүлэгчийн самбарыг бусад нь зөвхөн тэдэнд сонгогдсон баганаар, харах төдий
  const cols = await myColumns(actor, b.id);
  const view = cols.size > 0;
  return { view, edit: false, price: false, receipt: view && canOperateStock(r), columns: false, cols };
}
const colOk = (x: Rights, columnId: number) => x.cols === null || x.cols.has(columnId);
/** Клиентэд: cols (Set) биш */
const pub = (x: Rights) => ({ view: x.view, edit: x.edit, price: x.price, receipt: x.receipt, columns: x.columns });

async function boardOf(boardId: number): Promise<BoardRef> {
  const b = await db.board.findUnique({ where: { id: boardId }, select: { id: true, key: true, shopId: true } });
  if (!b) throw notFound('Самбар олдсонгүй');
  return b;
}

async function need(actor: UserActor, b: BoardRef, what: 'view' | 'edit' | 'columns') {
  const x = await rights(actor, b);
  if (!x.view) throw forbidden('Энэ самбарыг харах эрхгүй');
  if (what === 'edit' && !x.edit) throw forbidden('Энэ самбарыг засах эрхгүй');
  if (what === 'columns' && !x.columns) throw forbidden('Баганыг Супер админ нэмж, засна');
  return x;
}

const bump = (tx: Tx, boardId: number) => tx.board.update({ where: { id: boardId }, data: { rev: { increment: 1 } } });
/** Нэг самбарын өөрчлөлтүүдийг дараалуулна (байрлал тооцоход зэрэг зөөлт мөргөлдөхгүй) */
const lockBoard = (tx: Tx, boardId: number) => tx.$queryRaw`SELECT id FROM "Board" WHERE id = ${boardId} FOR UPDATE`;

async function inTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
    return fn(tx);
  }, { timeout: 20_000 });
}

const str = (v: unknown, max: number) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const cleanName = (v: unknown) => { const s = str(v, 120); if (!s) throw badRequest('Баганын нэрээ бичнэ үү'); return s; };
const cleanId = (v: unknown, what = 'Мөр') => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw badRequest(`${what} буруу`); return n; };

/** Компанийн болон идэвхтэй нийлүүлэгч бүрийн самбар байхгүй бол үүсгэнэ */
async function ensureBoards() {
  const shops = await db.supplierShop.findMany({ where: { isActive: true }, select: { id: true } });
  await db.board.createMany({ data: [{ key: 'company', shopId: null }, ...shops.map((s) => ({ key: `shop:${s.id}`, shopId: s.id }))], skipDuplicates: true });
}

/** Хэрэглэгчийн харах самбарууд + «Бүх бараа» харах эсэх */
export async function boardsFor(actor: UserActor) {
  await ensureBoards();
  const [boards, shops, brand] = await Promise.all([
    db.board.findMany({ orderBy: { id: 'asc' }, select: { id: true, key: true, shopId: true } }),
    db.supplierShop.findMany({ select: { id: true, name: true, isActive: true } }),
    getBrand(),
  ]);
  const sm = new Map(shops.map((s) => [s.id, s]));
  const out: { id: number; name: string; kind: 'company' | 'shop'; edit: boolean }[] = [];
  const mOnly = marketingOnly(actor.roles);
  for (const b of mOnly ? [] : boards) {
    if (b.shopId !== null && !sm.get(b.shopId)?.isActive) continue;
    const x = await rights(actor, b);
    if (x.view) out.push({ id: b.id, name: b.shopId === null ? brandText(brand) : sm.get(b.shopId)!.name, kind: b.shopId === null ? 'company' : 'shop', edit: x.edit });
  }
  out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'company' ? -1 : 1));
  const all = has(actor.roles, [...SA, ...MARKETING]);
  if (!out.length && !all) throw forbidden('Танд харагдах багана одоогоор алга — Супер админ сонгож өгнө');
  return { boards: out, all };
}

type CardRow = Prisma.BoardCardGetPayload<{ include: { images: true; product: { select: { code: true; name: true; links: true; images: { select: { fileKey: true; width: true; height: true } } } }; _count: { select: { comments: true; images: true } } } }>;
/** Хуучин карт: links хоосон бол link */
const linksOf = (c: { link: string; links: string[] }) => (c.links.length ? c.links : c.link ? [c.link] : []);
/** #241: ERP бараатай карт — барааны линк (хоосон бол картынх) */
const cardLinks = (c: { link: string; links: string[] }, productLinks?: string[] | null) => (productLinks?.length ? productLinks : linksOf(c));

/** #241: ERP бараатай картын линк → барааны линк (Бараа хуудсанд, тэр барааны бүх картад шууд). Барааны засварын түүхэнд бичнэ */
async function setProductLinksFromCard(tx: Prisma.TransactionClient, actor: UserActor, productId: number, links: string[], cardId: number) {
  const ls = [...new Set(links.filter((u) => /^https?:\/\/\S+$/i.test(u)))].slice(0, MAX_LINKS);
  const p = await tx.product.findUnique({ where: { id: productId }, select: { code: true, name: true, links: true } });
  if (!p || JSON.stringify(p.links) === JSON.stringify(ls)) return;
  await tx.product.update({ where: { id: productId }, data: { links: { set: ls }, version: { increment: 1 }, updatedById: actor.id } });
  await writeAudit(actor, 'product.updated', 'Product', String(productId), {
    reason: `Trello картаас линк (#${cardId})`, code: p.code, name: p.name, changes: { links: { from: p.links, to: ls } },
  }, tx, ['info']);
}
const cardInclude = {
  images: { where: { deletedAt: null }, orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }], take: 1 },
  product: { select: { code: true, name: true, links: true, images: { where: { isMain: true }, take: 1, select: { fileKey: true, width: true, height: true } } } },
  _count: { select: { comments: true, images: { where: { deletedAt: null } } } },
};

function cardView(c: CardRow, price: boolean, stock?: Map<number, StockBrief>) {
  const cover = c.images[0];
  const pimg = c.product?.images[0];
  return {
    id: c.id, columnId: c.columnId, title: c.title, qty: c.qty, link: c.link, isNew: c.isNew, hasNote: !!c.note,
    createdAt: c.createdAt, createdByName: c.createdByName, date: c.datedAt ?? c.createdAt,
    cover: cover ? { sm: boardMediaUrl(cover.fileKey, 'sm'), md: boardMediaUrl(cover.fileKey, 'md'), w: cover.width, h: cover.height }
      : pimg ? { sm: mediaUrl(pimg.fileKey, 'sm'), md: mediaUrl(pimg.fileKey, 'md'), w: pimg.width, h: pimg.height } : null,
    productId: c.productId, code: c.product?.code ?? null, links: cardLinks(c, c.product?.links),
    ...(price && c.productId && stock ? { stock: stock.get(c.productId) ?? null } : {}),
    images: c._count.images, comments: c._count.comments,
    receipt: c.receiptId ? { id: c.receiptId, qty: c.receiptQty, at: c.receiptAt, by: c.receiptByName } : null,
    ...(price ? { price: c.price, cargo: c.cargo } : {}),
  };
}

const activeCards = (columnId: number) => ({ columnId, archivedAt: null });
/** Үнэ харах эрхтэнд (СА, бараа захиалга) компанийн самбарын картын нөөц */
async function stockFor(x: Rights, b: BoardRef, cards: { productId: number | null }[]) {
  if (!x.price || b.key !== 'company') return undefined;
  return stockBrief([...new Set(cards.map((c) => c.productId).filter((v): v is number => v !== null))]);
}
const search = (q: string): Prisma.BoardCardWhereInput => {
  const t = String(q ?? '').trim().slice(0, 100);
  return t ? { OR: [{ title: { contains: t, mode: 'insensitive' } }, { link: { contains: t, mode: 'insensitive' } }] } : {};
};

/** Самбар: баганууд + багана бүрийн эхний 50 карт */
export async function getBoard(actor: UserActor, boardId: number) {
  const b = await boardOf(boardId);
  const x = await need(actor, b, 'view');
  const [all, rev] = await Promise.all([
    db.boardColumn.findMany({ where: { boardId, archivedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    db.board.findUniqueOrThrow({ where: { id: boardId }, select: { rev: true, reorderHidden: true } }),
  ]);
  const cols = all.filter((c) => colOk(x, c.id));
  // Супер админд: багана бүр хэнд харагдах (компанийн самбар)
  const viewers = has(actor.roles, SA) ? await columnViewerNames(cols.map((c) => c.id)) : null;
  const columns = await Promise.all(cols.map(async (c) => {
    const [cards, total] = await Promise.all([
      db.boardCard.findMany({ where: activeCards(c.id), orderBy: [{ position: 'asc' }, { id: 'asc' }], take: CARDS_PAGE, include: cardInclude }),
      db.boardCard.count({ where: activeCards(c.id) }),
    ]);
    return { id: c.id, name: c.name, resetsDate: c.resetsDate, marksOrdered: c.marksOrdered, total, rows: cards, ...(viewers ? { viewers: viewers.get(c.id) ?? [] } : {}) };
  }));
  const stock = await stockFor(x, b, columns.flatMap((c) => c.rows));
  const columns2 = columns.map(({ rows, ...c }) => ({ ...c, cards: rows.map((k) => cardView(k, x.price, stock)) }));
  return { id: b.id, rev: rev.rev, rights: pub(x), company: b.key === 'company', reorderHidden: rev.reorderHidden, columns: columns2 };
}

/** Баганын дараагийн картууд (доош гүйлгэхэд) */
export async function columnCards(actor: UserActor, columnId: number, offset: number, q = '') {
  const col = await db.boardColumn.findUnique({ where: { id: columnId } });
  if (!col) throw notFound('Багана олдсонгүй');
  const b = await boardOf(col.boardId);
  const x = await need(actor, b, 'view');
  if (col.archivedAt || !colOk(x, col.id)) throw forbidden('Энэ баганыг харах эрхгүй');
  const skip = Math.max(0, Math.min(Number(offset) || 0, 1_000_000));
  const cards = await db.boardCard.findMany({ where: { ...activeCards(columnId), ...search(q) }, orderBy: [{ position: 'asc' }, { id: 'asc' }], skip, take: CARDS_PAGE, include: cardInclude });
  const stock = await stockFor(x, b, cards);
  return { cards: cards.map((k) => cardView(k, x.price, stock)) };
}

/** Бусдын өөрчлөлтийг мэдэх (хэдэн секунд тутам) */
export async function boardRev(actor: UserActor, boardId: number) {
  const b = await boardOf(boardId);
  await need(actor, b, 'view');
  return { rev: (await db.board.findUniqueOrThrow({ where: { id: boardId }, select: { rev: true } })).rev };
}

/* ───────────── Багана ───────────── */

export async function addColumn(actor: UserActor, input: { boardId?: unknown; name?: unknown }) {
  const b = await boardOf(cleanId(input.boardId, 'Самбар'));
  await need(actor, b, 'columns');
  const name = cleanName(input.name);
  return inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const n = await tx.boardColumn.count({ where: { boardId: b.id, archivedAt: null } });
    if (n >= 40) throw badRequest('Нэг самбарт 40 хүртэл багана');
    const last = await tx.boardColumn.aggregate({ where: { boardId: b.id, archivedAt: null }, _max: { position: true } });
    const c = await tx.boardColumn.create({ data: { boardId: b.id, name, position: (last._max.position ?? 0) + 1024 } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_added', 'BoardColumn', String(c.id), { boardId: b.id, name }, tx, ['board']);
    return { id: c.id };
  });
}

/** what: 'columns' — багана өөрөө (нэр, байр, устгах, хүн); 'edit' — тэр баганад карт нэмэх */
async function columnFor(actor: UserActor, columnId: unknown, what: 'columns' | 'edit' = 'columns') {
  const col = await db.boardColumn.findUnique({ where: { id: cleanId(columnId, 'Багана') } });
  if (!col || col.archivedAt) throw notFound('Багана олдсонгүй');
  const b = await boardOf(col.boardId);
  const x = await need(actor, b, what);
  if (!colOk(x, col.id)) throw forbidden('Энэ баганыг харах эрхгүй');
  return { col, b, x };
}

async function columnViewerNames(columnIds: number[]) {
  const rows = columnIds.length ? await db.boardColumnViewer.findMany({ where: { columnId: { in: columnIds } } }) : [];
  const users = rows.length ? await db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, name: true } }) : [];
  const un = new Map(users.map((u) => [u.id, u.name]));
  const out = new Map<number, { id: string; name: string }[]>();
  for (const r of rows) { const a = out.get(r.columnId) ?? []; a.push({ id: r.userId, name: un.get(r.userId) ?? '?' }); out.set(r.columnId, a); }
  for (const a of out.values()) a.sort((p, q) => p.name.localeCompare(q.name));
  return out;
}

const needSA = (actor: UserActor) => { if (!has(actor.roles, SA)) throw forbidden('Хэнд харагдахыг Супер админ сонгоно'); };

/** «👁 Хэнд харагдах»: сонгож болох хүмүүс + одоо сонгогдсон (Супер админ, бүх самбар) */
export async function columnViewers(actor: UserActor, columnId: unknown) {
  needSA(actor);
  const { col } = await columnFor(actor, columnId);
  const [users, sel] = await Promise.all([
    db.user.findMany({ where: { isActive: true, roles: { hasSome: VIEWER_ROLES }, NOT: { roles: { has: 'SUPER_ADMIN' } } }, select: { id: true, name: true, roles: true }, orderBy: { name: 'asc' } }),
    db.boardColumnViewer.findMany({ where: { columnId: col.id }, select: { userId: true } }),
  ]);
  return { column: { id: col.id, name: col.name }, users, selected: sel.map((x) => x.userId) };
}

export async function setColumnViewers(actor: UserActor, input: { columnId?: unknown; userIds?: unknown }) {
  needSA(actor);
  const { col, b } = await columnFor(actor, input.columnId);
  const ids = Array.isArray(input.userIds) ? [...new Set((input.userIds as unknown[]).map(String))].slice(0, 500) : [];
  const ok = ids.length ? await db.user.findMany({ where: { id: { in: ids }, isActive: true, roles: { hasSome: VIEWER_ROLES } }, select: { id: true, name: true } }) : [];
  if (ok.length !== ids.length) throw badRequest('Сонгосон хүмүүсийн зарим нь самбар ашиглах эрхгүй байна');
  const before = await db.boardColumnViewer.findMany({ where: { columnId: col.id }, select: { userId: true } });
  const prev = new Set(before.map((x) => x.userId));
  const added = ok.filter((u) => !prev.has(u.id)).map((u) => u.name);
  const removedIds = [...prev].filter((id) => !ids.includes(id));
  if (!added.length && !removedIds.length) return { ok: true };
  const removed = (await db.user.findMany({ where: { id: { in: removedIds } }, select: { name: true } })).map((u) => u.name);
  await inTx(async (tx) => {
    await tx.boardColumnViewer.deleteMany({ where: { columnId: col.id, userId: { notIn: ids } } });
    if (ids.length) await tx.boardColumnViewer.createMany({ data: ids.map((userId) => ({ columnId: col.id, userId, addedByName: actor.name })), skipDuplicates: true });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_viewers', 'BoardColumn', String(col.id), { column: col.name, added, removed }, tx, ['board']);
  });
  return { ok: true };
}

export async function renameColumn(actor: UserActor, input: { columnId?: unknown; name?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  const name = cleanName(input.name);
  if (name === col.name) return { ok: true };
  await inTx(async (tx) => {
    await tx.boardColumn.update({ where: { id: col.id }, data: { name } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_renamed', 'BoardColumn', String(col.id), { from: col.name, to: name }, tx, ['board']);
  });
  return { ok: true };
}

/** #229c: «📅 Энэ баганад орохоор огноо шинэчлэгдэнэ» асаах/унтраах */
export async function setColumnResetsDate(actor: UserActor, input: { columnId?: unknown; on?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  const on = !!input.on;
  if (on === col.resetsDate) return { ok: true };
  await inTx(async (tx) => {
    await tx.boardColumn.update({ where: { id: col.id }, data: { resetsDate: on } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_resets_date', 'BoardColumn', String(col.id), { name: col.name, on }, tx, ['board']);
  });
  return { ok: true };
}

/** #229d: «🚚 Орохоор Захиалсан болно» (компанийн самбар) — ERP бараатай карт энэ баганад ороход «Бараа татах»-д «Захиалсан» */
export async function setColumnMarksOrdered(actor: UserActor, input: { columnId?: unknown; on?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  if (b.key !== 'company') throw badRequest('Зөвхөн компанийн самбарт');
  const on = !!input.on;
  if (on === col.marksOrdered) return { ok: true };
  await inTx(async (tx) => {
    await tx.boardColumn.update({ where: { id: col.id }, data: { marksOrdered: on } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_marks_ordered', 'BoardColumn', String(col.id), { name: col.name, on }, tx, ['board']);
  });
  return { ok: true };
}

/** #237 (эзэн): компанийн самбарын «🔴 Татах» баганыг бүх хүнээс нуух / буцааж харуулах — зөвхөн Супер админ */
export async function setReorderColumnHidden(actor: UserActor, input: { boardId?: unknown; on?: unknown }) {
  const b = await boardOf(Number(input.boardId));
  await need(actor, b, 'columns');
  if (b.key !== 'company') throw badRequest('Зөвхөн компанийн самбарт');
  const on = !!input.on;
  await inTx(async (tx) => {
    const cur = await tx.board.findUniqueOrThrow({ where: { id: b.id }, select: { reorderHidden: true } });
    if (cur.reorderHidden === on) return;
    await tx.board.update({ where: { id: b.id }, data: { reorderHidden: on } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.reorder_column', 'Board', String(b.id), { hidden: on }, tx, ['board']);
  });
  return { ok: true, hidden: on };
}

/** Хоосон баганыг устгана (картууд үлдсэн бол эхлээд зөөнө — карт хэзээ ч алга болохгүй) */
export async function removeColumn(actor: UserActor, input: { columnId?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  await inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const n = await tx.boardCard.count({ where: { columnId: col.id, archivedAt: null } });
    if (n) throw conflict(`Энэ баганад ${n} карт байна — эхлээд өөр багана руу зөөнө үү`, 'column_not_empty');
    await tx.boardColumn.update({ where: { id: col.id }, data: { archivedAt: new Date() } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.column_removed', 'BoardColumn', String(col.id), { name: col.name }, tx, ['board']);
  });
  return { ok: true };
}

/** Байрлал: index-ийн өмнөх ба дараах хоёрын дунд. Зай хэт бага бол дахин дугаарлана */
async function slot(tx: Tx, rows: (skip: number, take: number) => Promise<{ position: number }[]>, index: number, renumber: () => Promise<void>): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let i = Math.max(0, Math.floor(index));
    let near = await rows(Math.max(0, i - 1), i > 0 ? 2 : 1);
    // Хэт хол index (баганын доор) → хамгийн сүүлийнх
    if (i > 0 && !near.length) { const all = await rows(0, 100_000); i = all.length; near = all.slice(-1); }
    const before = i > 0 ? near[0] : undefined;
    const after = i > 0 ? near[1] : near[0];
    if (!before && !after) return 1024;
    if (!before) return after!.position - 1024;
    if (!after) return before.position + 1024;
    if (after.position - before.position > 1e-6) return (before.position + after.position) / 2;
    await renumber();
  }
  throw conflict('Байрлал тооцож чадсангүй — дахин оролдоно уу');
}

export async function moveColumn(actor: UserActor, input: { columnId?: unknown; index?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0) throw badRequest('Байрлал буруу');
  await inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const where = { boardId: b.id, archivedAt: null, id: { not: col.id } };
    const position = await slot(tx,
      (skip, take) => tx.boardColumn.findMany({ where, orderBy: [{ position: 'asc' }, { id: 'asc' }], skip, take, select: { position: true } }), index,
      () => tx.$executeRaw`UPDATE "BoardColumn" c SET position = x.rn * 1024 FROM (SELECT id, row_number() OVER (ORDER BY position, id) AS rn FROM "BoardColumn" WHERE "boardId" = ${b.id} AND "archivedAt" IS NULL) x WHERE c.id = x.id`.then(() => undefined));
    await tx.boardColumn.update({ where: { id: col.id }, data: { position } });
    await bump(tx, b.id);
  });
  return { ok: true };
}

/* ───────────── Карт ───────────── */

function cardFields(input: Record<string, unknown>, price: boolean) {
  const d: Prisma.BoardCardUpdateInput = {};
  if ('title' in input) d.title = str(input.title, 500);
  if ('qty' in input) {
    const v = input.qty;
    if (v === null || v === '' || v === undefined) d.qty = null;
    else { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw badRequest('Тоо буруу'); d.qty = n; }
  }
  if ('links' in input) {
    const ls = (Array.isArray(input.links) ? input.links : []).map((v) => str(v, 1000)).filter(Boolean);
    if (ls.length > MAX_LINKS) throw badRequest(`Нэг картад ${MAX_LINKS} хүртэл линк`);
    d.links = ls; d.link = ls[0] ?? '';
  } else if ('link' in input) { d.link = str(input.link, 1000); d.links = d.link ? [d.link] : []; }
  if ('note' in input) d.note = str(input.note, 5000);
  if ('isNew' in input) d.isNew = !!input.isNew;
  if (price) {
    if ('price' in input) d.price = str(input.price, 500);
    if ('cargo' in input) d.cargo = str(input.cargo, 300);
  }
  return d;
}

export async function addCard(actor: UserActor, input: Record<string, unknown>) {
  const { col, b, x } = await columnFor(actor, input.columnId, 'edit');
  const d = cardFields(input, x.price);
  // #229d: ERP-ийн бараанаас — нэр нь ERP-ийнх, зураг нь барааных (компанийн самбарт л)
  let productId: number | null = null;
  let productLinksNow: string[] = [];
  if (input.productId !== undefined && input.productId !== null && input.productId !== '') {
    if (b.key !== 'company') throw badRequest('ERP-ийн бараа зөвхөн компанийн самбарт');
    const p = await db.product.findUnique({ where: { id: cleanId(input.productId, 'Бараа') }, select: { id: true, name: true, links: true } });
    if (!p) throw notFound('Бараа олдсонгүй');
    productId = p.id;
    productLinksNow = p.links;
    if (!d.title) d.title = p.name.slice(0, 500);
  }
  // #229e (эзэн): тэр бараагаар өмнө карт байсан бол хамгийн сүүлийнхээс бүгд (тоо, линк, үнэ, карго, тэмдэглэл, зураг) дагана
  const prev = productId ? await db.boardCard.findFirst({ where: { boardId: b.id, productId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }) : null;
  const prevImages = prev ? await db.boardCardImage.findMany({ where: { cardId: prev.id, deletedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }) : [];
  if (prev) {
    if (!('qty' in input) || input.qty === null || input.qty === '' || input.qty === undefined) d.qty = prev.qty ?? (input.fallbackQty ? cardFields({ qty: input.fallbackQty }, false).qty : null);
    if (!('links' in input) && !('link' in input)) { d.links = prev.links.length ? prev.links : prev.link ? [prev.link] : []; d.link = (d.links as string[])[0] ?? ''; }
    if (!('note' in input)) d.note = prev.note;
    // үнэ харах эрхгүй хүн (агуулах) нэмсэн ч өмнөх үнэ дагана — тэр өөрөө харахгүй
    if (!x.price || !('price' in input)) d.price = prev.price;
    if (!x.price || !('cargo' in input)) d.cargo = prev.cargo;
  } else if (productId && (d.qty === undefined || d.qty === null) && input.fallbackQty) {
    d.qty = cardFields({ qty: input.fallbackQty }, false).qty;
  }
  const title = String(d.title ?? '');
  if (!title && !input.withImage) throw badRequest('Картын нэр бичнэ үү (эсвэл зураг Ctrl+V)');
  return inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const last = await tx.boardCard.aggregate({ where: activeCards(col.id), _max: { position: true } });
    const c = await tx.boardCard.create({
      data: {
        boardId: b.id, columnId: col.id, position: (last._max.position ?? 0) + 1024, title,
        qty: (d.qty as number | null | undefined) ?? null, link: String(d.link ?? ''), links: (d.links as string[] | undefined) ?? [], note: String(d.note ?? ''), isNew: !!d.isNew,
        price: String(d.price ?? ''), cargo: String(d.cargo ?? ''), createdById: actor.id, createdByName: actor.name, productId,
      },
    });
    // #241: барааны линк эх сурвалж — карт нэмэхэд линк бичсэн бол бараанд; бичээгүй бол барааны линк (хоосон бол өмнөх картынх) харагдана
    if (productId && ('links' in input || 'link' in input)) await setProductLinksFromCard(tx, actor, productId, (d.links as string[] | undefined) ?? [], c.id);
    if (prevImages.length) await tx.boardCardImage.createMany({ data: prevImages.map((i) => ({ cardId: c.id, fileKey: i.fileKey, width: i.width, height: i.height, position: i.position })) });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_added', 'BoardCard', String(c.id), { boardId: b.id, column: col.name, title, ...(productId ? { productId } : {}), ...(prev ? { fromCardId: prev.id } : {}) }, tx, ['board']);
    return { id: c.id, fromCardId: prev?.id ?? null };
  });
}

async function cardFor(actor: UserActor, cardId: unknown, what: 'view' | 'edit') {
  const card = await db.boardCard.findUnique({ where: { id: cleanId(cardId, 'Карт') } });
  if (!card) throw notFound('Карт олдсонгүй');
  const b = await boardOf(card.boardId);
  const x = await need(actor, b, what);
  if (!colOk(x, card.columnId)) throw forbidden('Энэ картыг харах эрхгүй');
  return { card, b, x };
}

const LABELS: Record<string, string> = { title: 'Нэр', qty: 'Тоо', link: 'Линк', links: 'Линк', note: 'Тайлбар', price: 'Үнэ', cargo: 'Карго', isNew: 'Шинэ бараа' };

export async function updateCard(actor: UserActor, cardId: unknown, input: Record<string, unknown>) {
  const { card, b, x } = await cardFor(actor, cardId, 'edit');
  const d = cardFields(input, x.price);
  const plinks = card.productId ? (await db.product.findUnique({ where: { id: card.productId }, select: { links: true } }))?.links ?? null : null;
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(d)) {
    if (k === 'link') continue; // links-ээр бичигдэнэ
    const before = k === 'links' ? cardLinks(card, plinks) : (card as unknown as Record<string, unknown>)[k];
    if (JSON.stringify(before) !== JSON.stringify(v)) changes[LABELS[k] ?? k] = { from: before, to: v };
  }
  if (!Object.keys(changes).length) return { ok: true };
  if (!String(d.title ?? card.title) && !(await db.boardCardImage.count({ where: { cardId: card.id, deletedAt: null } }))) throw badRequest('Картын нэр бичнэ үү');
  await inTx(async (tx) => {
    await tx.boardCard.update({ where: { id: card.id }, data: { ...d, version: { increment: 1 } } });
    if (card.productId && changes[LABELS.links]) await setProductLinksFromCard(tx, actor, card.productId, (d.links as string[] | undefined) ?? [], card.id);
    await bump(tx, b.id);
    // Үнэ, каргоны өөрчлөлтийг түүхэнд бичнэ, гэхдээ үнэ харах эрхгүйд түүх нь ч харагдахгүй (cardDetail)
    await writeAudit(actor, 'board.card_updated', 'BoardCard', String(card.id), { changes } as Prisma.InputJsonValue, tx, ['board']);
  });
  return { ok: true };
}

export async function moveCard(actor: UserActor, input: { cardId?: unknown; columnId?: unknown; index?: unknown }) {
  const { card, b, x } = await cardFor(actor, input.cardId, 'edit');
  if (card.archivedAt) throw conflict('Карт архивлагдсан байна');
  const to = await db.boardColumn.findUnique({ where: { id: cleanId(input.columnId, 'Багана') } });
  if (!to || to.archivedAt || to.boardId !== b.id) throw badRequest('Багана буруу');
  if (!colOk(x, to.id)) throw forbidden('Энэ баганыг харах эрхгүй');
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0) throw badRequest('Байрлал буруу');
  await inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const where = { columnId: to.id, archivedAt: null, id: { not: card.id } };
    const position = await slot(tx,
      (skip, take) => tx.boardCard.findMany({ where, orderBy: [{ position: 'asc' }, { id: 'asc' }], skip, take, select: { position: true } }), index,
      () => tx.$executeRaw`UPDATE "BoardCard" c SET position = x.rn * 1024 FROM (SELECT id, row_number() OVER (ORDER BY position, id) AS rn FROM "BoardCard" WHERE "columnId" = ${to.id} AND "archivedAt" IS NULL) x WHERE c.id = x.id`.then(() => undefined));
    // #229c: «огноо шинэчлэх» баганад (жишээ «Төлбөр төлсөн») орход огноо тухайн өдрөөр
    const redate = to.id !== card.columnId && to.resetsDate;
    await tx.boardCard.update({ where: { id: card.id }, data: { columnId: to.id, position, version: { increment: 1 }, ...(redate ? { datedAt: new Date() } : {}) } });
    await bump(tx, b.id);
    if (to.id !== card.columnId) {
      const from = await tx.boardColumn.findUnique({ where: { id: card.columnId }, select: { name: true } });
      await writeAudit(actor, 'board.card_moved', 'BoardCard', String(card.id), { title: card.title, from: from?.name ?? null, to: to.name, ...(redate ? { redated: true } : {}) }, tx, ['board']);
    }
  });
  if (to.id !== card.columnId && card.productId && b.key === 'company') await syncReorder(actor, card, to);
  return { ok: true };
}

/**
 * #229d (эзэн): ERP бараатай карт «🚚 Захиалсан» баганад орход «Бараа татах»-д «Захиалсан» (тоо = картын тоо, ирэх = өнөөдөр + ирэх хоног);
 * буцааж (зүүн тийш, «Захиалсан» биш баганад) гаргахад цуцлана. Урагш (ачаа, ирсэн) зөөхөд хэвээр — орлого ормогц өөрөө хаагдана.
 * Үлдэгдэлд хүрэхгүй — зөвхөн тэмдэг.
 */
async function syncReorder(actor: UserActor, card: { id: number; productId: number | null; qty: number | null; title: string; reorderId: number | null; columnId: number }, to: { marksOrdered: boolean; position: number }) {
  const productId = card.productId!;
  if (to.marksOrdered && !card.reorderId) {
    const brief = (await stockBrief([productId])).get(productId);
    const qty = card.qty && card.qty > 0 ? card.qty : Math.max(1, brief?.suggestQty ?? 1);
    try {
      const r = await createReorder(actor, { productId, qty, note: `Самбар: ${card.title.split('\n')[0]}`.slice(0, 300) });
      await db.boardCard.update({ where: { id: card.id }, data: { reorderId: r.id } });
    } catch (e) {
      if ((e as { code?: string }).code !== 'duplicate') throw e;
    }
    return;
  }
  if (!to.marksOrdered && card.reorderId) {
    const from = await db.boardColumn.findUnique({ where: { id: card.columnId }, select: { position: true } });
    if (from && to.position >= from.position) return; // урагш зөөсөн — захиалга хэвээр
    try { await cancelReorderOf(actor, card.reorderId); } catch (e) { if ((e as { status?: number }).status !== 404) throw e; } // ирсэн/цуцлагдсан бол зүгээр
    await db.boardCard.update({ where: { id: card.id }, data: { reorderId: null } });
  }
}

/** #229c «⧉ Copy»: картыг (нэр, тоо, линк, тайлбар, үнэ, карго, зураг) сонгосон баганад шинэ карт болгон хуулна. Огноо — өнөөдөр */
export async function copyCard(actor: UserActor, input: { cardId?: unknown; columnId?: unknown }) {
  const { card } = await cardFor(actor, input.cardId, 'view');
  const { col, b, x } = await columnFor(actor, input.columnId, 'edit');
  if (b.id !== card.boardId) throw badRequest('Зөвхөн нэг самбарын баганад хуулна');
  const images = await db.boardCardImage.findMany({ where: { cardId: card.id, deletedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  return inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const last = await tx.boardCard.aggregate({ where: activeCards(col.id), _max: { position: true } });
    const c = await tx.boardCard.create({
      data: {
        boardId: b.id, columnId: col.id, position: (last._max.position ?? 0) + 1024, title: card.title, qty: card.qty, link: card.link, links: card.links, note: card.note, isNew: card.isNew, productId: card.productId,
        price: x.price ? card.price : '', cargo: x.price ? card.cargo : '', createdById: actor.id, createdByName: actor.name,
      },
    });
    // Зургийн файлыг дахин хадгалахгүй — ижил файл (fileKey) руу заана; харах эрхийг canSeeImage бүх картаар шалгана
    if (images.length) await tx.boardCardImage.createMany({ data: images.map((i) => ({ cardId: c.id, fileKey: i.fileKey, width: i.width, height: i.height, position: i.position })) });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_copied', 'BoardCard', String(c.id), { fromCardId: card.id, column: col.name, title: card.title }, tx, ['board']);
    return { id: c.id, column: col.name };
  });
}

export async function archiveCard(actor: UserActor, cardId: unknown, archived: boolean) {
  const { card, b, x } = await cardFor(actor, cardId, 'edit');
  if (!!card.archivedAt === archived) return { ok: true };
  await inTx(async (tx) => {
    await lockBoard(tx, b.id);
    let columnId = card.columnId; let position = card.position;
    if (!archived) {
      // Сэргээхэд багана нь устсан бол эхний баганад; баганын хамгийн доор
      const col = await tx.boardColumn.findUnique({ where: { id: card.columnId } });
      if (!col || col.archivedAt) {
        const first = await tx.boardColumn.findFirst({ where: { boardId: b.id, archivedAt: null, ...(x.cols ? { id: { in: [...x.cols] } } : {}) }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
        if (!first) throw conflict('Самбарт багана алга — эхлээд багана нэмнэ үү');
        columnId = first.id;
      }
      const last = await tx.boardCard.aggregate({ where: activeCards(columnId), _max: { position: true } });
      position = (last._max.position ?? 0) + 1024;
    }
    await tx.boardCard.update({ where: { id: card.id }, data: archived ? { archivedAt: new Date(), archivedByName: actor.name, version: { increment: 1 } } : { archivedAt: null, archivedByName: null, columnId, position, version: { increment: 1 } } });
    await bump(tx, b.id);
    await writeAudit(actor, archived ? 'board.card_archived' : 'board.card_restored', 'BoardCard', String(card.id), { title: card.title }, tx, ['board']);
  });
  return { ok: true };
}

/** Архивласан картууд (сэргээх) */
export async function archivedCards(actor: UserActor, boardId: number, page = 1) {
  const b = await boardOf(boardId);
  const x = await need(actor, b, 'view');
  const p = Math.max(1, Math.min(Number(page) || 1, 10_000));
  const where: Prisma.BoardCardWhereInput = { boardId, archivedAt: { not: null }, ...(x.cols ? { columnId: { in: [...x.cols] } } : {}) };
  const [items, total] = await Promise.all([
    db.boardCard.findMany({ where, orderBy: { archivedAt: 'desc' }, skip: (p - 1) * 30, take: 30, include: cardInclude }),
    db.boardCard.count({ where }),
  ]);
  const stock = await stockFor(x, b, items);
  return { total, page: p, pageSize: 30, items: items.map((c) => ({ ...cardView(c, x.price, stock), archivedAt: c.archivedAt, archivedByName: c.archivedByName })) };
}

const PRICE_KEYS = ['Үнэ', 'Карго'];

/** Картын дэлгэрэнгүй: бүх зураг, сэтгэгдэл, түүх */
export async function cardDetail(actor: UserActor, cardId: unknown) {
  const { card, b, x } = await cardFor(actor, cardId, 'view');
  const [images, comments, history, column, product] = await Promise.all([
    db.boardCardImage.findMany({ where: { cardId: card.id, deletedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    db.boardCardComment.findMany({ where: { cardId: card.id }, orderBy: { id: 'asc' }, take: 200 }),
    db.auditLog.findMany({ where: { entityType: 'BoardCard', entityId: String(card.id) }, orderBy: { id: 'desc' }, take: 100, select: { id: true, action: true, actorName: true, at: true, details: true } }),
    db.boardColumn.findUnique({ where: { id: card.columnId }, select: { name: true } }),
    card.productId ? db.product.findUnique({ where: { id: card.productId }, select: { id: true, code: true, name: true, links: true, images: { where: { isMain: true }, take: 1, select: { fileKey: true } }, variants: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, code: true, color: true, size: true } } } }) : null,
  ]);
  const stock = product ? (await stockFor(x, b, [card]))?.get(product.id) ?? null : null;
  const hist = (x.edit || x.receipt ? history : []).map((h0) => {
    const h = { ...h0, id: Number(h0.id) };
    const d = (h.details ?? {}) as Record<string, unknown>;
    if (h.action === 'board.card_updated' && !x.price) {
      const ch = { ...((d.changes ?? {}) as Record<string, unknown>) };
      for (const k of PRICE_KEYS) delete ch[k];
      if (!Object.keys(ch).length) return null;
      return { ...h, details: { changes: ch } };
    }
    return h;
  }).filter((h): h is NonNullable<typeof h> => h !== null);
  return {
    card: {
      id: card.id, boardId: card.boardId, columnId: card.columnId, columnName: column?.name ?? '', title: card.title, qty: card.qty, link: card.link, links: cardLinks(card, product?.links), note: card.note, isNew: card.isNew,
      company: b.key === 'company', imageCount: images.length,
      product: product ? {
        id: product.id, code: product.code, name: product.name, thumb: product.images[0] ? mediaUrl(product.images[0].fileKey, 'sm') : null,
        variants: product.variants.map((v) => ({ variantId: v.id, code: v.code, label: [v.color, v.size].filter(Boolean).join(' / ') })),
      } : null,
      ...(x.price && product ? { stock, reorderId: card.reorderId } : {}),
      createdAt: card.createdAt, createdByName: card.createdByName, date: card.datedAt ?? card.createdAt, archivedAt: card.archivedAt, version: card.version,
      receipt: card.receiptId ? { id: card.receiptId, qty: card.receiptQty, at: card.receiptAt, by: card.receiptByName } : null,
      ...(x.price ? { price: card.price, cargo: card.cargo } : {}),
    },
    rights: pub(x),
    /** #229e: шинэ барааг ERP-д бүртгэх эрх («Бараа» хуудас засах) */
    canRegister: canEdit(actor.roles, 'products'),
    images: images.map((i) => ({ id: i.id, sm: boardMediaUrl(i.fileKey, 'sm'), md: boardMediaUrl(i.fileKey, 'md'), lg: boardMediaUrl(i.fileKey, 'lg'), w: i.width, h: i.height })),
    comments: (x.edit || x.receipt ? comments : []).map((c) => ({ id: c.id, userName: c.userName, text: c.text, createdAt: c.createdAt })),
    history: hist,
  };
}

export async function addComment(actor: UserActor, cardId: unknown, text: unknown) {
  const { card, b } = await cardFor(actor, cardId, 'edit');
  const t = str(text, 2000);
  if (!t) throw badRequest('Сэтгэгдлээ бичнэ үү');
  await inTx(async (tx) => {
    await tx.boardCardComment.create({ data: { cardId: card.id, userId: actor.id, userName: actor.name, text: t } });
    await bump(tx, b.id);
  });
  return { ok: true };
}

/** #229d «+ Карт нэмэх»: ERP-ийн бараа код / нэрээр (компанийн самбарт карт нэмэх эрхтэнд). Нөөц — үнэ харах эрхтэнд */
export async function boardProducts(actor: UserActor, columnId: unknown, q: unknown) {
  const { b, x } = await columnFor(actor, columnId, 'edit');
  if (b.key !== 'company') return { items: [] };
  const t = String(q ?? '').trim().slice(0, 60);
  if (t.length < 2) return { items: [] };
  const rows = await db.product.findMany({
    where: { status: { not: 'ARCHIVED' }, OR: [{ code: { startsWith: t, mode: 'insensitive' } }, { code: { contains: t, mode: 'insensitive' } }, { name: { contains: t, mode: 'insensitive' } }] },
    select: { id: true, code: true, name: true, images: { where: { isMain: true }, take: 1, select: { fileKey: true } } },
    orderBy: { code: 'asc' }, take: 30,
  });
  // Код яг таарсан → кодоор эхэлсэн → бусад
  const lo = t.toLowerCase();
  const rank = (p: { code: string }) => (p.code.toLowerCase() === lo ? 0 : p.code.toLowerCase().startsWith(lo) ? 1 : 2);
  const top = rows.sort((a, c) => rank(a) - rank(c)).slice(0, 8);
  const stock = x.price ? await stockBrief(top.map((p) => p.id)) : null;
  const had = top.length ? new Set((await db.boardCard.groupBy({ by: ['productId'], where: { boardId: b.id, productId: { in: top.map((p) => p.id) } } })).map((r) => r.productId)) : new Set();
  return { items: top.map((p) => ({ id: p.id, code: p.code, name: p.name, thumb: p.images[0] ? mediaUrl(p.images[0].fileKey, 'sm') : null, prev: had.has(p.id), ...(stock ? { stock: stock.get(p.id) ?? null } : {}) })) };
}

/** ERP-д холбогдоогүй компанийн самбарын карт (бүртгэх / холбох) */
async function unlinkedCard(actor: UserActor, cardId: unknown) {
  const r = await cardFor(actor, cardId, 'view');
  if (!r.x.edit && !r.x.receipt) throw forbidden('Энэ картыг засах эрхгүй');
  if (r.b.key !== 'company') throw badRequest('Зөвхөн компанийн самбарт');
  if (r.card.productId) throw conflict('Карт ERP-ийн бараатай аль хэдийн холбогдсон', 'already_linked');
  if (r.card.archivedAt) throw conflict('Карт архивлагдсан байна');
  return r;
}

/**
 * #229e (эзэн): цоо шинэ бараа агуулахад ирэхэд — «Бараа» хуудасны бүртгэлийн журмаар (createProduct) ERP-д бүртгэнэ,
 * картын зургууд барааны зураг болно, карт шинэ (оносон) нэрээ авч тэр бараатай холбогдоно. Үлдэгдэлд хүрэхгүй (орлого тусдаа).
 */
export async function registerCardProduct(actor: UserActor, cardId: unknown, input: Record<string, unknown>) {
  const { card, b } = await unlinkedCard(actor, cardId);
  const product = await createProduct(actor, input as Parameters<typeof createProduct>[1]);
  const imgs = await db.boardCardImage.findMany({ where: { cardId: card.id, deletedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  const imageFails: string[] = [];
  for (const [i, im] of imgs.entries()) {
    try {
      const buf = await readFile(path.join(UPLOAD_DIR, `${im.fileKey}-lg.webp`));
      await addProductImage(actor, product.id, buf, { color: '', reason: `Бараа татах самбарын картаас (#${card.id})` });
    } catch (e) { imageFails.push(`${i + 1}-р зураг: ${(e as Error).message}`); }
  }
  await inTx(async (tx) => {
    await tx.boardCard.update({ where: { id: card.id }, data: { productId: product.id, title: product.name.slice(0, 500), version: { increment: 1 } } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_registered', 'BoardCard', String(card.id), { productId: product.id, code: product.code, from: card.title, to: product.name, images: imgs.length - imageFails.length }, tx, ['board']);
  });
  return { productId: product.id, code: product.code, name: product.name, imageFails };
}

/** ERP-д аль хэдийн байгаа барааг картад холбоно — карт ERP нэрээ авна */
export async function linkCardProduct(actor: UserActor, cardId: unknown, productIdIn: unknown) {
  const { card, b } = await unlinkedCard(actor, cardId);
  const p = await db.product.findUnique({ where: { id: cleanId(productIdIn, 'Бараа') }, select: { id: true, code: true, name: true } });
  if (!p) throw notFound('Бараа олдсонгүй');
  await inTx(async (tx) => {
    await tx.boardCard.update({ where: { id: card.id }, data: { productId: p.id, title: p.name.slice(0, 500), version: { increment: 1 } } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_linked', 'BoardCard', String(card.id), { productId: p.id, code: p.code, from: card.title, to: p.name }, tx, ['board']);
  });
  return { productId: p.id };
}

/* ───────────── Зураг ───────────── */

export async function addCardImage(actor: UserActor, cardId: unknown, file: Buffer) {
  const { card, b } = await cardFor(actor, cardId, 'edit');
  const n = await db.boardCardImage.count({ where: { cardId: card.id, deletedAt: null } });
  if (n >= MAX_IMAGES) throw badRequest(`Нэг картад ${MAX_IMAGES} хүртэл зураг`);
  const saved = await saveBoardImage(card.id, file);
  return inTx(async (tx) => {
    const last = await tx.boardCardImage.aggregate({ where: { cardId: card.id, deletedAt: null }, _max: { position: true } });
    const img = await tx.boardCardImage.create({ data: { cardId: card.id, fileKey: saved.fileKey, width: saved.width, height: saved.height, position: (last._max.position ?? -1) + 1 } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.image_added', 'BoardCard', String(card.id), { imageId: img.id }, tx, ['board']);
    return { id: img.id, sm: boardMediaUrl(img.fileKey, 'sm'), md: boardMediaUrl(img.fileKey, 'md') };
  });
}

export async function updateCardImage(actor: UserActor, imageId: unknown, action: 'cover' | 'delete') {
  const img = await db.boardCardImage.findUnique({ where: { id: cleanId(imageId, 'Зураг') } });
  if (!img || img.deletedAt) throw notFound('Зураг олдсонгүй');
  const { card, b } = await cardFor(actor, img.cardId, 'edit');
  await inTx(async (tx) => {
    if (action === 'delete') {
      await tx.boardCardImage.update({ where: { id: img.id }, data: { deletedAt: new Date() } });
    } else {
      const first = await tx.boardCardImage.aggregate({ where: { cardId: card.id, deletedAt: null }, _min: { position: true } });
      await tx.boardCardImage.update({ where: { id: img.id }, data: { position: (first._min.position ?? 0) - 1 } });
    }
    await bump(tx, b.id);
    await writeAudit(actor, action === 'delete' ? 'board.image_removed' : 'board.image_cover', 'BoardCard', String(card.id), { imageId: img.id }, tx, ['board']);
  });
  return { ok: true };
}

/** /board-media зураг харах эрх: тэр зургийг агуулсан (Copy-оор хуулсан ч) аль нэг картыг харах эрхтэй бол */
export async function canSeeImage(actor: UserActor, fileKey: string) {
  if (has(actor.roles, SA)) return true;
  const imgs = await db.boardCardImage.findMany({ where: { fileKey }, select: { card: { select: { boardId: true, columnId: true, archivedAt: true } } }, take: 50 });
  const memo = new Map<number, Rights>();
  for (const { card } of imgs) {
    let x = memo.get(card.boardId);
    if (!x) { x = await rights(actor, await boardOf(card.boardId)); memo.set(card.boardId, x); }
    if (x.view && colOk(x, card.columnId)) return true;
  }
  return false;
}

/* ───────────── Агуулахын орлого ───────────── */

/** «📥 Агуулахын орлого» — журналаар (createReceipt). Нэг картаас нэг удаа (idemKey = картын дугаар) */
export async function cardReceipt(actor: UserActor, cardId: unknown, input: { warehouseId?: unknown; lines?: unknown; note?: unknown }) {
  const { card, b, x } = await cardFor(actor, cardId, 'view');
  if (!x.receipt) throw forbidden('Агуулахын орлогыг Агуулахын ажилтан, Админ үүсгэнэ');
  if (card.receiptId) throw conflict(`Энэ картаас орлого аль хэдийн үүссэн (№${card.receiptId})`, 'already_received');
  const note = str(input.note, 300) || `Самбар: ${card.title || `карт #${card.id}`}`.slice(0, 300);
  const r = await createReceipt(actor, { warehouseId: input.warehouseId, lines: input.lines, note, idemKey: `board-card-${card.id}` });
  const qty = Array.isArray(input.lines) ? (input.lines as { qty?: unknown }[]).reduce((s, l) => s + (Number(l?.qty) || 0), 0) : null;
  await inTx(async (tx) => {
    await tx.boardCard.updateMany({ where: { id: card.id, receiptId: null }, data: { receiptId: r.receipt.id, receiptQty: qty, receiptAt: new Date(), receiptByName: actor.name, version: { increment: 1 } } });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_receipt', 'BoardCard', String(card.id), { receiptId: r.receipt.id, qty }, tx, ['board', 'stock']);
  });
  return { receiptId: r.receipt.id, qty };
}

/* ───────────── Маркетинг: «Бүх бараа» ───────────── */

/**
 * «🌐 Бүх бараа» (#229c, эзэн): тэр хүнд сонгогдсон баганууд (компани + нийлүүлэгчид) — багана тус бүрээрээ,
 * холилдохгүй. Үнэгүй, зөвхөн харна. Супер админд: хэн нэгэнд сонгогдсон бүх багана (юу харагдаж байгааг шалгана).
 */
export async function allCards(actor: UserActor, p: { q?: string }) {
  if (!has(actor.roles, [...SA, ...MARKETING])) throw forbidden();
  await ensureBoards();
  const q = String(p.q ?? '').trim().slice(0, 100);
  const shops = await db.supplierShop.findMany({ select: { id: true, name: true, isActive: true } });
  const sm = new Map(shops.map((s) => [s.id, s]));
  const brand = brandText(await getBrand());
  const sa = has(actor.roles, SA);
  const cols = await db.boardColumn.findMany({
    where: { archivedAt: null, viewers: sa ? { some: {} } : { some: { userId: actor.id } } },
    select: { id: true, name: true, position: true, board: { select: { id: true, shopId: true } } },
    take: 300,
  });
  const live = cols.filter((c) => c.board.shopId === null || sm.get(c.board.shopId)?.isActive);
  const bname = (shopId: number | null) => (shopId === null ? brand : sm.get(shopId)!.name);
  live.sort((a, b) => (a.board.shopId === null) !== (b.board.shopId === null) ? (a.board.shopId === null ? -1 : 1)
    : a.board.id !== b.board.id ? bname(a.board.shopId).localeCompare(bname(b.board.shopId)) || a.board.id - b.board.id
    : a.position - b.position || a.id - b.id);
  const ALL_PAGE = 20;
  const columns = await Promise.all(live.map(async (c) => {
    const where = { ...activeCards(c.id), ...search(q) };
    const [cards, total] = await Promise.all([
      db.boardCard.findMany({ where, orderBy: [{ position: 'asc' }, { id: 'asc' }], take: ALL_PAGE, include: cardInclude }),
      db.boardCard.count({ where }),
    ]);
    return { id: c.id, name: c.name, boardName: bname(c.board.shopId), company: c.board.shopId === null, total, cards: cards.map((k) => cardView(k, false)) };
  }));
  return { columns: q ? columns.filter((c) => c.total > 0) : columns, pageSize: ALL_PAGE };
}
