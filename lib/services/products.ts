import { Prisma, type ProductStatus } from '@prisma/client';
import { db } from '../db';
import { writeAudit } from '../audit';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { canChangeProductCode, canChangeProductStatus, canEdit, canSearchProducts, canSeeCost, canView } from '../permissions';
import { productStockTotals } from './stock/views';
import { availableFor, STATUS_LABEL as ORDER_STATUS_LABEL } from './orders/core';
import { mediaUrl } from '../storage';
import {
  cleanAxis, cleanProductCode, comboKey, combos, reasonProblem, suggestNextCode, variantCode, variantLabel, type Combo,
} from '../catalog/variants';
import type { UserActor } from './users';
import { applyCodePrefix } from './supplier';

export const PRODUCT_PAGE_SIZE = 50;

export const STATUS_LABEL: Record<ProductStatus, string> = {
  ACTIVE: 'Идэвхтэй',
  DISCONTINUED: 'Зогсоосон',
  ARCHIVED: 'Архив',
};

// ───────────────────────── туслах ─────────────────────────

function assertView(actor: UserActor) {
  if (!canView(actor.roles, 'products')) throw forbidden();
}
function assertEdit(actor: UserActor) {
  if (!canEdit(actor.roles, 'products')) throw forbidden('Танд бараа засах эрх байхгүй');
}

function cleanName(v: unknown): string {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (s.length < 2) throw badRequest('Барааны нэр дор хаяж 2 тэмдэгт байх ёстой');
  if (s.length > 150) throw badRequest('Барааны нэр хэт урт байна');
  return s;
}

function cleanDescription(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (s.length > 3000) throw badRequest('Тайлбар хэт урт байна');
  return s || null;
}

function cleanMoney(v: unknown, label: string, opts: { allowZero?: boolean; nullable?: boolean } = {}): number | null {
  if ((v === null || v === undefined || v === '') && opts.nullable) return null;
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/[\s,₮]/g, ''));
  if (!Number.isInteger(n)) throw badRequest(`${label} бүхэл тоо (төгрөг) байх ёстой`);
  if (n < 0 || (!opts.allowZero && n === 0)) throw badRequest(`${label} 0-ээс их байх ёстой`);
  if (n > 1_000_000_000) throw badRequest(`${label} хэт их байна`);
  return n;
}

function cleanRefId(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw badRequest('Буруу сонголт');
  return n;
}

function cleanCode(v: unknown): string {
  const c = cleanProductCode(v);
  if (!c) throw badRequest('Код 1–40 тэмдэгт, хоосон зайгүй байх ёстой');
  return c;
}

function uniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}

async function assertRefsExist(categoryId: number | null, seasonId: number | null) {
  if (categoryId !== null && !(await db.category.findUnique({ where: { id: categoryId } }))) throw badRequest('Ангилал олдсонгүй');
  if (seasonId !== null && !(await db.season.findUnique({ where: { id: seasonId } }))) throw badRequest('Улирал олдсонгүй');
}

const FULL_INCLUDE = {
  category: { select: { id: true, name: true, color: true } },
  season: { select: { id: true, name: true } },
  variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
  images: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
} satisfies Prisma.ProductInclude;

type FullProduct = Prisma.ProductGetPayload<{ include: typeof FULL_INCLUDE }>;

/** API хариу: өртгийг зөвхөн эрхтэй хүнд (шийдвэр #26) */
export function serializeProduct(p: FullProduct, roles: UserActor['roles']) {
  const showCost = canSeeCost(roles);
  return {
    id: p.id, code: p.code, name: p.name, description: p.description, links: p.links,
    category: p.category, season: p.season,
    price: p.price, ...(showCost ? { costPrice: p.costPrice } : {}), deliveryIncluded: p.deliveryIncluded,
    status: p.status, statusLabel: STATUS_LABEL[p.status], statusNote: p.statusNote,
    colors: p.colors, sizes: p.sizes, version: p.version,
    createdAt: p.createdAt, updatedAt: p.updatedAt,
    variants: p.variants.map((v) => ({
      id: v.id, code: v.code, color: v.color, size: v.size, label: variantLabel(v),
      priceOverride: v.priceOverride, price: v.priceOverride ?? p.price, isActive: v.isActive,
    })),
    images: p.images.map((i) => ({
      id: i.id, color: i.color, isMain: i.isMain, sortOrder: i.sortOrder, width: i.width, height: i.height,
      sm: mediaUrl(i.fileKey, 'sm'), md: mediaUrl(i.fileKey, 'md'), lg: mediaUrl(i.fileKey, 'lg'),
    })),
  };
}

async function loadFull(id: number): Promise<FullProduct> {
  if (!Number.isInteger(id) || id <= 0) throw notFound('Бараа олдсонгүй');
  const p = await db.product.findUnique({ where: { id }, include: FULL_INCLUDE });
  if (!p) throw notFound('Бараа олдсонгүй');
  return p;
}

// ───────────────────────── жагсаалт ─────────────────────────

export interface ListParams {
  q?: string;
  categoryId?: number;
  seasonId?: number;
  /** #238 unboosted: идэвхтэй, Барааны гарцад одоо бүүст 0 */
  status?: 'live' | 'active' | 'discontinued' | 'archived' | 'all' | 'unboosted';
  /** #210 (эзэн): үлдэгдлээр эрэмбэлэх — агуулахуудын нийт үлдэгдэл (жагсаалтын «Үлдэгдэл» багана) */
  sort?: 'stock_desc' | 'stock_asc';
  /** #240 бүүстээр: none = 0, 1, 2, 3 = 3+, never = анх орлогоос хойш захиалгагүй (бүүст 0) */
  boost?: 'none' | '1' | '2' | '3' | 'never';
  page?: number;
}

/**
 * #238 (эзэн): барааны линк = Татах самбар (аль ч самбар, архивласан ч) дээрх тэр барааны линктэй хамгийн сүүлд засварласан картын линкүүд.
 * Линк нэг л газар (картад) хадгалагдана. Зөвхөн http(s).
 */
export async function productLinks(productIds: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (!productIds.length) return out;
  // #241: барааны өөрийн линк (Бараа хуудас / Trello-гоос бичсэн) эхэнд; хоосон бол сүүлийн картын линк
  for (const p of await db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, links: true } })) if (p.links.length) out.set(p.id, p.links);
  productIds = productIds.filter((id) => !out.has(id));
  if (!productIds.length) return out;
  const rows = await db.$queryRaw<{ productId: number; links: string[]; link: string }[]>`
    SELECT DISTINCT ON ("productId") "productId", links, link FROM "BoardCard"
    WHERE "productId" = ANY(${productIds}::int[]) AND (cardinality(links) > 0 OR link <> '')
    ORDER BY "productId", "updatedAt" DESC, id DESC`;
  for (const r of rows) {
    const ls = (r.links.length ? r.links : [r.link]).map((x) => x.trim()).filter((x) => /^https?:\/\//i.test(x));
    if (ls.length) out.set(r.productId, ls);
  }
  return out;
}

