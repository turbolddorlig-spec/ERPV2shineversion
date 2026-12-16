import { Prisma } from '@prisma/client';
import type { Role } from '@prisma/client';
import { db } from '../db';
import { writeAudit } from '../audit';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { canOperateStock } from '../permissions';
import { boardMediaUrl, saveBoardImage } from '../storage';
import { getBrand, brandText } from './brand';
import { createReceipt } from './stock/docs';
import type { UserActor } from './users';

/**
 * #229 (эзэн): «Бараа татах самбар» — Trello шиг багана, карт, хулганаар чирж зөөнө, Ctrl+V зураг.
 *  - Компанийн самбар (key 'company'): Супер админ + Бараа захиалгын ажилтан засна, үнэ харна.
 *  - Нийлүүлэгч бүрийн самбар ('shop:<id>'): нийлүүлэгч өөрийнхөө самбарыг засна, өөрийн үнийг харна.
 *  - Супер админ бүх самбарыг тус тусад нь харж засна.
 *  - Админ, Агуулах: бүх самбарыг харна (үнэгүй), «📥 Агуулахын орлого» үүсгэнэ.
 *  - Маркетинг: «Бүх бараа» — бүх самбарын картууд нэг дор, үнэгүй, зөвхөн харна.
 *  Үнэ (price), карго (cargo) — сервер талаас хасаж өгнө.
 *  Карт устахгүй: «Архивлах» (нуух) → «Архив»-аас сэргээнэ.
 */

type Tx = Prisma.TransactionClient;
const has = (roles: Role[], list: Role[]) => roles.some((r) => list.includes(r));
const SA: Role[] = ['SUPER_ADMIN'];
const VIEW_ALL: Role[] = ['SUPER_ADMIN', 'ADMIN', 'WAREHOUSE'];
const MARKETING: Role[] = ['MARKETING', 'MARKETING_LEAD'];
export const CARDS_PAGE = 50;
const MAX_IMAGES = 20;

interface BoardRef { id: number; key: string; shopId: number | null }

async function myShopId(actor: UserActor): Promise<number | null> {
  if (!actor.roles.includes('SUPPLIER')) return null;
  const s = await db.supplierShop.findFirst({ where: { userId: actor.id, isActive: true }, select: { id: true } });
  return s?.id ?? null;
}

/** Баганад сонгож болох хүмүүс (самбар хуудас нээх эрхтэй роль). Супер админ үргэлж бүгдийг харна */
const VIEWER_ROLES: Role[] = ['PURCHASER', 'MARKETING', 'MARKETING_LEAD', 'WAREHOUSE', 'ADMIN'];

interface Rights { view: boolean; edit: boolean; price: boolean; receipt: boolean; columns: boolean; cols: Set<number> | null }

/** Компанийн самбарт энэ хэрэглэгчид сонгогдсон баганууд */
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
    return { view, edit: view, price: view && r.includes('PURCHASER'), receipt: view && canOperateStock(r), columns: false, cols };
  }
  const shop = b.shopId !== null ? await myShopId(actor) : null;
  const own = b.shopId !== null && shop === b.shopId;
  const edit = has(r, SA) || own;
  const view = edit || has(r, VIEW_ALL);
  return { view, edit, price: edit, receipt: view && canOperateStock(r), columns: edit, cols: null };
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
  for (const b of boards) {
    if (b.shopId !== null && !sm.get(b.shopId)?.isActive) continue;
    const x = await rights(actor, b);
    if (x.view) out.push({ id: b.id, name: b.shopId === null ? brandText(brand) : sm.get(b.shopId)!.name, kind: b.shopId === null ? 'company' : 'shop', edit: x.edit });
  }
  out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'company' ? -1 : 1));
  const all = has(actor.roles, [...SA, 'ADMIN', 'WAREHOUSE', ...MARKETING]);
  if (!out.length && !all) throw forbidden('Танд харагдах багана одоогоор алга — Супер админ сонгож өгнө');
  return { boards: out, all };
}