/**
 * #240 (эзэн): «Огт бүүстлээгүй» — орлого орсон, анхны орлогоос хойш нэг ч захиалга (цуцалсан ч) үүсээгүй бараа.
 * Бүх агуулахын RECEIPT-ийг уншдаг тул 60 секунд кэшлэнэ.
 */
let neverCache: { at: number; ids: number[] } | null = null;
export async function neverSoldIds(fresh = false): Promise<number[]> {
  if (!fresh && neverCache && Date.now() - neverCache.at < 60_000) return neverCache.ids;
  const rows = await db.$queryRaw<{ pid: number }[]>`
    WITH fr AS (
      SELECT v."productId" AS pid, min(m.at) AS at FROM "StockMove" m JOIN "ProductVariant" v ON v.id = m."variantId"
      WHERE m.type = 'RECEIPT' GROUP BY 1)
    SELECT fr.pid FROM fr WHERE NOT EXISTS (
      SELECT 1 FROM "ProductVariant" v2 JOIN "OrderLine" l ON l."variantId" = v2.id JOIN "Order" o ON o.id = l."orderId"
      WHERE v2."productId" = fr.pid AND o."createdAt" >= fr.at)`;
  neverCache = { at: Date.now(), ids: rows.map((r) => r.pid) };
  return neverCache.ids;
}

export async function listProducts(actor: UserActor, params: ListParams) {
  assertView(actor);
  const and: Prisma.ProductWhereInput[] = [];
  const q = params.q?.trim();
  if (q) {
    and.push({ OR: [
      { code: { contains: q, mode: 'insensitive' } },
      { name: { contains: q, mode: 'insensitive' } },
      { variants: { some: { code: { contains: q, mode: 'insensitive' } } } },
    ] });
  }
  if (params.categoryId) and.push({ categoryId: params.categoryId });
  if (params.seasonId) and.push({ seasonId: params.seasonId });
  const st = params.status ?? 'live';
  if (st === 'live') and.push({ status: { in: ['ACTIVE', 'DISCONTINUED'] } });
  if (st === 'active') and.push({ status: 'ACTIVE' });
  if (st === 'discontinued') and.push({ status: 'DISCONTINUED' });
  if (st === 'archived') and.push({ status: 'ARCHIVED' });
  // #238: хуучин «unboosted» таб = идэвхтэй + бүүстгүй
  if (st === 'unboosted') { and.push({ status: 'ACTIVE' }); if (!params.boost) params = { ...params, boost: 'none' }; }
  // #240 (эзэн): бүүстээр шүүх — 1 Active кампанит = 1 бүүст (ProductMarketing.zones)
  const bf = params.boost;
  if (bf) {
    if (bf === 'none' || bf === 'never') {
      const boosted = (await db.productMarketing.findMany({ where: { zones: { gt: 0 } }, select: { productId: true } })).map((x) => x.productId);
      if (boosted.length) and.push({ id: { notIn: boosted } });
      if (bf === 'never') and.push({ id: { in: await neverSoldIds() } });
      if (!params.sort) params = { ...params, sort: 'stock_desc' };
    } else {
      const zones = bf === '3' ? { gte: 3 } : Number(bf);
      and.push({ id: { in: (await db.productMarketing.findMany({ where: { zones }, select: { productId: true } })).map((x) => x.productId) } });
    }
  }
  const where: Prisma.ProductWhereInput = and.length ? { AND: and } : {};

  const page = Math.max(1, Math.min(10000, Math.floor(params.page ?? 1)));
  const showCost = canSeeCost(actor.roles);
  const select = {
        id: true, code: true, name: true, price: true, costPrice: true, status: true, colors: true, sizes: true, updatedAt: true,
        category: { select: { id: true, name: true, color: true } },
        season: { select: { id: true, name: true } },
        images: { orderBy: [{ sortOrder: 'asc' as const }, { createdAt: 'asc' as const }], select: { fileKey: true, color: true, isMain: true } },
        variants: { orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }], select: { id: true, code: true, color: true, size: true, priceOverride: true, isActive: true } },
      } satisfies Prisma.ProductSelect;
  let total: number; let rows: Prisma.ProductGetPayload<{ select: typeof select }>[];
  if (params.sort === 'stock_desc' || params.sort === 'stock_asc') {
    // Шүүлтүүрт тохирох барааны id → агуулахын нийт үлдэгдлээр нэг бүлэглэсэн асуулгаар эрэмбэлээд хуудаслана
    const ids = (await db.product.findMany({ where, select: { id: true } })).map((r) => r.id);
    total = ids.length;
    const dir = params.sort === 'stock_desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
    const pageIds = ids.length ? (await db.$queryRaw<{ id: number }[]>`
      SELECT p.id FROM unnest(${ids}::int[]) AS p(id)
      LEFT JOIN (SELECT v."productId", sum(b.qty)::int AS q FROM "StockBalance" b
                 JOIN "StockLocation" l ON l.id = b."locationId" AND l.kind = 'WAREHOUSE'
                 JOIN "ProductVariant" v ON v.id = b."variantId" WHERE v."productId" = ANY(${ids}::int[]) GROUP BY 1) s ON s."productId" = p.id
      ORDER BY COALESCE(s.q, 0) ${dir}, p.id DESC
      OFFSET ${(page - 1) * PRODUCT_PAGE_SIZE} LIMIT ${PRODUCT_PAGE_SIZE}`).map((r) => r.id) : [];
    const pos = new Map(pageIds.map((id, i) => [id, i]));
    rows = (await db.product.findMany({ where: { id: { in: pageIds } }, select })).sort((a, b) => pos.get(a.id)! - pos.get(b.id)!);
  } else [total, rows] = await Promise.all([
    db.product.count({ where }),
    db.product.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * PRODUCT_PAGE_SIZE,
      take: PRODUCT_PAGE_SIZE,
      select,
    }),
  ]);
  // Үлдэгдэл (Модуль 2): агуулахуудын нийт ба захиалах боломжтой
  const ids = rows.map((r) => r.id);
  const [stock, links, pm] = await Promise.all([productStockTotals(ids), productLinks(ids),
    ids.length ? db.productMarketing.findMany({ where: { productId: { in: ids }, zones: { gt: 0 } }, select: { productId: true, zones: true } }) : Promise.resolve([])]);
  const boostOf = new Map(pm.map((x) => [x.productId, x.zones]));
  return {
    total, page, pageSize: PRODUCT_PAGE_SIZE,
    items: rows.map((r) => ({
      stock: { total: stock.get(r.id)?.total ?? 0, available: stock.get(r.id)?.available ?? 0, driver: stock.get(r.id)?.driver ?? 0 },
      id: r.id, code: r.code, name: r.name, price: r.price, ...(showCost ? { costPrice: r.costPrice } : {}),
      status: r.status, statusLabel: STATUS_LABEL[r.status], category: r.category, season: r.season,
      // Ганц өнгө/хэмжээтэй бол энгийн бараа: доор нь хувилбарын мөр гаргахгүй, өнгө/хэмжээг өөр дээр нь харуулна (#34)
      variantCount: r.variants.filter((v) => v.isActive).length, hasVariants: r.variants.length > 1,
      attrs: r.variants.length === 1 && r.colors.length + r.sizes.length > 0 ? variantLabel(r.variants[0]!) : null,
      thumb: (() => { const m = r.images.find((i) => i.isMain) ?? r.images[0]; return m ? mediaUrl(m.fileKey, 'sm') : null; })(),
      updatedAt: r.updatedAt,
      // #238: Татах самбарын хамгийн сүүлийн картын линкүүд (линкийг самбарт тавина)
      links: links.get(r.id) ?? [],
      // #240: одоогийн бүүстийн тоо (Active кампанит)
      boost: boostOf.get(r.id) ?? 0,
      // Жагсаалтад бараа бүрийн доор догол мөрөөр харуулах хувилбарууд (#32)
      variants: r.variants.length > 1 ? r.variants.map((v) => {
        const img = v.color ? r.images.find((i) => i.color === v.color) : undefined;
        return {
          id: v.id, code: v.code, color: v.color, size: v.size, label: variantLabel(v), isActive: v.isActive,
          price: v.priceOverride ?? r.price, priceOverride: v.priceOverride !== null,
          stock: stock.get(r.id)?.byVariant.get(v.id) ?? { total: 0, available: 0, driver: 0 },
          thumb: img ? mediaUrl(img.fileKey, 'sm') : null,
        };
      }) : [],
    })),
  };
}

export async function getProduct(actor: UserActor, id: number) {
  assertView(actor);
  return withLinks(serializeProduct(await loadFull(id), actor.roles));
}
/** #241: засварын цонхонд — барааны линк (хоосон бол сүүлийн картынх; хадгалбал бараанд бичигдэнэ) */
async function withLinks<T extends { id: number; links: string[] }>(x: T): Promise<T> {
  return { ...x, links: (await productLinks([x.id])).get(x.id) ?? [] };
}

// ───────────────────────── шинэ бараа ─────────────────────────

export interface ProductInput {
  code?: unknown; name?: unknown; description?: unknown; categoryId?: unknown; seasonId?: unknown;
  price?: unknown; costPrice?: unknown; colors?: unknown; sizes?: unknown; deliveryIncluded?: unknown;
  /** #241: 5 хүртэл http(s) линк */
  links?: unknown;
}

/** #241: линк — http(s), 1000 тэмдэгт, 5 хүртэл, давхардалгүй */
export function cleanLinks(v: unknown): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const u = String(x ?? '').trim().slice(0, 1000);
    if (!u) continue;
    if (!/^https?:\/\/\S+$/i.test(u)) throw badRequest('Линк https:// -ээр эхэлсэн байх ёстой');
    if (!out.includes(u)) out.push(u);
  }
  if (out.length > 5) throw badRequest('5 хүртэл линк');
  return out;
}

export async function createProduct(actor: UserActor, input: ProductInput) {
  assertEdit(actor);
  const code = cleanCode(input.code);
  const name = cleanName(input.name);
  const description = cleanDescription(input.description);
  const categoryId = cleanRefId(input.categoryId);
  const seasonId = cleanRefId(input.seasonId);
  const price = cleanMoney(input.price, 'Үнэ')!;
  let costPrice: number | null = null;
  if (input.costPrice !== undefined && input.costPrice !== null && input.costPrice !== '') {
    // Анх бүртгэхэд барааг үүсгэх эрхтэй хүн бүр өртөг оруулж болно; дараа нь засах, харах нь зөвхөн СА/А (#32)
    costPrice = cleanMoney(input.costPrice, 'Өртөг', { allowZero: true });
  }
  const colors = cleanAxis(input.colors);
  const sizes = cleanAxis(input.sizes);
  const links = cleanLinks(input.links);
  await assertRefsExist(categoryId, seasonId);

  const list = combos(colors, sizes);
  try {
    const p = await db.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          code, name, description, categoryId, seasonId, price, costPrice, colors, sizes, links, deliveryIncluded: input.deliveryIncluded !== false,
          createdById: actor.id, updatedById: actor.id,
          variants: { create: list.map((c, i) => ({ code: variantCode(code, c), color: c.color, size: c.size, sortOrder: i })) },
        },
        include: FULL_INCLUDE,
      });
      await writeAudit(actor, 'product.created', 'Product', String(created.id), {
        code, name, price, colors, sizes, variants: list.length,
        ...(costPrice !== null ? { costPrice } : {}),
      }, tx, ['created']);
      // #253: кодын эхлэл нийлүүлэгчийнх бол өнөөдрөөс автоматаар оноогдоно
      await applyCodePrefix(tx, actor, created.id, null, code);
      return created;
    });
    return serializeProduct(p, actor.roles);
  } catch (e) {
    if (uniqueViolation(e)) throw conflict(`"${code}" кодтой бараа (эсвэл хувилбар) аль хэдийн бүртгэлтэй байна`, 'code_taken');
    throw e;
  }
}

// ───────────────────────── засвар (тайлбартай, шийдвэр #29) ─────────────────────────

export interface UpdateInput extends ProductInput {
  /** [{id, priceOverride, isActive}] — хувилбар тус бүрийн тохиргоо */
  variants?: unknown;
  /** Аудит Б12: [{axis:'color'|'size', from, to}] — өнгө / хэмжээний НЭР солих (үлдэгдэл, захиалга хувилбартайгаа хамт шилжинэ) */
  renames?: unknown;
}

type Change = { from: unknown; to: unknown };