type CardRow = Prisma.BoardCardGetPayload<{ include: { images: true; _count: { select: { comments: true; images: true } } } }>;
const cardInclude = {
  images: { where: { deletedAt: null }, orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }], take: 1 },
  _count: { select: { comments: true, images: { where: { deletedAt: null } } } },
};

function cardView(c: CardRow, price: boolean) {
  const cover = c.images[0];
  return {
    id: c.id, columnId: c.columnId, title: c.title, qty: c.qty, link: c.link, isNew: c.isNew, hasNote: !!c.note,
    createdAt: c.createdAt, createdByName: c.createdByName,
    cover: cover ? { sm: boardMediaUrl(cover.fileKey, 'sm'), md: boardMediaUrl(cover.fileKey, 'md'), w: cover.width, h: cover.height } : null,
    images: c._count.images, comments: c._count.comments,
    receipt: c.receiptId ? { id: c.receiptId, qty: c.receiptQty, at: c.receiptAt, by: c.receiptByName } : null,
    ...(price ? { price: c.price, cargo: c.cargo } : {}),
  };
}

const activeCards = (columnId: number) => ({ columnId, archivedAt: null });

/** Самбар: баганууд + багана бүрийн эхний 50 карт */
export async function getBoard(actor: UserActor, boardId: number) {
  const b = await boardOf(boardId);
  const x = await need(actor, b, 'view');
  const [all, rev] = await Promise.all([
    db.boardColumn.findMany({ where: { boardId, archivedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    db.board.findUniqueOrThrow({ where: { id: boardId }, select: { rev: true } }),
  ]);
  const cols = all.filter((c) => colOk(x, c.id));
  // Супер админд: багана бүр хэнд харагдах (компанийн самбар)
  const viewers = b.key === 'company' && x.columns ? await columnViewerNames(cols.map((c) => c.id)) : null;
  const columns = await Promise.all(cols.map(async (c) => {
    const [cards, total] = await Promise.all([
      db.boardCard.findMany({ where: activeCards(c.id), orderBy: [{ position: 'asc' }, { id: 'asc' }], take: CARDS_PAGE, include: cardInclude }),
      db.boardCard.count({ where: activeCards(c.id) }),
    ]);
    return { id: c.id, name: c.name, total, cards: cards.map((k) => cardView(k, x.price)), ...(viewers ? { viewers: viewers.get(c.id) ?? [] } : {}) };
  }));
  return { id: b.id, rev: rev.rev, rights: pub(x), company: b.key === 'company', columns };
}

/** Баганын дараагийн картууд (доош гүйлгэхэд) */
export async function columnCards(actor: UserActor, columnId: number, offset: number) {
  const col = await db.boardColumn.findUnique({ where: { id: columnId } });
  if (!col) throw notFound('Багана олдсонгүй');
  const x = await need(actor, await boardOf(col.boardId), 'view');
  if (col.archivedAt || !colOk(x, col.id)) throw forbidden('Энэ баганыг харах эрхгүй');
  const skip = Math.max(0, Math.min(Number(offset) || 0, 1_000_000));
  const cards = await db.boardCard.findMany({ where: activeCards(columnId), orderBy: [{ position: 'asc' }, { id: 'asc' }], skip, take: CARDS_PAGE, include: cardInclude });
  return { cards: cards.map((k) => cardView(k, x.price)) };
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

/** «👁 Хэнд харагдах»: сонгож болох хүмүүс + одоо сонгогдсон (Супер админ, компанийн самбар) */
export async function columnViewers(actor: UserActor, columnId: unknown) {
  const { col, b } = await columnFor(actor, columnId);
  if (b.key !== 'company') throw badRequest('Зөвхөн компанийн самбарын баганад');
  const [users, sel] = await Promise.all([
    db.user.findMany({ where: { isActive: true, roles: { hasSome: VIEWER_ROLES }, NOT: { roles: { has: 'SUPER_ADMIN' } } }, select: { id: true, name: true, roles: true }, orderBy: { name: 'asc' } }),
    db.boardColumnViewer.findMany({ where: { columnId: col.id }, select: { userId: true } }),
  ]);
  return { column: { id: col.id, name: col.name }, users, selected: sel.map((x) => x.userId) };
}

export async function setColumnViewers(actor: UserActor, input: { columnId?: unknown; userIds?: unknown }) {
  const { col, b } = await columnFor(actor, input.columnId);
  if (b.key !== 'company') throw badRequest('Зөвхөн компанийн самбарын баганад');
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
  if ('link' in input) d.link = str(input.link, 1000);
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
  const title = String(d.title ?? '');
  if (!title && !input.withImage) throw badRequest('Картын нэр бичнэ үү (эсвэл зураг Ctrl+V)');
  return inTx(async (tx) => {
    await lockBoard(tx, b.id);
    const last = await tx.boardCard.aggregate({ where: activeCards(col.id), _max: { position: true } });
    const c = await tx.boardCard.create({
      data: {
        boardId: b.id, columnId: col.id, position: (last._max.position ?? 0) + 1024, title,
        qty: (d.qty as number | null | undefined) ?? null, link: String(d.link ?? ''), note: String(d.note ?? ''), isNew: !!d.isNew,
        price: String(d.price ?? ''), cargo: String(d.cargo ?? ''), createdById: actor.id, createdByName: actor.name,
      },
    });
    await bump(tx, b.id);
    await writeAudit(actor, 'board.card_added', 'BoardCard', String(c.id), { boardId: b.id, column: col.name, title }, tx, ['board']);
    return { id: c.id };
  });
}

async function cardFor(actor: UserActor, cardId: unknown, what: 'view' | 'edit') {
  const card = await db.boardCard.findUnique({ where: { id: cleanId(cardId, 'Карт') } });
  if (!card) throw notFound('Карт олдсонгүй');
  const b = await boardOf(card.boardId);
  // Маркетинг «Бүх бараа»-аас нийлүүлэгчийн картыг нээж харна (үнэгүй, засахгүй)
  if (what === 'view' && b.key !== 'company' && has(actor.roles, MARKETING) && !(await rights(actor, b)).view) {
    return { card, b, x: { view: true, edit: false, price: false, receipt: false, columns: false, cols: null } as Rights };
  }
  const x = await need(actor, b, what);
  if (!colOk(x, card.columnId)) throw forbidden('Энэ картыг харах эрхгүй');
  return { card, b, x };
}

const LABELS: Record<string, string> = { title: 'Нэр', qty: 'Тоо', link: 'Линк', note: 'Тайлбар', price: 'Үнэ', cargo: 'Карго', isNew: 'Шинэ бараа' };

export async function updateCard(actor: UserActor, cardId: unknown, input: Record<string, unknown>) {
  const { card, b, x } = await cardFor(actor, cardId, 'edit');
  const d = cardFields(input, x.price);
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(d)) {
    const before = (card as unknown as Record<string, unknown>)[k];
    if (before !== v) changes[LABELS[k] ?? k] = { from: before, to: v };
  }
  if (!Object.keys(changes).length) return { ok: true };
  if (!String(d.title ?? card.title) && !(await db.boardCardImage.count({ where: { cardId: card.id, deletedAt: null } }))) throw badRequest('Картын нэр бичнэ үү');
  await inTx(async (tx) => {
    await tx.boardCard.update({ where: { id: card.id }, data: { ...d, version: { increment: 1 } } });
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
    await tx.boardCard.update({ where: { id: card.id }, data: { columnId: to.id, position, version: { increment: 1 } } });
    await bump(tx, b.id);
    if (to.id !== card.columnId) {
      const from = await tx.boardColumn.findUnique({ where: { id: card.columnId }, select: { name: true } });
      await writeAudit(actor, 'board.card_moved', 'BoardCard', String(card.id), { title: card.title, from: from?.name ?? null, to: to.name }, tx, ['board']);
    }
  });
  return { ok: true };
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
  return { total, page: p, pageSize: 30, items: items.map((c) => ({ ...cardView(c, x.price), archivedAt: c.archivedAt, archivedByName: c.archivedByName })) };
}

const PRICE_KEYS = ['Үнэ', 'Карго'];

/** Картын дэлгэрэнгүй: бүх зураг, сэтгэгдэл, түүх */
export async function cardDetail(actor: UserActor, cardId: unknown) {
  const { card, x } = await cardFor(actor, cardId, 'view');
  const [images, comments, history, column] = await Promise.all([
    db.boardCardImage.findMany({ where: { cardId: card.id, deletedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    db.boardCardComment.findMany({ where: { cardId: card.id }, orderBy: { id: 'asc' }, take: 200 }),
    db.auditLog.findMany({ where: { entityType: 'BoardCard', entityId: String(card.id) }, orderBy: { id: 'desc' }, take: 100, select: { id: true, action: true, actorName: true, at: true, details: true } }),
    db.boardColumn.findUnique({ where: { id: card.columnId }, select: { name: true } }),
  ]);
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
      id: card.id, boardId: card.boardId, columnId: card.columnId, columnName: column?.name ?? '', title: card.title, qty: card.qty, link: card.link, note: card.note, isNew: card.isNew,
      createdAt: card.createdAt, createdByName: card.createdByName, archivedAt: card.archivedAt, version: card.version,
      receipt: card.receiptId ? { id: card.receiptId, qty: card.receiptQty, at: card.receiptAt, by: card.receiptByName } : null,
      ...(x.price ? { price: card.price, cargo: card.cargo } : {}),
    },
    rights: pub(x),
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

/** /board-media зураг харах эрх: тэр картын самбарыг харах, эсвэл «Бүх бараа» харах */
export async function canSeeImage(actor: UserActor, cardId: number) {
  const card = await db.boardCard.findUnique({ where: { id: cardId }, select: { boardId: true, columnId: true } });
  if (!card) return false;
  if (has(actor.roles, SA)) return true;
  const b = await boardOf(card.boardId);
  if (b.key !== 'company' && has(actor.roles, ['ADMIN', 'WAREHOUSE', ...MARKETING])) return true;
  const x = await rights(actor, b);
  return x.view && colOk(x, card.columnId);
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

export async function allCards(actor: UserActor, p: { q?: string; page?: number }) {
  if (!has(actor.roles, [...SA, 'ADMIN', 'WAREHOUSE', ...MARKETING])) throw forbidden();
  await ensureBoards();
  const page = Math.max(1, Math.min(Number(p.page) || 1, 10_000));
  const q = String(p.q ?? '').trim().slice(0, 100);
  const shops = await db.supplierShop.findMany({ select: { id: true, name: true, isActive: true } });
  const sm = new Map(shops.map((s) => [s.id, s]));
  const boards = (await db.board.findMany({ select: { id: true, shopId: true } })).filter((b) => b.shopId === null || sm.get(b.shopId)?.isActive);
  const brand = brandText(await getBrand());
  const bn = new Map(boards.map((b) => [b.id, b.shopId === null ? brand : sm.get(b.shopId)!.name]));
  // Компанийн самбараас зөвхөн тэр хүнд сонгогдсон баганы бараа (#229b, эзэн: маркетинг «ирсэн бэлэн бараа» баганыг л харна)
  const company = boards.find((b) => b.shopId === null);
  const shopIds = boards.filter((b) => b.shopId !== null).map((b) => b.id);
  const mine = company && !has(actor.roles, SA) ? [...(await myColumns(actor, company.id))] : null;
  const where: Prisma.BoardCardWhereInput = {
    archivedAt: null, column: { archivedAt: null },
    AND: [{ OR: [{ boardId: { in: shopIds } }, ...(company ? [mine ? { boardId: company.id, columnId: { in: mine } } : { boardId: company.id }] : [])] }],
    ...(q ? { OR: [{ title: { contains: q, mode: 'insensitive' } }, { link: { contains: q, mode: 'insensitive' } }] } : {}),
  };
  const [items, total] = await Promise.all([
    db.boardCard.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * 40, take: 40, include: { ...cardInclude, column: { select: { name: true } } } }),
    db.boardCard.count({ where }),
  ]);
  return {
    total, page, pageSize: 40,
    items: items.map((c) => ({ ...cardView(c, false), boardName: bn.get(c.boardId) ?? '', columnName: c.column.name })),
  };
}