export async function updateProduct(actor: UserActor, id: number, input: UpdateInput, opts: { reason: unknown; version: unknown }) {
  assertEdit(actor);
  const version = Number(opts.version);
  if (!Number.isInteger(version)) throw badRequest('Хувилбарын дугаар алга', 'version_required');

  const p = await loadFull(id);
  if (p.version !== version) throw conflict('Энэ барааг өөр хүн дөнгөж сая засчихсан байна. Хуудсаа дахин ачаалаад, өөрчлөлтөө дахин хийнэ үү.', 'stale');

  const changes: Record<string, Change> = {};
  const tags = new Set<string>();
  const data: Prisma.ProductUpdateInput = {};

  // Код (зөвхөн админ, #28)
  let newCode = p.code;
  if (input.code !== undefined) {
    const c = cleanCode(input.code);
    if (c !== p.code) {
      if (!canChangeProductCode(actor.roles)) throw forbidden('Барааны кодыг зөвхөн Супер админ, Админ солино');
      newCode = c; data.code = c; changes.code = { from: p.code, to: c }; tags.add('code');
    }
  }
  if (input.name !== undefined) {
    const v = cleanName(input.name);
    if (v !== p.name) { data.name = v; changes.name = { from: p.name, to: v }; tags.add('info'); }
  }
  if (input.description !== undefined) {
    const v = cleanDescription(input.description);
    if (v !== p.description) { data.description = v; changes.description = { from: p.description, to: v }; tags.add('info'); }
  }
  if (typeof input.deliveryIncluded === 'boolean' && input.deliveryIncluded !== p.deliveryIncluded) {
    data.deliveryIncluded = input.deliveryIncluded; changes.deliveryIncluded = { from: p.deliveryIncluded, to: input.deliveryIncluded }; tags.add('price');
  }
  let categoryId = p.categoryId;
  let seasonId = p.seasonId;
  if (input.categoryId !== undefined) {
    const v = cleanRefId(input.categoryId);
    if (v !== p.categoryId) { categoryId = v; data.category = v ? { connect: { id: v } } : { disconnect: true }; changes.category = { from: p.category?.name ?? null, to: v }; tags.add('category'); }
  }
  if (input.seasonId !== undefined) {
    const v = cleanRefId(input.seasonId);
    if (v !== p.seasonId) { seasonId = v; data.season = v ? { connect: { id: v } } : { disconnect: true }; changes.season = { from: p.season?.name ?? null, to: v }; tags.add('season'); }
  }
  await assertRefsExist(categoryId !== p.categoryId ? categoryId : null, seasonId !== p.seasonId ? seasonId : null);
  if (changes.category) changes.category.to = categoryId ? (await db.category.findUnique({ where: { id: categoryId } }))?.name : null;
  if (changes.season) changes.season.to = seasonId ? (await db.season.findUnique({ where: { id: seasonId } }))?.name : null;

  if (input.price !== undefined) {
    const v = cleanMoney(input.price, 'Үнэ')!;
    if (v !== p.price) { data.price = v; changes.price = { from: p.price, to: v }; tags.add('price'); }
  }
  if (input.costPrice !== undefined) {
    const v = cleanMoney(input.costPrice, 'Өртөг', { allowZero: true, nullable: true });
    if (v !== p.costPrice) {
      if (!canSeeCost(actor.roles)) throw forbidden('Өртөг засах эрхгүй');
      data.costPrice = v; changes.costPrice = { from: p.costPrice, to: v }; tags.add('cost');
    }
  }

  // #241: линк (Trello-гийн ERP бараатай картад ч шууд харагдана)
  if (input.links !== undefined) {
    const v = cleanLinks(input.links);
    if (JSON.stringify(v) !== JSON.stringify(p.links)) { data.links = { set: v }; changes.links = { from: p.links, to: v }; tags.add('info'); }
  }

  // Хувилбарын тэнхлэгүүд
  const colors = input.colors !== undefined ? cleanAxis(input.colors) : p.colors;
  const sizes = input.sizes !== undefined ? cleanAxis(input.sizes) : p.sizes;
  const axesChanged = colors.join('\u0001') !== p.colors.join('\u0001') || sizes.join('\u0001') !== p.sizes.join('\u0001');
  if (axesChanged) {
    data.colors = { set: colors }; data.sizes = { set: sizes };
    changes.colors = { from: p.colors, to: colors }; changes.sizes = { from: p.sizes, to: sizes }; tags.add('variant');
  }

  // Аудит Б12: нэр солих — тэр хувилбарууд (үлдэгдэл, захиалга) шинэ нэрээ авна, шинэ хоосон хувилбар үүсэхгүй
  const lc = (x: string) => x.toLocaleLowerCase('mn');
  const renamed = new Set<number>();
  const colorRenames: { from: string; to: string }[] = [];
  const renameList = Array.isArray(input.renames) ? (input.renames as Record<string, unknown>[]).slice(0, 20) : [];
  for (const r of renameList) {
    const axis = r?.axis === 'size' ? 'size' : r?.axis === 'color' ? 'color' : null;
    const from = String(r?.from ?? '').trim(); const to = String(r?.to ?? '').trim();
    const oldAxis = axis === 'size' ? p.sizes : p.colors; const newAxis = axis === 'size' ? sizes : colors;
    if (!axis || !from || !to || !oldAxis.some((x) => lc(x) === lc(from)) || !newAxis.some((x) => lc(x) === lc(to)) || newAxis.some((x) => lc(x) === lc(from)) || oldAxis.some((x) => lc(x) === lc(to))) {
      throw badRequest('Нэр солих мэдээлэл буруу байна', 'bad_rename');
    }
    const exact = newAxis.find((x) => lc(x) === lc(to))!;
    for (const v of p.variants) if (lc(v[axis]) === lc(from)) { v[axis] = exact; renamed.add(v.id); }
    if (axis === 'size') p.sizes = p.sizes.map((x) => (lc(x) === lc(from) ? exact : x)); else { p.colors = p.colors.map((x) => (lc(x) === lc(from) ? exact : x)); colorRenames.push({ from, to: exact }); }
    changes[`Нэр солив (${axis === 'size' ? 'хэмжээ' : 'өнгө'})`] = { from, to: exact };
  }

  // Хувилбар тус бүрийн үнэ / идэвх
  const variantPatches = new Map<number, { priceOverride?: number | null; isActive?: boolean }>();
  if (input.variants !== undefined) {
    if (!Array.isArray(input.variants)) throw badRequest('Хувилбарын өгөгдөл буруу');
    for (const raw of input.variants as Record<string, unknown>[]) {
      const vid = Number(raw?.id);
      if (!p.variants.some((v) => v.id === vid)) throw badRequest('Хувилбар олдсонгүй');
      const patch: { priceOverride?: number | null; isActive?: boolean } = {};
      if ('priceOverride' in raw) patch.priceOverride = cleanMoney(raw.priceOverride, 'Хувилбарын үнэ', { nullable: true });
      if ('isActive' in raw) patch.isActive = Boolean(raw.isActive);
      variantPatches.set(vid, patch);
    }
  }

  // Аудит #155: нэр солиход өмнө хасагдсан (идэвхгүй) ижил нэртэй хувилбартай давхцвал ойлгомжтой мессеж
  {
    const byKey = new Map<string, (typeof p.variants)[number]>();
    for (const v of p.variants) {
      const k = comboKey(v); const o = byKey.get(k);
      if (o && (renamed.has(v.id) || renamed.has(o.id))) {
        const other = renamed.has(v.id) ? o : v;
        throw conflict(`«${variantLabel(other)}» нэртэй (өмнө хасагдсан) хувилбар аль хэдийн байгаа тул энэ нэрээр солих боломжгүй — өөр нэр сонгоно уу`, 'rename_clash');
      }
      byKey.set(k, v);
    }
  }
  // Шинэ хувилбарын төлөвлөгөө
  const wanted = new Map(combos(colors, sizes).map((c) => [comboKey(c), c] as const));
  type VPlan = { id?: number; combo: Combo; code: string; isActive: boolean; priceOverride: number | null; sortOrder: number };
  const plan: VPlan[] = [];
  const seen = new Set<string>();
  // Өмнө нь тэнхлэгт байсан хослолууд: гараар идэвхгүй болгосныг хадгалж, тэнхлэгээс хасагдаад буцаж нэмэгдсэнийг сэргээнэ
  const previousKeys = new Set(combos(p.colors, p.sizes).map(comboKey));
  let order = 0;
  for (const [key, c] of wanted) {
    const existing = p.variants.find((v) => comboKey(v) === key);
    const patch = existing ? variantPatches.get(existing.id) : undefined;
    plan.push({
      id: existing?.id, combo: c, code: variantCode(newCode, c), sortOrder: order++,
      isActive: patch?.isActive ?? (existing ? (previousKeys.has(key) ? existing.isActive : true) : true),
      priceOverride: patch && 'priceOverride' in patch ? patch.priceOverride ?? null : existing?.priceOverride ?? null,
    });
    seen.add(key);
  }
  for (const v of p.variants) {
    if (seen.has(comboKey(v))) continue;
    // Тэнхлэгээс хасагдсан хувилбар — устгахгүй, идэвхгүй болгоно (үлдэгдлийн түүх алдагдахгүй)
    plan.push({ id: v.id, combo: v, code: variantCode(newCode, v), sortOrder: order++, isActive: false, priceOverride: v.priceOverride });
  }
  // Аудит Б12 + #155 (эзний шийдвэр): үлдэгдэл, нөөц эсвэл нээлттэй захиалгатай өнгө / хэмжээг хасахгүй, «идэвхтэй» чагтыг авч унтраахгүй
  const deactivated = plan.filter((v) => v.id && !v.isActive && p.variants.find((x) => x.id === v.id)?.isActive).map((v) => p.variants.find((x) => x.id === v.id)!);
  const busyVariants = async (c: Prisma.TransactionClient | typeof db, list: typeof deactivated) => {
    const ids = list.map((v) => v.id);
    const [bal, res, open] = await Promise.all([
      c.stockBalance.groupBy({ by: ['variantId'], where: { variantId: { in: ids }, qty: { gt: 0 } }, _sum: { qty: true } }),
      c.stockReservation.groupBy({ by: ['variantId'], where: { variantId: { in: ids } }, _sum: { qty: true } }),
      c.orderLine.groupBy({ by: ['variantId'], where: { variantId: { in: ids }, order: { status: { in: ['NEW', 'PENDING_PAYMENT', 'ASSIGNED', 'OUT_FOR_DELIVERY'] } } }, _count: true }),
    ]);
    const qty = new Map(bal.map((x) => [x.variantId, x._sum.qty ?? 0]));
    const busy = new Set([...bal.map((x) => x.variantId), ...res.map((x) => x.variantId), ...open.map((x) => x.variantId)]);
    const blocked = list.filter((v) => busy.has(v.id));
    if (blocked.length) {
      const h = await holders(c, blocked); // #249: хаана, ямар захиалга
      throw conflict(`${blocked.map((v) => `«${variantLabel(v)}»${qty.get(v.id) ? ` (${qty.get(v.id)} ширхэг)` : ''}`).join(', ')} — үлдэгдэл, нөөц эсвэл нээлттэй захиалгатай тул хасах / унтраахгүй.${h.stockText ? ` Үлдэгдэл: ${h.stockText}.` : ''}${h.orderText ? ` ${h.orderText}.` : ''} Эхлээд зарж / зарлагадаж дуусгана уу. Нэрийг нь зассан бол «Нэр солих»-оор хадгална уу (үлдэгдэл шинэ нэр рүү шилжинэ).`, 'variant_has_stock');
    }
  };
  if (deactivated.length) await busyVariants(db, deactivated);
  if (!plan.some((v) => v.isActive)) throw badRequest('Дор хаяж нэг идэвхтэй хувилбар байх ёстой');

  const variantChanges: Record<string, Change> = {};
  for (const v of plan) {
    const old = v.id ? p.variants.find((x) => x.id === v.id) : undefined;
    const label = variantLabel(v.combo);
    if (!old) { variantChanges[label] = { from: null, to: 'нэмэгдсэн' }; continue; }
    if (old.isActive !== v.isActive) variantChanges[label] = { from: old.isActive ? 'идэвхтэй' : 'идэвхгүй', to: v.isActive ? 'идэвхтэй' : 'идэвхгүй' };
    if (old.priceOverride !== v.priceOverride) {
      variantChanges[`${label} үнэ`] = { from: old.priceOverride ?? p.price, to: v.priceOverride ?? (data.price as number | undefined) ?? p.price };
      tags.add('price');
    }
  }
  if (Object.keys(variantChanges).length) { changes.variants = { from: null, to: variantChanges }; tags.add('variant'); }

  if (Object.keys(changes).length === 0) return { product: await withLinks(serializeProduct(p, actor.roles)), changed: false };
  // Тайлбар заавал (#29). Зөвхөн өртөг өөрчилсөн бол (зөвхөн СА/А хийнэ) тайлбаргүй хадгална (#32)
  const costOnly = Object.keys(changes).every((k) => k === 'costPrice');
  const problem = reasonProblem(opts.reason);
  if (problem && !costOnly) throw badRequest(problem, 'reason_required');
  const reason = problem ? null : String(opts.reason).trim().slice(0, 500);

  try {
    const updated = await db.$transaction(async (tx) => {
      // Зэрэг засварыг хамгаална: хувилбарын дугаар таарсан үед л бичнэ
      const ok = await tx.product.updateMany({ where: { id, version }, data: { version: { increment: 1 } } });
      if (ok.count === 0) throw conflict('Энэ барааг өөр хүн дөнгөж сая засчихсан байна. Хуудсаа дахин ачаална уу.', 'stale');
      // Аудит #155: унтрах хувилбарт зэрэг орлого / захиалга ирвэл — хувилбарын түгжээ аваад гүйлгээ дотор дахин шалгана (архивлахтай адил)
      if (deactivated.length) {
        for (const vid of deactivated.map((v) => v.id).sort((a, b) => a - b)) await tx.$executeRaw`SELECT pg_advisory_xact_lock(2::int4, ${vid}::int4)`;
        await busyVariants(tx, deactivated);
      }
      await tx.product.update({ where: { id }, data: { ...data, updatedById: actor.id } });
      // Код солигдвол түр нэрээр давхцал үүсэхээс сэргийлнэ
      if (newCode !== p.code) {
        for (const v of plan.filter((x) => x.id)) await tx.productVariant.update({ where: { id: v.id! }, data: { code: `~tmp-${v.id}` } });
      }
      for (const v of plan) {
        if (v.id) {
          // Нэр солих, том / жижиг үсэг зассан (Улаан ↔ улаан) — хувилбарын нэр тэнхлэгтэйгээ яг ижил болно
          await tx.productVariant.update({ where: { id: v.id }, data: { code: v.code, isActive: v.isActive, priceOverride: v.priceOverride, sortOrder: v.sortOrder, color: v.combo.color, size: v.combo.size } });
        } else {
          await tx.productVariant.create({ data: { productId: id, code: v.code, color: v.combo.color, size: v.combo.size, isActive: v.isActive, priceOverride: v.priceOverride, sortOrder: v.sortOrder } });
        }
      }
      // Аудит #155: өнгө солиход / үсгийн хэлбэр засахад зургийн өнгө дагана
      for (const r of colorRenames) await tx.productImage.updateMany({ where: { productId: id, color: { equals: r.from, mode: 'insensitive' } }, data: { color: r.to } });
      for (const c of colors) await tx.productImage.updateMany({ where: { productId: id, color: { equals: c, mode: 'insensitive' }, NOT: { color: c } }, data: { color: c } });
      // #253: кодын эхлэл солигдвол маргаашаас шинэ нийлүүлэгчид / хасагдана
      if (newCode !== p.code) await applyCodePrefix(tx, actor, id, p.code, newCode);
      await writeAudit(actor, costOnly ? 'product.cost' : 'product.updated', 'Product', String(id), {
        reason, code: newCode, name: (data.name as string) ?? p.name, changes,
      } as unknown as Prisma.InputJsonValue, tx, [...tags]);
      return tx.product.findUniqueOrThrow({ where: { id }, include: FULL_INCLUDE });
    });
    return { product: await withLinks(serializeProduct(updated, actor.roles)), changed: true };
  } catch (e) {
    if (uniqueViolation(e)) throw conflict('Энэ код (эсвэл хувилбарын код) өөр бараанд ашиглагдаж байна', 'code_taken');
    throw e;
  }
}

const OPEN_ORDER_FILTER: Prisma.EnumOrderStatusFilter = { in: ['NEW', 'PENDING_PAYMENT', 'ASSIGNED', 'OUT_FOR_DELIVERY'] };
const LOC_KIND: Record<string, string> = { WAREHOUSE: '', DRIVER: ' (жолооч)', STAFF: ' (ажилтны зээл)', TRANSIT: ' (замд)' };
/**
 * #249 (эзэн): архивлах / өнгө хасах үед — үлдэгдэл хаана (газар, өнгө, ширхэг), ямар нээлттэй захиалга (дугаар, төлөв) байгааг нэрлэнэ.
 */
async function holders(c: Prisma.TransactionClient | typeof db, variants: { id: number; color: string; size: string }[]) {
  const ids = variants.map((v) => v.id);
  const label = (vid: number) => { const v = variants.find((x) => x.id === vid); return v && (v.color || v.size) ? `${variantLabel(v)} ` : ''; };
  const [bal, lines] = await Promise.all([
    c.stockBalance.findMany({ where: { variantId: { in: ids }, qty: { gt: 0 } }, select: { variantId: true, qty: true, location: { select: { id: true, name: true, kind: true } } }, orderBy: [{ locationId: 'asc' }, { variantId: 'asc' }] }),
    c.orderLine.findMany({ where: { variantId: { in: ids }, order: { status: OPEN_ORDER_FILTER } }, select: { order: { select: { id: true, number: true, status: true, createdAt: true } } } }),
  ]);
  const stockQty = bal.reduce((t, b) => t + b.qty, 0);
  const byLoc = new Map<number, { name: string; items: string[] }>();
  for (const b of bal) {
    const x = byLoc.get(b.location.id) ?? { name: `${b.location.name}${LOC_KIND[b.location.kind] ?? ''}`, items: [] };
    x.items.push(`${label(b.variantId)}${b.qty}ш`); byLoc.set(b.location.id, x);
  }
  const stockText = [...byLoc.values()].map((x) => `${x.name} — ${x.items.join(', ')}`).join('; ');
  const orders = [...new Map(lines.map((l) => [l.order.id, l.order])).values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const orderText = orders.length ? `Захиалга: ${orders.slice(0, 10).map((o) => `№${o.number} (${ORDER_STATUS_LABEL[o.status]})`).join(', ')}${orders.length > 10 ? ` +${orders.length - 10}` : ''}` : '';
  return { stockQty, stockText, orderCount: orders.length, orderText };
}
async function assertArchivable(c: Prisma.TransactionClient | typeof db, variants: { id: number; color: string; size: string }[]) {
  const h = await holders(c, variants);
  if (h.stockQty > 0) throw conflict(`Энэ бараа ${h.stockQty} ширхэг үлдэгдэлтэй: ${h.stockText}.${h.orderText ? ` ${h.orderText}.` : ''} Эхлээд зарж / зарлагадаж дуусгаад архивлана уу`, 'has_stock');
  if (h.orderCount) throw conflict(`Энэ барааны ${h.orderCount} нээлттэй захиалга байна. ${h.orderText}. Дуусгасны дараа архивлана уу`, 'has_orders');
}

// ───────────────────────── төлөв ─────────────────────────

export async function setProductStatus(actor: UserActor, id: number, input: { status: unknown; reason: unknown; version: unknown }) {
  if (!canChangeProductStatus(actor.roles)) throw forbidden('Төлөвийг Супер админ, Админ, Ахлах маркетинг солино');
  const problem = reasonProblem(input.reason);
  if (problem) throw badRequest(problem, 'reason_required');
  const status = String(input.status ?? '') as ProductStatus;
  if (!['ACTIVE', 'DISCONTINUED', 'ARCHIVED'].includes(status)) throw badRequest('Төлөв буруу');
  const version = Number(input.version);
  if (!Number.isInteger(version)) throw badRequest('Хувилбарын дугаар алга', 'version_required');
  const reason = String(input.reason).trim().slice(0, 500);
  const p = await loadFull(id);
  if (p.status === status) return serializeProduct(p, actor.roles);
  // Аудит Б11 (эзний шийдвэр): үлдэгдэлтэй (агуулах, жолооч, ажилтан, замд) эсвэл нээлттэй захиалгатай барааг архивлахгүй
  if (status === 'ARCHIVED') {
    await assertArchivable(db, p.variants);
  }
  const updated = await db.$transaction(async (tx) => {
    if (status === 'ARCHIVED') {
      // Аудит #143: орлого / захиалгатай зэрэг ирвэл — хувилбарын түгжээ аваад гүйлгээ дотор дахин шалгана
      const ids = p.variants.map((v) => v.id).sort((a, b) => a - b);
      for (const vid of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(2::int4, ${vid}::int4)`;
      await assertArchivable(tx, p.variants);
    }
    const ok = await tx.product.updateMany({ where: { id, version }, data: { version: { increment: 1 }, status, statusNote: reason, updatedById: actor.id } });
    if (ok.count === 0) throw conflict('Энэ барааг өөр хүн дөнгөж сая засчихсан байна. Хуудсаа дахин ачаална уу.', 'stale');
    await writeAudit(actor, 'product.status', 'Product', String(id), {
      reason, code: p.code, name: p.name, changes: { status: { from: STATUS_LABEL[p.status], to: STATUS_LABEL[status] } },
    }, tx, ['status']);
    return tx.product.findUniqueOrThrow({ where: { id }, include: FULL_INCLUDE });
  });
  return serializeProduct(updated, actor.roles);
}

// ───────────────────────── #187 олноор архивлах (зөвхөн зогсоосон, үлдэгдэлгүй) ─────────────────────────

/** Баталгаажуулах үг (5 үсэг) — санамсаргүй дарахаас хамгаална */
export const ARCHIVE_WORD = 'АРХИВ';
const OPEN_ORDER = Prisma.sql`('NEW','PENDING_PAYMENT','ASSIGNED','OUT_FOR_DELIVERY')`;
/** Архивлаж болох зогсоосон бараа: аль ч байршилд (агуулах, жолооч, ажилтан, замд) үлдэгдэлгүй, нээлттэй захиалгагүй (Аудит Б11-тэй ижил) */
async function archivableIds(ids?: number[]): Promise<number[]> {
  const only = ids ? (ids.length ? Prisma.sql`AND p.id IN (${Prisma.join(ids)})` : Prisma.sql`AND false`) : Prisma.empty;
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT p.id FROM "Product" p
    WHERE p.status = 'DISCONTINUED' ${only}
      AND NOT EXISTS (SELECT 1 FROM "ProductVariant" v JOIN "StockBalance" b ON b."variantId" = v.id WHERE v."productId" = p.id AND b.qty > 0)
      AND NOT EXISTS (SELECT 1 FROM "ProductVariant" v JOIN "OrderLine" l ON l."variantId" = v.id JOIN "Order" o ON o.id = l."orderId"
                      WHERE v."productId" = p.id AND o.status::text IN ${OPEN_ORDER})
    ORDER BY p.id`;
  return rows.map((r) => r.id);
}

/** «Зогсоосон» табд: хэдэн барааг нэг товшилтоор архивлаж болох вэ */
export async function archivableCount(actor: UserActor) {
  if (!canChangeProductStatus(actor.roles)) throw forbidden('Төлөвийг Супер админ, Админ, Ахлах маркетинг солино');
  const [n, total] = await Promise.all([archivableIds(), db.product.count({ where: { status: 'DISCONTINUED' } })]);
  return { archivable: n.length, discontinued: total, word: ARCHIVE_WORD };
}

/**
 * Зогсоосон, үлдэгдэлгүй, нээлттэй захиалгагүй барааг олноор архивлана (сонгосныг эсвэл бүгдийг).
 * Бусдыг (идэвхтэй, үлдэгдэлтэй, захиалгатай) алгасна — алдаа өгөхгүй, тоог буцаана. Бараа бүр тусдаа гүйлгээ, түгжээтэй дахин шалгалттай, түүхэнд бичигдэнэ.
 */
export async function bulkArchive(actor: UserActor, input: { productIds?: unknown; all?: unknown; confirm?: unknown }) {
  if (!canChangeProductStatus(actor.roles)) throw forbidden('Төлөвийг Супер админ, Админ, Ахлах маркетинг солино');
  if (String(input.confirm ?? '').trim().toUpperCase() !== ARCHIVE_WORD) throw badRequest(`Баталгаажуулахын тулд «${ARCHIVE_WORD}» гэж бичнэ үү`, 'confirm_required');
  let asked: number[] | undefined;
  if (input.all !== true) {
    if (!Array.isArray(input.productIds) || !input.productIds.length) throw badRequest('Бараа сонгоно уу');
    if (input.productIds.length > 2000) throw badRequest('Нэг удаад 2000 хүртэл бараа');
    asked = [...new Set(input.productIds.map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  }
  const ids = (await archivableIds(asked)).slice(0, 5000);
  const reason = 'Олноор архивласан: зогсоосон, үлдэгдэлгүй, нээлттэй захиалгагүй';
  let archived = 0;
  for (const id of ids) {
    const done = await db.$transaction(async (tx) => {
      const vs = await tx.productVariant.findMany({ where: { productId: id }, select: { id: true }, orderBy: { id: 'asc' } });
      for (const v of vs) await tx.$executeRaw`SELECT pg_advisory_xact_lock(2::int4, ${v.id}::int4)`;
      const vids = vs.map((v) => v.id);
      const [bal, open] = await Promise.all([
        tx.stockBalance.count({ where: { variantId: { in: vids }, qty: { gt: 0 } } }),
        tx.orderLine.count({ where: { variantId: { in: vids }, order: { status: { in: ['NEW', 'PENDING_PAYMENT', 'ASSIGNED', 'OUT_FOR_DELIVERY'] } } } }),
      ]);
      if (bal || open) return false; // энэ хооронд орлого / захиалга орсон — алгасна
      const p = await tx.product.findUnique({ where: { id }, select: { code: true, name: true, status: true } });
      if (!p || p.status !== 'DISCONTINUED') return false;
      await tx.product.update({ where: { id }, data: { status: 'ARCHIVED', statusNote: reason, version: { increment: 1 }, updatedById: actor.id } });
      await writeAudit(actor, 'product.status', 'Product', String(id), {
        reason, code: p.code, name: p.name, bulk: true, changes: { status: { from: STATUS_LABEL.DISCONTINUED, to: STATUS_LABEL.ARCHIVED } },
      }, tx, ['status']);
      return true;
    });
    if (done) archived++;
  }
  return { archived, skipped: (asked ? asked.length : ids.length) - archived };
}

// ───────────────────────── олноор ангилал оноох ─────────────────────────

export async function bulkAssignCategory(actor: UserActor, input: { productIds: unknown; categoryId: unknown; reason: unknown }) {
  assertEdit(actor);
  const problem = reasonProblem(input.reason);
  if (problem) throw badRequest(problem, 'reason_required');
  const reason = String(input.reason).trim().slice(0, 500);
  if (!Array.isArray(input.productIds) || input.productIds.length === 0) throw badRequest('Бараа сонгоно уу');
  if (input.productIds.length > 500) throw badRequest('Нэг удаад 500 хүртэл бараа');
  const ids = Array.from(new Set(input.productIds.map(Number))).filter((n) => Number.isInteger(n) && n > 0);
  const categoryId = cleanRefId(input.categoryId);
  const cat = categoryId ? await db.category.findUnique({ where: { id: categoryId } }) : null;
  if (categoryId && !cat) throw badRequest('Ангилал олдсонгүй');
  const products = await db.product.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, categoryId: true, category: { select: { name: true } } } });
  const toChange = products.filter((p) => p.categoryId !== categoryId);
  await db.$transaction(async (tx) => {
    for (const p of toChange) {
      await tx.product.update({ where: { id: p.id }, data: { categoryId, version: { increment: 1 }, updatedById: actor.id } });
      await writeAudit(actor, 'product.updated', 'Product', String(p.id), {
        reason, code: p.code, name: p.name, bulk: true, changes: { category: { from: p.category?.name ?? null, to: cat?.name ?? null } },
      }, tx, ['category']);
    }
  }, { timeout: 30000 });
  return { changed: toChange.length };
}

/** #241 (эзэн): Бараа хуудасны мөрөөс нэг барааг ангилах — зөвхөн Супер админ */
export async function quickCategory(actor: UserActor, id: number, input: { categoryId?: unknown }) {
  if (!actor.roles.includes('SUPER_ADMIN')) throw forbidden('Мөрөөс ангилахыг зөвхөн Супер админ хийнэ');
  const categoryId = cleanRefId(input.categoryId);
  const r = await bulkAssignCategory(actor, { productIds: [id], categoryId, reason: 'Бараа хуудасны мөрөөс ангилсан' });
  const cat = categoryId ? await db.category.findUnique({ where: { id: categoryId }, select: { id: true, name: true, color: true } }) : null;
  return { ok: true, changed: r.changed, category: cat };
}

// ───────────────────────── дараагийн код, хайлт, экспорт ─────────────────────────

export async function nextProductCode(actor: UserActor): Promise<string> {
  assertEdit(actor);
  const rows = await db.$queryRaw<{ code: string }[]>`
    SELECT code FROM "Product" WHERE code ~ '^[0-9]+$' ORDER BY length(code) DESC, code DESC LIMIT 1`;
  let candidate = suggestNextCode(rows.map((r) => r.code));
  for (let i = 0; i < 50; i++) {
    const taken = await db.product.findUnique({ where: { code: candidate }, select: { id: true } });
    if (!taken) return candidate;
    candidate = suggestNextCode([candidate]);
  }
  return candidate;
}

/**
 * Захиалга авахад бараа хайх (Модуль 3 ашиглана). Архивласан бараа, идэвхгүй хувилбар гарахгүй.
 * Өртөг хэзээ ч буцахгүй.
 */
export async function searchVariants(actor: UserActor, qInput: string, limit = 20) {
  if (!canSearchProducts(actor.roles)) throw forbidden();
  const q = qInput.trim().slice(0, 60);
  if (q.length < 1) return [];
  const take = Math.min(50, Math.max(1, limit));
  const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  const prefix = `${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  // 1-р алхам: тохирох барааны ID-г индексээр олно (нэр/код — trigram, хувилбарын код — trigram).
  // Кодоор эхэлсэн нь эхэнд, дараа нь идэвхтэй нь.
  const hits = await db.$queryRaw<{ id: number }[]>`
    WITH h AS (
      SELECT p.id FROM "Product" p
       WHERE p.status IN ('ACTIVE','DISCONTINUED') AND (p.name ILIKE ${like} OR p.code ILIKE ${like})
      UNION
      SELECT v."productId" FROM "ProductVariant" v
       WHERE v."isActive" AND v.code ILIKE ${like}
    )
    SELECT p.id FROM h JOIN "Product" p ON p.id = h.id
     WHERE p.status IN ('ACTIVE','DISCONTINUED')
     ORDER BY (p.code ILIKE ${prefix}) DESC, p.status ASC, p.id ASC
     LIMIT ${take}`;
  if (!hits.length) return [];
  const order = new Map(hits.map((h, i) => [h.id, i]));
  // 2-р алхам: зөвхөн эдгээр барааны идэвхтэй хувилбарууд
  const rows = (await db.productVariant.findMany({
    where: { isActive: true, productId: { in: hits.map((h) => h.id) } },
    orderBy: [{ productId: 'asc' }, { sortOrder: 'asc' }],
    select: {
      id: true, code: true, color: true, size: true, priceOverride: true,
      product: {
        select: {
          id: true, code: true, name: true, price: true, status: true, description: true, deliveryIncluded: true,
          images: { orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }], select: { fileKey: true, color: true } },
        },
      },
    },
  })).sort((a, b) => order.get(a.product.id)! - order.get(b.product.id)!).slice(0, take);
  // Захиалах боломжтой тоо (агуулахуудын нийт − нөөцлөлт) — оператор захиалга авахад харна (Модуль 3)
  const av = await availableFor(db, rows.map((r) => r.id));
  return rows.map((v) => {
    const img = v.product.images.find((i) => v.color && i.color === v.color) ?? v.product.images[0];
    return {
      variantId: v.id, variantCode: v.code, productId: v.product.id, productCode: v.product.code, name: v.product.name,
      color: v.color, size: v.size, label: variantLabel(v), price: v.priceOverride ?? v.product.price,
      // Захиалгад харагдах нэг мөр: «Жигнүүрийн цаас · Улаан · 38см» (#34)
      fullName: v.color || v.size ? `${v.product.name} · ${variantLabel(v)}` : v.product.name,
      status: v.product.status, discontinued: v.product.status === 'DISCONTINUED',
      thumb: img ? mediaUrl(img.fileKey, 'sm') : null, image: img ? mediaUrl(img.fileKey, 'lg') : null,
      description: v.product.description, deliveryIncluded: v.product.deliveryIncluded, available: av.get(v.id) ?? 0,
    };
  });
}

/**
 * Аудит #141: Excel экспорт хэсэг хэсгээр (1000 бараа) — 60,000+ хувилбарыг нэг дор санах ойд ачаалахгүй (сервер унахаас сэргийлнэ).
 */
export async function* exportBatches(actor: UserActor, batch = 1000) {
  assertView(actor);
  const { productStockTotals } = await import('./stock/views');
  let cursor = '';
  for (;;) {
    const rows = await db.product.findMany({
      where: cursor ? { code: { gt: cursor } } : undefined,
      orderBy: { code: 'asc' }, take: batch,
      select: {
        id: true, code: true, name: true, description: true, price: true, costPrice: true, status: true,
        category: { select: { name: true } }, season: { select: { name: true } },
        variants: { where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, code: true, color: true, size: true, priceOverride: true } },
        images: { orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }], select: { fileKey: true, color: true, isMain: true } },
      },
    });
    if (!rows.length) return;
    const stock = new Map<number, { total: number; available: number }>();
    const m = await productStockTotals(rows.map((r) => r.id));
    for (const [, v] of m) for (const [vid, x] of v.byVariant) stock.set(vid, { total: x.total, available: x.available });
    yield { rows, stock };
    if (rows.length < batch) return;
    cursor = rows[rows.length - 1]!.code;
  }
}

export async function exportRows(actor: UserActor) {
  assertView(actor);
  const showCost = canSeeCost(actor.roles);
  const rows = await db.product.findMany({
    orderBy: { code: 'asc' },
    select: {
      id: true, code: true, name: true, description: true, price: true, costPrice: true, status: true,
      category: { select: { name: true } }, season: { select: { name: true } },
      variants: { where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, code: true, color: true, size: true, priceOverride: true } },
      images: { orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }], select: { fileKey: true, color: true, isMain: true } },
    },
  });
  // Аудит Б13 (хуучин шиг): өнгө / хэмжээ бүрээр мөр, үлдэгдэл, захиалах боломжтой, тайлбар, зураг
  const { productStockTotals } = await import('./stock/views');
  const stock = new Map<number, { total: number; available: number }>();
  for (let i = 0; i < rows.length; i += 2000) {
    const m = await productStockTotals(rows.slice(i, i + 2000).map((r) => r.id));
    for (const [, v] of m) for (const [vid, x] of v.byVariant) stock.set(vid, { total: x.total, available: x.available });
  }
  return { showCost, rows, stock };
}
