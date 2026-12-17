import { Prisma } from '@prisma/client';
import { db } from '../db';
import { badRequest, forbidden, notFound } from '../errors';
import { writeAudit, type Actor } from '../audit';
import { canEdit } from '../permissions';
import { decrypt, encrypt } from '../secret';
import type { UserActor } from './users';
import { getConfig, writeBoost, unitsByDay, type BoostState } from './outflow';
import { dateOnly, ubDay, ymdOf } from '../ubdate';
import { addDays } from './delivery/core';

/**
 * #230 — Meta Ads-аас бүүстийн мэдээллийг автоматаар бөглөх (эзний шийдвэр).
 *  • ЗӨВХӨН УНШИНА (ads_read): Meta-д юу ч бичихгүй — кампанит асаах/унтраах/төсөв өөрчлөх боломжгүй.
 *  • Тохиргоо (Супер админ, компани бүрт өөрийн): ads_read түлхүүр (шифрлэгдэнэ, хэзээ ч хариунд гарахгүй), ad account-ууд «AD1 = act_…».
 *  • 5 минут тутам (арын ажил) account бүрийн Active кампанит-ыг уншина: нэр, өдрийн төсөв (кампанит эсвэл идэвхтэй ad set-үүдийн нийлбэр).
 *  • 1 Active кампанит = 1 бүүст. Нэрийн төгсгөлийн кодоор бараа танина: «sushi maker 0260» → 0260 → GSHOPY0260 (үсгийн угтвар хасаад тоогоор);
 *    давхардвал / олдохгүй бол «❓ Танигдаагүй» — гараар нэг удаа холбоно (manualProductId), дараа нь өөрөө.
 *  • Бараа бүрт: бүүст = Active кампанит-ын тоо, нийт өдрийн доллар = төсвийн нийлбэр (зорилт үүгээр), $ = нийт ÷ тоо, AD = хамгийн бага дугаар.
 *    Өөрчлөлт бүр BoostEvent + түүхэнд «Meta (автомат)» нэрээр (одоогийн ашиг, анхааруулгын тооцоо хэвээр).
 *  • Асаалттай үед Барааны гарцын бүүстийн талбарыг гараар засахгүй. Холболт 20 минутаас удаан амжилтгүй бол гараар засах түр нээгдэнэ.
 *  • Account-ын валют USD биш бол тэр account-ыг бөглөхгүй (анхааруулга). Сүлжээ/түлхүүрийн алдаа гарвал юуг ч өөрчлөхгүй (хуучин төлөв хэвээр).
 *  • #231 (эзэн): кампанит бүрийн өдрийн БОДИТ зарцуулалт (insights) — анх 30 хоногоор нөхөж, дараа нь 15 минут тутам сүүлийн 3 өдрийг шинэчилнэ.
 *    Өдөр нь ad account-ын цагийн бүсээр (Meta-гийн өдөр). Ашиг: зардал = зарцуулсан $ × ханш, зорилт = зарцуулсан $.
 *    Нийт дүн, account-аар — Супер админ / Админ / Ахлах маркетинг; энгийн маркетинг зөвхөн өөрийн хариуцсан барааных.
 *  • #232 (эзэн): кампанит-ын нэрний ЭХНИЙ үг = маркетингийн ажилтны товчлол («DAV - гутлын үдээс 0124» → dav; том/жижиг үсэг ялгахгүй).
 *    Товчлол → ажилтан (Супер админ / Ахлах маркетинг). Ажилтан бүрийн үнэлгээ: хийсэн бүүст, маргааш нь тогтсон, одоо хүртэл Active,
 *    зарцуулсан $, захиалга (барааны захиалгыг тэр өдрийн зарцуулалтын харьцаагаар хуваана), зорилт хангасан — ЦАЛИНД НӨЛӨӨЛӨХГҮЙ.
 *    Нэг бараа 2+ ad account-д Active бол (давхар AD) — бараан дээр нь жижиг тэмдэг, кампанит бүр дээр «AD1 дээр бас бүүст бий».
 */
const KEY_CFG = 'metaAds.config';
const KEY_TOKEN = 'metaAds.token';
const KEY_STATUS = 'metaAds.status';
const KEY_TAGS = 'metaAds.tags';
const INTERVAL_MS = 5 * 60_000;
const STALE_MS = 20 * 60_000;
const SPEND_MS = 15 * 60_000;
const BACKFILL_DAYS = 30;
const REFRESH_DAYS = 3;
const META_ACTOR: Actor = { id: null, name: 'Meta (автомат)' };
const GRAPH = () => process.env.META_GRAPH_URL ?? 'https://graph.facebook.com/v19.0';
const isTest = process.env.NODE_ENV === 'test';

export interface MetaAccount { id: string; ad: number }
interface Cfg { enabled: boolean; accounts: MetaAccount[] }
interface AccStatus { id: string; ad: number; ok: boolean; name?: string; currency?: string; timezone?: string; campaigns?: number; error?: string }
export interface MetaStatus {
  lastRunAt?: string; lastOkAt?: string; error?: string | null; accounts?: AccStatus[]; okAccounts?: string[];
  /** #231: зарцуулалт сүүлд уншсан, алдаа, 30 хоногоор нөхөж уншсан account-ууд */
  spendAt?: string; spendError?: string | null; spendFull?: string[];
  /** #235: 2 = чатын тоотой нөхөж уншсан (хуучин account-ыг нэг удаа 30 хоногоор дахин уншина) */
  spendVer?: number;
}

const isSA = (a: UserActor) => a.roles.includes('SUPER_ADMIN');
/** #231: нийт зарцуулалт харах — Супер админ, Админ, Ахлах маркетинг */
const isLead = (a: UserActor) => a.roles.some((r) => r === 'SUPER_ADMIN' || r === 'ADMIN' || r === 'MARKETING_LEAD');
const assertSA = (a: UserActor) => { if (!isSA(a)) throw forbidden('Зөвхөн Супер админ'); };
const assertView = (a: UserActor) => { if (!canEdit(a.roles, 'goods-outflow')) throw forbidden(); };

async function readCfg(): Promise<Cfg> {
  const r = await db.appSetting.findUnique({ where: { key: KEY_CFG } });
  const v = (r?.value ?? {}) as Partial<Cfg>;
  return { enabled: !!v.enabled, accounts: Array.isArray(v.accounts) ? v.accounts : [] };
}
async function readToken(): Promise<string> {
  const r = await db.appSetting.findUnique({ where: { key: KEY_TOKEN } });
  const raw = typeof r?.value === 'string' ? r.value : '';
  return raw ? decrypt(raw) ?? '' : '';
}
async function readStatus(): Promise<MetaStatus> {
  const r = await db.appSetting.findUnique({ where: { key: KEY_STATUS } });
  return (r?.value ?? {}) as MetaStatus;
}
async function writeStatus(s: MetaStatus) {
  const value = s as unknown as Prisma.InputJsonValue;
  await db.appSetting.upsert({ where: { key: KEY_STATUS }, create: { key: KEY_STATUS, value }, update: { value } });
  managedCache = null;
}

let managedCache: { at: number; v: boolean } | null = null;
/** Meta-гаас автоматаар бөглөж байгаа эсэх (асаалттай + сүүлийн 20 минутад амжилттай уншсан) */
export async function metaManaged(): Promise<boolean> {
  if (!isTest && managedCache && Date.now() - managedCache.at < 15_000) return managedCache.v;
  const [cfg, st] = await Promise.all([readCfg(), readStatus()]);
  const v = cfg.enabled && cfg.accounts.length > 0 && !!st.lastOkAt && Date.now() - Date.parse(st.lastOkAt) < STALE_MS;
  managedCache = { at: Date.now(), v };
  return v;
}

// ───────────── Нэрээс код таних (цэвэр функц — unit тест) ─────────────

/** Кампанит-ын нэрийн төгсгөлөөс код: «… 0320 15$» → 0320, «… 0211A» → 0211A, «… TUS0259» → TUS0259 */
export function codeToken(name: string): string | null {
  const toks = name.trim().split(/[\s\-–—/|,;:()[\]]+/).filter(Boolean);
  for (let i = toks.length - 1; i >= 0; i--) {
    const raw = toks[i]!;
    // «15$», «$19», «15usd», «2ш»-ийн тоо (1–3 орон) зэргийг алгасна
    if (raw.includes('$') || /^\d{1,3}(usd)?$/i.test(raw)) continue;
    const t = raw.replace(/^[^0-9A-Za-z]+|[^0-9A-Za-z]+$/g, '');
    return /^[A-Za-z]*\d{4}[A-Za-z]?$/.test(t) ? t.toUpperCase() : null;
  }
  return null;
}

export interface CodeIndex { exact: Map<string, number[]>; num: Map<string, { id: number; prefix: string; suffix: string }[]> }
export function buildIndex(products: { id: number; code: string }[]): CodeIndex {
  const exact = new Map<string, number[]>(); const num = new Map<string, { id: number; prefix: string; suffix: string }[]>();
  for (const p of products) {
    const c = p.code.trim().toUpperCase();
    exact.set(c, [...(exact.get(c) ?? []), p.id]);
    const m = /^([A-Z]*)(\d{4})([A-Z]?)$/.exec(c);
    if (m) num.set(m[2]!, [...(num.get(m[2]!) ?? []), { id: p.id, prefix: m[1]!, suffix: m[3]! }]);
  }
  return { exact, num };
}
/** Код → бараа. Давхардвал / олдохгүй бол шалтгаан (гараар холбоно) */
export function matchCode(name: string, idx: CodeIndex): { productId: number; note: null } | { productId: null; note: string } {
  const tok = codeToken(name);
  if (!tok) return { productId: null, note: 'nocode' };
  const m = /^([A-Z]*)(\d{4})([A-Z]?)$/.exec(tok)!;
  const [, prefix, digits, suffix] = m as unknown as [string, string, string, string];
  // Бүтэн кодоор («TUS0259») бичсэн бол шууд; зөвхөн тоогоор бол угтваргүй «0183» ч бусадтай адил нэр дэвшигч
  const ex = prefix ? idx.exact.get(tok) : undefined;
  if (ex?.length === 1) return { productId: ex[0]!, note: null };
  let c = (idx.num.get(digits) ?? []).filter((x) => (!prefix || x.prefix === prefix) && (!suffix || x.suffix === suffix));
  if (!suffix && c.length > 1) { const plain = c.filter((x) => x.suffix === ''); if (plain.length) c = plain; }
  if (c.length === 1) return { productId: c[0]!.id, note: null };
  return { productId: null, note: c.length ? `ambiguous:${tok}:${c.length}` : `notfound:${tok}` };
}

// ───────────── Meta Graph (зөвхөн GET) ─────────────

class MetaError extends Error { constructor(msg: string, public fatal = true) { super(msg); } }
async function graphGet(url: string, token: string): Promise<Record<string, unknown>> {
  let r: Response;
  try {
    // Түлхүүрийг URL-д биш, header-т — лог, прокси-д гарахгүй
    r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(25_000) });
  } catch (e) { throw new MetaError(`Meta-тай холбогдож чадсангүй (${(e as Error).name === 'TimeoutError' ? 'хугацаа хэтэрсэн' : 'сүлжээ'})`); }
  const j = (await r.json().catch(() => ({}))) as { error?: { message?: string; code?: number } } & Record<string, unknown>;
  if (!r.ok || j.error) {
    const code = j.error?.code;
    if (code === 190 || r.status === 401) throw new MetaError('Түлхүүр буруу эсвэл хугацаа нь дууссан — Тохиргоонд шинэ түлхүүр оруулна уу');
    if (code === 200 || code === 10 || r.status === 403) throw new MetaError('Энэ ad account-ыг унших эрх түлхүүрт алга (ads_read, account-д хандах эрх)', false);
    if (code === 100) throw new MetaError('Ad account олдсонгүй — act_ дугаараа шалгана уу', false);
    if (code === 4 || code === 17 || code === 613 || code === 80004) throw new MetaError('Meta хүсэлтийн хязгаар хэтэрсэн — дараа дахин уншина');
    throw new MetaError(`Meta алдаа: ${String(j.error?.message ?? `HTTP ${r.status}`).slice(0, 200)}`);
  }
  return j;
}
const q = (path: string, params: Record<string, string>) => {
  const u = new URL(`${GRAPH()}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
};

interface RawAdset { effective_status?: string; daily_budget?: string; lifetime_budget?: string; start_time?: string; end_time?: string; ads?: { data?: { effective_status?: string }[] } }
interface RawCampaign { id: string; name?: string; created_time?: string; effective_status?: string; daily_budget?: string; lifetime_budget?: string; start_time?: string; stop_time?: string; adsets?: { data?: RawAdset[] } }

/** Өдрийн төсөв (цент): өдрийн төсөв, эсвэл нийт төсөв ÷ хоног */
function perDay(daily?: string, life?: string, start?: string, end?: string): number | null {
  const d = Number(daily); if (daily && d > 0) return Math.round(d);
  const l = Number(life);
  if (life && l > 0 && start && end) { const days = Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000)); return Math.round(l / days); }
  return null;
}
/** Тоологдоогүй шалтгаан (#230c): Ads Manager-ийн «Active»-тай адил */
export type InactiveReason = 'PAUSED' | 'NO_ADSET' | 'SCHEDULED' | 'ENDED' | 'NO_ADS';
export const REASON_TEXT: Record<InactiveReason | 'OFF', string> = {
  PAUSED: 'Кампанит унтарсан', NO_ADSET: 'Ad set бүгд унтарсан', SCHEDULED: 'Ad set хараахан эхлээгүй', ENDED: 'Ad set-ийн хугацаа дууссан',
  NO_ADS: 'Зар бүгд унтарсан / зөвшөөрөгдөөгүй', OFF: 'Ads Manager дээр унтарсан',
};
/**
 * Кампанит идэвхтэй эсэх — #230c (эзэн): Ads Manager-ийн «Active»-тай адил:
 * кампанит ACTIVE + дор хаяж 1 ad set ACTIVE, хугацаа нь өнөөдрийг хамарсан (эхэлсэн, дуусаагүй), дотор нь дор хаяж 1 ACTIVE зар.
 * Төсөв = кампанитынх (CBO), эсвэл зөвхөн ийм ad set-үүдийн нийлбэр.
 */
export function campaignState(c: RawCampaign, now = Date.now()): { active: boolean; cents: number | null; reason: InactiveReason | null } {
  if (c.effective_status !== 'ACTIVE') return { active: false, cents: null, reason: 'PAUSED' };
  const on = (c.adsets?.data ?? []).filter((a) => a.effective_status === 'ACTIVE');
  if (!on.length) return { active: false, cents: null, reason: 'NO_ADSET' };
  const started = on.filter((a) => !a.start_time || Date.parse(a.start_time) <= now);
  if (!started.length) return { active: false, cents: null, reason: 'SCHEDULED' };
  const live = started.filter((a) => !a.end_time || Date.parse(a.end_time) > now);
  if (!live.length) return { active: false, cents: null, reason: 'ENDED' };
  // Зарын жагсаалт ирээгүй (хуучин хариу) бол ad set-ийг идэвхтэй гэж үзнэ
  const ok = live.filter((a) => !a.ads || (a.ads.data ?? []).some((x) => x.effective_status === 'ACTIVE'));
  if (!ok.length) return { active: false, cents: null, reason: 'NO_ADS' };
  const cbo = perDay(c.daily_budget, c.lifetime_budget, c.start_time, c.stop_time);
  if (cbo !== null) return { active: true, cents: cbo, reason: null };
  const parts = ok.map((a) => perDay(a.daily_budget, a.lifetime_budget, a.start_time, a.end_time)).filter((x): x is number => x !== null);
  return { active: true, cents: parts.length ? parts.reduce((sum, x) => sum + x, 0) : null, reason: null };
}

async function fetchAccount(acc: MetaAccount, token: string) {
  const info = await graphGet(q(acc.id, { fields: 'name,currency,account_status,timezone_name' }), token) as { name?: string; currency?: string; timezone_name?: string };
  const out: RawCampaign[] = [];
  let url: string | null = q(`${acc.id}/campaigns`, {
    fields: 'id,name,created_time,effective_status,daily_budget,lifetime_budget,start_time,stop_time,adsets.limit(100){effective_status,daily_budget,lifetime_budget,start_time,end_time,ads.limit(50){effective_status}}',
    effective_status: '["ACTIVE"]', limit: '50',
  });
  for (let i = 0; url && i < 50; i++) {
    const j = await graphGet(url, token) as { data?: RawCampaign[]; paging?: { next?: string } };
    out.push(...(j.data ?? []));
    url = j.paging?.next ?? null;
  }
  return { name: String(info.name ?? ''), currency: String(info.currency ?? ''), timezone: String(info.timezone_name ?? ''), campaigns: out };
}

/** Ad account-ын цагийн бүсийн «өнөөдөр» (Meta-гийн өдөр) */
export function accountDay(tz: string | undefined, now = new Date()): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Ulaanbaatar', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
  catch { return ubDay(now); }
}
/** «7.53» (доллар, тэмдэгт мөр) → 753 цент */
export const toCents = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0; };

interface RawInsight { campaign_id?: string; campaign_name?: string; spend?: string; date_start?: string; actions?: { action_type?: string; value?: string }[] }
/** #235: Ads Manager-ийн «Messaging conversations started» (зар дарснаас хойш 7 хоногт эхэлсэн чат) */
export const CHAT_ACTION = 'onsite_conversion.messaging_conversation_started_7d';
export const chatsOf = (r: RawInsight) => { const v = Number((r.actions ?? []).find((a) => a.action_type === CHAT_ACTION)?.value); return Number.isFinite(v) && v > 0 ? Math.round(v) : 0; };
/** $5-д хэдэн чат (1 оронтой); зарцуулалтгүй бол null */
export const per5 = (chats: number, spend: number) => (spend > 0 ? Math.round((chats * 5 / spend) * 10) / 10 : null);
async function fetchInsights(acc: MetaAccount, token: string, since: string, until: string): Promise<RawInsight[]> {
  const out: RawInsight[] = [];
  let url: string | null = q(`${acc.id}/insights`, {
    level: 'campaign', fields: 'campaign_id,campaign_name,spend,actions', time_increment: '1',
    time_range: JSON.stringify({ since, until }), limit: '500',
  });
  for (let i = 0; url && i < 100; i++) {
    const j = await graphGet(url, token) as { data?: RawInsight[]; paging?: { next?: string } };
    out.push(...(j.data ?? []));
    url = j.paging?.next ?? null;
  }
  return out;
}

// ───────────── Уншиж хадгалах, бараанд тусгах ─────────────

let running = false;
/** Арын ажил (минут тутам дуудагдана; 5 минутаас өмнө дахин уншихгүй). force — СА «Одоо унших» */
export async function syncMetaAds(opts: { force?: boolean } = {}): Promise<{ ran: boolean; ok?: boolean; changed?: number; error?: string }> {
  const cfg = await readCfg();
  if (!cfg.enabled || !cfg.accounts.length) return { ran: false };
  const st = await readStatus();
  if (!opts.force && st.lastRunAt && Date.now() - Date.parse(st.lastRunAt) < INTERVAL_MS - 10_000) return { ran: false };
  if (running) return { ran: false };
  running = true;
  const now = new Date();
  try {
    const token = await readToken();
    if (!token) { await writeStatus({ ...st, lastRunAt: now.toISOString(), error: 'Түлхүүр оруулаагүй' }); return { ran: true, ok: false, error: 'Түлхүүр оруулаагүй' }; }
    const accounts: AccStatus[] = [];
    const fetched: { acc: MetaAccount; campaigns: RawCampaign[]; tz: string }[] = [];
    try {
      for (const acc of cfg.accounts) {
        try {
          const r = await fetchAccount(acc, token);
          if (r.currency !== 'USD') { accounts.push({ id: acc.id, ad: acc.ad, ok: false, name: r.name, currency: r.currency, timezone: r.timezone, error: `Валют ${r.currency || '?'} — зөвхөн USD account-ыг бөглөнө` }); continue; }
          accounts.push({ id: acc.id, ad: acc.ad, ok: true, name: r.name, currency: r.currency, timezone: r.timezone, campaigns: r.campaigns.filter((c) => campaignState(c).active).length });
          fetched.push({ acc, campaigns: r.campaigns, tz: r.timezone });
        } catch (e) {
          // Түлхүүр, сүлжээ, хязгаар — бүхэлдээ зогсооно (хагас уншаад бараа унтраахгүй). Account-ын эрх / дугаар буруу — тэр account-ыг л алгасна.
          if (e instanceof MetaError && !e.fatal) { accounts.push({ id: acc.id, ad: acc.ad, ok: false, error: e.message }); continue; }
          throw e;
        }
      }
    } catch (e) {
      const msg = e instanceof MetaError ? e.message : 'Meta-г уншихад алдаа гарлаа';
      if (!(e instanceof MetaError)) console.error('[meta-ads]', (e as Error).message);
      await writeStatus({ ...st, lastRunAt: now.toISOString(), error: msg });
      return { ran: true, ok: false, error: msg };
    }
    const products = await db.product.findMany({ where: { status: { not: 'ARCHIVED' } }, select: { id: true, code: true } });
    const idx = buildIndex(products);
    const okIds = fetched.map((f) => f.acc.id);
    await db.$transaction(async (tx) => {
      for (const { acc, campaigns, tz } of fetched) {
        const seen: string[] = [];
        const today = dateOnly(accountDay(tz, now));
        for (const c of campaigns) {
          const s = campaignState(c);
          const name = String(c.name ?? '').slice(0, 300);
          const m = matchCode(name, idx);
          seen.push(String(c.id));
          await tx.$executeRaw`
            INSERT INTO "MetaAdCampaign" (id, "accountId", "adNumber", name, status, active, "dailyCents", "productId", "matchNote", "createdTime", "seenAt", "updatedAt")
            VALUES (${String(c.id)}, ${acc.id}, ${acc.ad}, ${name}, ${s.active ? 'ACTIVE' : s.reason}, ${s.active}, ${s.cents}, ${m.productId}, ${m.note}, ${metaTime(c.created_time)}, ${now}, ${now})
            ON CONFLICT (id) DO UPDATE SET "accountId" = EXCLUDED."accountId", "adNumber" = EXCLUDED."adNumber", name = EXCLUDED.name, status = EXCLUDED.status,
              active = EXCLUDED.active, "dailyCents" = EXCLUDED."dailyCents", "productId" = EXCLUDED."productId", "matchNote" = EXCLUDED."matchNote",
              "createdTime" = COALESCE(EXCLUDED."createdTime", "MetaAdCampaign"."createdTime"),
              "seenAt" = EXCLUDED."seenAt", "updatedAt" = EXCLUDED."updatedAt"`;
          // #231: тэр өдрийн хамгийн их өдрийн төсөв (өнгөрсөн өдрийн «төсөв vs зарцуулсан»-д)
          if (s.active && s.cents !== null) {
            await tx.$executeRaw`
              INSERT INTO "MetaSpendDay" ("campaignId", day, "accountId", "spendCents", "budgetCents", "updatedAt")
              VALUES (${String(c.id)}, ${today}, ${acc.id}, 0, ${s.cents}, ${now})
              ON CONFLICT ("campaignId", day) DO UPDATE SET "budgetCents" = GREATEST(COALESCE("MetaSpendDay"."budgetCents", 0), EXCLUDED."budgetCents"), "updatedAt" = EXCLUDED."updatedAt"`;
          }
        }
        // Жагсаалтад ороогүй (унтраасан, устгасан) кампанит → идэвхгүй
        await tx.metaAdCampaign.updateMany({ where: { accountId: acc.id, active: true, ...(seen.length ? { id: { notIn: seen } } : {}) }, data: { active: false, status: 'OFF' } });
        await tx.metaAdCampaign.updateMany({ where: { accountId: acc.id, active: false, status: { not: 'OFF' }, ...(seen.length ? { id: { notIn: seen } } : {}) }, data: { status: 'OFF' } });
      }
    }, { timeout: 60_000, maxWait: 10_000 });
    const failed = accounts.filter((a) => !a.ok);
    const spend = await syncSpend(fetched, token, st, idx, now, !!opts.force);
    await writeStatus({ lastRunAt: now.toISOString(), lastOkAt: now.toISOString(), error: failed.length ? failed.map((a) => `AD${a.ad}: ${a.error}`).join('; ') : null, accounts, okAccounts: okIds, ...spend });
    const changed = await applyToProducts(okIds);
    return { ran: true, ok: true, changed };
  } finally {
    running = false;
  }
}

/**
 * #231: өдрийн бодит зарцуулалт (insights) — 15 минут тутам. Шинэ account-ыг 30 хоногоор нөхөж, бусдыг сүүлийн 3 өдрөөр.
 * Алдаа гарвал бүүстийн уншилтыг зогсоохгүй (зөвхөн «зарцуулалт уншиж чадсангүй» гэж тэмдэглэнэ).
 */
async function syncSpend(fetched: { acc: MetaAccount; tz: string }[], token: string, st: MetaStatus, idx: CodeIndex, now: Date, force: boolean)
  : Promise<Pick<MetaStatus, 'spendAt' | 'spendError' | 'spendFull' | 'spendVer'>> {
  const keep = { spendAt: st.spendAt, spendError: st.spendError ?? null, spendFull: st.spendFull ?? [], spendVer: st.spendVer };
  // #235: чатын тоогүй уншсан account-ыг нэг удаа 30 хоногоор дахин нөхнө
  const full = new Set(st.spendVer === 2 ? keep.spendFull : []);
  const due = force || !st.spendAt || now.getTime() - Date.parse(st.spendAt) >= SPEND_MS - 10_000 || fetched.some((f) => !full.has(f.acc.id));
  if (!due || !fetched.length) return keep;
  const errors: string[] = [];
  for (const { acc, tz } of fetched) {
    const until = accountDay(tz, now);
    const since = addDays(until, -((full.has(acc.id) ? REFRESH_DAYS : BACKFILL_DAYS) - 1));
    try {
      const rows = await fetchInsights(acc, token, since, until);
      await db.$transaction(async (tx) => {
        for (const r of rows) {
          const id = String(r.campaign_id ?? ''); const day = String(r.date_start ?? '');
          if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          // Унтарсан / хуучин кампанит (Active жагсаалтад байхгүй) — нэр, барааг нь хадгална (идэвхгүй)
          const name = String(r.campaign_name ?? '').slice(0, 300); const m = matchCode(name, idx);
          await tx.$executeRaw`
            INSERT INTO "MetaAdCampaign" (id, "accountId", "adNumber", name, status, active, "productId", "matchNote", "seenAt", "updatedAt")
            VALUES (${id}, ${acc.id}, ${acc.ad}, ${name}, 'OFF', false, ${m.productId}, ${m.note}, ${now}, ${now})
            ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, "productId" = EXCLUDED."productId", "matchNote" = EXCLUDED."matchNote", "updatedAt" = EXCLUDED."updatedAt"
            WHERE NOT "MetaAdCampaign".active AND "MetaAdCampaign".name <> EXCLUDED.name`;
          await tx.$executeRaw`
            INSERT INTO "MetaSpendDay" ("campaignId", day, "accountId", "spendCents", chats, "updatedAt")
            VALUES (${id}, ${dateOnly(day)}, ${acc.id}, ${toCents(r.spend)}, ${chatsOf(r)}, ${now})
            ON CONFLICT ("campaignId", day) DO UPDATE SET "spendCents" = EXCLUDED."spendCents", chats = EXCLUDED.chats, "accountId" = EXCLUDED."accountId", "updatedAt" = EXCLUDED."updatedAt"`;
        }
      }, { timeout: 120_000, maxWait: 10_000 });
      full.add(acc.id);
    } catch (e) {
      if (!(e instanceof MetaError)) console.error('[meta-ads spend]', (e as Error).message);
      errors.push(`AD${acc.ad}: ${e instanceof MetaError ? e.message : 'зарцуулалт уншиж чадсангүй'}`);
      // Хязгаар / сүлжээ — бусад account-ыг энэ удаад үргэлжлүүлэхгүй (15 минутын дараа дахин)
      if (e instanceof MetaError && e.fatal) break;
    }
  }
  await fillCreated(fetched.map((f) => f.acc.id), token).catch((e) => console.error('[meta-ads created]', (e as Error).message));
  return { spendAt: now.toISOString(), spendError: errors.length ? errors.join('; ') : null, spendFull: [...full], spendVer: 2 };
}

/** Meta-гийн цаг («2026-12-17T10:03:11+0800») → Date */
function metaTime(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(t) ? null : new Date(t);
}
/**
 * #232: үүссэн цаг нь тодорхойгүй кампанит (зарцуулалтаар л мэдэгдсэн, унтарсан) — `?ids=` (50-аар) уншина.
 * Устгагдсан зэргээр уншигдахгүй бол анх зарцуулсан өдрөөр (ойролцоо).
 */
async function fillCreated(accounts: string[], token: string) {
  if (!accounts.length) return;
  const miss = await db.metaAdCampaign.findMany({ where: { createdTime: null, accountId: { in: accounts } }, select: { id: true }, take: 500 });
  const set = async (id: string, d: Date | null) => {
    if (d) { await db.metaAdCampaign.update({ where: { id }, data: { createdTime: d } }); return; }
    const first = await db.metaSpendDay.findFirst({ where: { campaignId: id }, orderBy: { day: 'asc' }, select: { day: true } });
    await db.metaAdCampaign.update({ where: { id }, data: { createdTime: first ? new Date(`${ymdOf(first.day)}T00:00:00+08:00`) : new Date() } });
  };
  for (let i = 0; i < miss.length; i += 50) {
    const ids = miss.slice(i, i + 50).map((x) => x.id);
    try {
      const j = await graphGet(q('', { ids: ids.join(','), fields: 'created_time' }), token) as Record<string, { created_time?: string }>;
      for (const id of ids) await set(id, metaTime(j[id]?.created_time));
    } catch (e) {
      if (e instanceof MetaError && e.fatal) return; // хязгаар / сүлжээ — дараа дахин
      // Нэг нь устгагдсан бол бүх багц алдаа — нэг нэгээр
      for (const id of ids) {
        try { const j = await graphGet(q(id, { fields: 'created_time' }), token) as { created_time?: string }; await set(id, metaTime(j.created_time)); }
        catch (e2) { if (e2 instanceof MetaError && e2.fatal) return; await set(id, null); }
      }
    }
  }
}

/** Бараа бүрийн бүүстийг Active кампанит-уудаас (зөвхөн амжилттай уншсан account-ууд) тооцож, өөрчлөгдсөнийг бичнэ */
async function applyToProducts(okAccounts: string[]): Promise<number> {
  const cfg = await getConfig();
  const rows = okAccounts.length ? await db.metaAdCampaign.findMany({ where: { active: true, accountId: { in: okAccounts } } }) : [];
  const agg = new Map<number, { zones: number; known: number; knownN: number; ad: number }>();
  for (const r of rows) {
    const pid = r.manualProductId ?? r.productId; if (!pid) continue;
    const a = agg.get(pid) ?? { zones: 0, known: 0, knownN: 0, ad: r.adNumber };
    a.zones++; a.ad = Math.min(a.ad, r.adNumber);
    if (r.dailyCents !== null) { a.known += r.dailyCents; a.knownN++; }
    agg.set(pid, a);
  }
  const boosted = await db.productMarketing.findMany({ where: { OR: [{ zones: { gt: 0 } }, { dollarTotal: { not: null } }] } });
  const ids = [...new Set([...agg.keys(), ...boosted.map((b) => b.productId)])];
  if (!ids.length) return 0;
  const [cur, products] = await Promise.all([
    db.productMarketing.findMany({ where: { productId: { in: ids } } }),
    db.product.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } }),
  ]);
  const cm = new Map(cur.map((c) => [c.productId, c])); const pm = new Map(products.map((p) => [p.id, p]));
  let changed = 0;
  for (const id of ids) {
    const p = pm.get(id); if (!p) continue;
    const c = cm.get(id); const a = agg.get(id);
    let next: BoostState;
    if (a) {
      // Төсөв нь тодорхойгүй кампанит (ховор) — тодорхой кампанит-уудын дунджаар
      const totalCents = a.knownN ? Math.round((a.known / a.knownN) * a.zones) : null;
      const dollarTotal = totalCents === null ? null : Math.max(1, Math.round(totalCents / 100));
      const dollar = dollarTotal === null ? c?.dollar ?? cfg.defaultDollar : Math.max(1, Math.round(dollarTotal / a.zones));
      next = { zones: a.zones, dollar, dollarTotal, adNumber: a.ad };
    } else next = { zones: 0, dollar: c?.dollar ?? cfg.defaultDollar, dollarTotal: null, adNumber: c?.adNumber ?? null };
    if (c && c.zones === next.zones && c.dollar === next.dollar && c.dollarTotal === next.dollarTotal && c.adNumber === next.adNumber) continue;
    if (!c && next.zones === 0) continue;
    const r = await writeBoost(META_ACTOR, p, next, { source: 'meta' });
    if (r.changed) changed++;
  }
  return changed;
}

// ───────────── Тохиргоо (Супер админ) ─────────────

export async function getMetaAdsSettings(actor: UserActor) {
  assertSA(actor);
  const [cfg, token, st, unknown] = await Promise.all([readCfg(), readToken(), readStatus(), unknownCount()]);
  return {
    enabled: cfg.enabled, accounts: cfg.accounts, tokenSet: !!token, tokenHint: token ? `…${token.slice(-4)}` : null,
    status: st, managed: await metaManaged(), unknown,
  };
}

export async function setMetaAdsSettings(actor: UserActor, b: { token?: unknown; accounts?: unknown; enabled?: unknown }) {
  assertSA(actor);
  const cur = await readCfg();
  const next: Cfg = { ...cur };
  const changed: string[] = [];
  if (b.accounts !== undefined) {
    if (!Array.isArray(b.accounts) || b.accounts.length > 20) throw badRequest('Ad account-ын жагсаалт буруу (20 хүртэл)');
    const list: MetaAccount[] = [];
    for (const x of b.accounts as { id?: unknown; ad?: unknown }[]) {
      const raw = String(x?.id ?? '').trim().replace(/^act_/i, '');
      if (!/^\d{5,20}$/.test(raw)) throw badRequest(`Ad account дугаар буруу: «${String(x?.id ?? '').slice(0, 30)}» (жишээ: act_1234567890)`);
      const ad = Number(x?.ad);
      if (!Number.isInteger(ad) || ad < 1 || ad > 999) throw badRequest('AD дугаар 1–999');
      const id = `act_${raw}`;
      if (list.some((l) => l.id === id)) throw badRequest(`${id} давхардсан`);
      if (list.some((l) => l.ad === ad)) throw badRequest(`AD${ad} давхардсан`);
      list.push({ id, ad });
    }
    next.accounts = list; changed.push('accounts');
  }
  if (b.enabled !== undefined) { next.enabled = !!b.enabled; changed.push('enabled'); }
  let tokenEnc: string | null = null;
  if (b.token !== undefined && String(b.token).trim()) {
    const t = String(b.token).trim();
    if (t.length < 20 || t.length > 1000 || /\s/.test(t)) throw badRequest('Түлхүүр буруу');
    tokenEnc = encrypt(t); changed.push('token');
  }
  if (next.enabled && !next.accounts.length) throw badRequest('Эхлээд ad account нэмнэ үү');
  if (next.enabled && !tokenEnc && !(await readToken())) throw badRequest('Эхлээд түлхүүр оруулна уу');
  await db.$transaction(async (tx) => {
    const v = next as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: KEY_CFG }, create: { key: KEY_CFG, value: v, updatedById: actor.id }, update: { value: v, updatedById: actor.id } });
    if (tokenEnc) await tx.appSetting.upsert({ where: { key: KEY_TOKEN }, create: { key: KEY_TOKEN, value: tokenEnc, updatedById: actor.id }, update: { value: tokenEnc, updatedById: actor.id } });
    // Түлхүүр түүхэнд хэзээ ч бичигдэхгүй
    await writeAudit(actor, 'settings.meta_ads', 'AppSetting', KEY_CFG, { changed, enabled: next.enabled, accounts: next.accounts } as unknown as Prisma.InputJsonValue, tx, ['settings']);
  });
  managedCache = null;
  return getMetaAdsSettings(actor);
}

/** «Шалгах»: account бүрийн нэр, валют, Active кампанит-ын тоо — юуг ч хадгалахгүй, бараанд тусгахгүй */
export async function testMetaAds(actor: UserActor) {
  assertSA(actor);
  const [cfg, token] = await Promise.all([readCfg(), readToken()]);
  if (!token) throw badRequest('Түлхүүр оруулаагүй байна');
  if (!cfg.accounts.length) throw badRequest('Ad account нэмээгүй байна');
  const products = await db.product.findMany({ where: { status: { not: 'ARCHIVED' } }, select: { id: true, code: true } });
  const idx = buildIndex(products);
  const out: (AccStatus & { active?: number; matched?: number; unknown?: number })[] = [];
  for (const acc of cfg.accounts) {
    try {
      const r = await fetchAccount(acc, token);
      const act = r.campaigns.filter((c) => campaignState(c).active);
      const matched = act.filter((c) => matchCode(String(c.name ?? ''), idx).productId !== null).length;
      out.push({ id: acc.id, ad: acc.ad, ok: r.currency === 'USD', name: r.name, currency: r.currency, timezone: r.timezone, campaigns: r.campaigns.length, active: act.length, matched, unknown: act.length - matched,
        ...(r.currency !== 'USD' ? { error: `Валют ${r.currency || '?'} — зөвхөн USD account-ыг бөглөнө` } : {}) });
    } catch (e) { out.push({ id: acc.id, ad: acc.ad, ok: false, error: e instanceof MetaError ? e.message : 'Алдаа гарлаа' }); }
  }
  return { accounts: out };
}

export async function syncNow(actor: UserActor) {
  assertSA(actor);
  const r = await syncMetaAds({ force: true });
  if (!r.ran) throw badRequest('Автомат унших унтраастай эсвэл уншиж байна');
  await writeAudit(actor, 'meta_ads.sync', 'AppSetting', KEY_STATUS, { ok: !!r.ok, changed: r.changed ?? 0, error: r.error ?? null });
  return r;
}

// ───────────── Кампанит жагсаалт, гараар холбох (маркетинг) ─────────────

async function unknownCount() {
  const st = await readStatus();
  const ok = st.okAccounts ?? [];
  if (!ok.length) return 0;
  return db.metaAdCampaign.count({ where: { active: true, productId: null, manualProductId: null, accountId: { in: ok } } });
}

/**
 * Барааны гарцын дээрх төлөв: автомат эсэх, сүүлд уншсан, алдаа, танигдаагүй тоо;
 * #230c (эзэн): нийт Active кампанит, бүүсттэй бараа, бүүст, өдрийн доллар + ad account тус бүрээр (жинхэнэ нэрээр)
 */
export async function metaBanner(actor: UserActor) {
  assertView(actor);
  const cfg = await readCfg();
  if (!cfg.enabled) return { enabled: false as const };
  const [st, managed, unknown] = await Promise.all([readStatus(), metaManaged(), unknownCount()]);
  const ok = st.okAccounts ?? [];
  const [byAcc, linked] = ok.length ? await Promise.all([
    db.$queryRaw<{ accountId: string; active: number; unknown: number }[]>`
      SELECT "accountId", count(*)::int AS active, count(*) FILTER (WHERE "productId" IS NULL AND "manualProductId" IS NULL)::int AS unknown
      FROM "MetaAdCampaign" WHERE active AND "accountId" = ANY(${ok}) GROUP BY 1`,
    db.$queryRaw<{ products: number; boosts: number; cents: bigint | null }[]>`
      SELECT count(DISTINCT COALESCE("manualProductId", "productId"))::int AS products, count(*)::int AS boosts, sum("dailyCents") AS cents
      FROM "MetaAdCampaign" WHERE active AND "accountId" = ANY(${ok}) AND COALESCE("manualProductId", "productId") IS NOT NULL`,
  ]) : [[], [{ products: 0, boosts: 0, cents: null }]];
  const am = new Map(byAcc.map((a) => [a.accountId, a]));
  const names = new Map((st.accounts ?? []).map((a) => [a.id, a.name ?? '']));
  const accounts = cfg.accounts.map((a) => ({ id: a.id, ad: a.ad, name: names.get(a.id) || `AD${a.ad}`, active: am.get(a.id)?.active ?? 0, unknown: am.get(a.id)?.unknown ?? 0, ok: ok.includes(a.id) }));
  const l = linked[0] ?? { products: 0, boosts: 0, cents: null };
  const lead = isLead(actor);
  const dup = Object.fromEntries([...(await dupProducts(ok))].map(([k, v]) => [String(k), v]));
  return {
    enabled: true as const, managed, lastOkAt: st.lastOkAt ?? null, error: st.error ?? null, unknown,
    // #231: нийт доллар — зөвхөн удирдлага
    totals: { active: accounts.reduce((x, a) => x + a.active, 0), products: l.products, boosts: l.boosts, dollars: lead ? Math.round(Number(l.cents ?? 0) / 100) : null },
    accounts,
    spend: await spendBrief(actor, lead), spendError: lead ? st.spendError ?? null : null, spendAt: st.spendAt ?? null,
    /** #232: давхар AD — барааId → Active бүүсттэй AD дугаарууд (2+) */
    dup,
  };
}

/** #232 (эзэн): нэг бараа 2+ ad account-д Active — барааId → AD дугаарууд */
async function dupProducts(ok: string[]): Promise<Map<number, number[]>> {
  if (!ok.length) return new Map();
  const rows = await db.$queryRaw<{ pid: number; ads: number[] }[]>`
    SELECT COALESCE("manualProductId", "productId") AS pid, array_agg(DISTINCT "adNumber" ORDER BY "adNumber") AS ads
    FROM "MetaAdCampaign" WHERE active AND "accountId" = ANY(${ok}) AND COALESCE("manualProductId", "productId") IS NOT NULL
    GROUP BY 1 HAVING count(DISTINCT "accountId") > 1`;
  return new Map(rows.map((r) => [r.pid, r.ads]));
}

// ───────────── #231: Бодит зарцуулалт (өдрөөр) ─────────────

const SPEND_DAYS = 30;
/** Энгийн маркетинг — зөвхөн өөрийн хариуцсан бараа */
async function ownProducts(actor: UserActor): Promise<number[] | null> {
  if (isLead(actor)) return null;
  return (await db.productMarketing.findMany({ where: { ownerId: actor.id }, select: { productId: true } })).map((x) => x.productId);
}
const pidSql = Prisma.sql`COALESCE(c."manualProductId", c."productId")`;
/** Өнөөдөр, өчигдрийн төсөв / зарцуулсан (доллар, 2 оронтой) — удирдлагад нийт, маркетингт өөрийн барааных */
async function spendBrief(actor: UserActor, lead: boolean) {
  const today = ubDay(); const from = addDays(today, -1);
  const own = lead ? null : await ownProducts(actor);
  if (own && !own.length) return [];
  const f = own ? Prisma.sql`AND ${pidSql} = ANY(${own}::int[])` : Prisma.empty;
  const rows = await db.$queryRaw<{ day: Date; spend: bigint | null; budget: bigint | null; chats: bigint | null }[]>`
    SELECT s.day, sum(s."spendCents") AS spend, sum(s."budgetCents") AS budget, sum(s.chats) AS chats
    FROM "MetaSpendDay" s JOIN "MetaAdCampaign" c ON c.id = s."campaignId"
    WHERE s.day >= ${dateOnly(from)} AND s.day <= ${dateOnly(today)} ${f} GROUP BY 1`;
  const m = new Map(rows.map((r) => [ymdOf(r.day), r]));
  return [today, from].map((d) => {
    const spend = Number(m.get(d)?.spend ?? 0) / 100; const chats = Number(m.get(d)?.chats ?? 0);
    return { day: d, today: d === today, spend, budget: m.get(d)?.budget === null || m.get(d) === undefined ? null : Number(m.get(d)!.budget) / 100, chats, per5: per5(chats, spend) };
  });
}

const r2 = (cents: number) => Math.round(cents) / 100;
/**
 * Өдрийн зарцуулалт: бараа бүрээр (төсөв, зарцуулсан, захиалга, зорилт) + удирдлагад нийт ба ad account-аар.
 * Өдөр = Meta-гийн (ad account-ын) өдөр; захиалга = УБ өдөр.
 */
export async function metaSpend(actor: UserActor, p: { day?: string; page?: number; q?: string }) {
  assertView(actor);
  const today = ubDay();
  const days = Array.from({ length: SPEND_DAYS }, (_, i) => addDays(today, -i));
  const day = p.day && days.includes(p.day) ? p.day : addDays(today, -1);
  const lead = isLead(actor);
  const own = await ownProducts(actor);
  const st = await readStatus();
  const f = own ? Prisma.sql`AND ${pidSql} = ANY(${own.length ? own : [0]}::int[])` : Prisma.empty;
  const qq = String(p.q ?? '').trim().slice(0, 60);
  const prods = await db.$queryRaw<{ pid: number | null; spend: bigint; budget: bigint | null; n: number; chats: bigint }[]>`
    SELECT ${pidSql} AS pid, sum(s."spendCents") AS spend, sum(s."budgetCents") AS budget, count(*)::int AS n, sum(s.chats) AS chats
    FROM "MetaSpendDay" s JOIN "MetaAdCampaign" c ON c.id = s."campaignId"
    WHERE s.day = ${dateOnly(day)} ${f} GROUP BY 1`;
  const known = prods.filter((x): x is typeof x & { pid: number } => x.pid !== null);
  const info = known.length ? await db.product.findMany({ where: { id: { in: known.map((x) => x.pid) } }, select: { id: true, code: true, name: true } }) : [];
  const im = new Map(info.map((x) => [x.id, x]));
  let list = known.map((x) => ({ productId: x.pid, code: im.get(x.pid)?.code ?? '', name: im.get(x.pid)?.name ?? '', campaigns: x.n, spend: r2(Number(x.spend)), budget: x.budget === null ? null : r2(Number(x.budget)), chats: Number(x.chats ?? 0) }))
    .filter((x) => x.spend > 0 || (x.budget ?? 0) > 0);
  if (qq) { const l = qq.toLowerCase(); list = list.filter((x) => x.code.toLowerCase().includes(l) || x.name.toLowerCase().includes(l)); }
  list.sort((a, b) => b.spend - a.spend || (b.budget ?? 0) - (a.budget ?? 0) || a.code.localeCompare(b.code));
  const total = list.length; const pages = Math.max(1, Math.ceil(total / PAGE));
  const page = Math.min(Math.max(1, Number(p.page) || 1), pages);
  const slice = list.slice((page - 1) * PAGE, page * PAGE);
  const aggs = slice.length ? await unitsByDay(day, day, slice.map((x) => x.productId)) : [];
  const om = new Map(aggs.map((a) => [a.productId, a.orders]));
  const rows = slice.map((x) => { const orders = om.get(x.productId) ?? 0; return { ...x, orders, target: x.spend > 0 ? Math.max(1, Math.round(x.spend)) : 0, per5: per5(x.chats, x.spend), conv: x.chats > 0 ? Math.round((orders / x.chats) * 100) : null }; });
  let totals: null | { spend: number; budget: number | null; unknownSpend: number; chats: number; per5: number | null; accounts: { id: string; ad: number; name: string; spend: number; budget: number | null; chats: number; per5: number | null }[] } = null;
  if (lead) {
    const acc = await db.$queryRaw<{ accountId: string; spend: bigint; budget: bigint | null; unknown: bigint; chats: bigint }[]>`
      SELECT s."accountId", sum(s."spendCents") AS spend, sum(s."budgetCents") AS budget, sum(s.chats) AS chats, coalesce(sum(s."spendCents") FILTER (WHERE ${pidSql} IS NULL), 0) AS unknown
      FROM "MetaSpendDay" s JOIN "MetaAdCampaign" c ON c.id = s."campaignId" WHERE s.day = ${dateOnly(day)} GROUP BY 1`;
    const names = new Map((st.accounts ?? []).map((a) => [a.id, a]));
    const cfg = await readCfg();
    const ads = new Map(cfg.accounts.map((a) => [a.id, a.ad]));
    const budgets = acc.filter((a) => a.budget !== null);
    const tSpend = r2(acc.reduce((x, a) => x + Number(a.spend), 0)); const tChats = acc.reduce((x, a) => x + Number(a.chats ?? 0), 0);
    totals = {
      spend: tSpend, chats: tChats, per5: per5(tChats, tSpend),
      budget: budgets.length ? r2(budgets.reduce((x, a) => x + Number(a.budget), 0)) : null,
      unknownSpend: r2(acc.reduce((x, a) => x + Number(a.unknown), 0)),
      accounts: acc.map((a) => ({ id: a.accountId, ad: ads.get(a.accountId) ?? names.get(a.accountId)?.ad ?? 0, name: names.get(a.accountId)?.name || a.accountId, spend: r2(Number(a.spend)), budget: a.budget === null ? null : r2(Number(a.budget)), chats: Number(a.chats ?? 0), per5: per5(Number(a.chats ?? 0), r2(Number(a.spend))) }))
        .sort((a, b) => a.ad - b.ad),
    };
  }
  // Улаанбаатар биш цагийн бүстэй account (өдөр нь зөрж болно)
  const tzWarn = lead ? (st.accounts ?? []).filter((a) => a.ok && a.timezone && a.timezone !== 'Asia/Ulaanbaatar').map((a) => ({ ad: a.ad, timezone: a.timezone! })) : [];
  return { day, days, today, isToday: day === today, lead, rows, total, page, pages, totals, tzWarn, spendAt: st.spendAt ?? null, spendError: lead ? st.spendError ?? null : null };
}

/** Нэг барааны сүүлийн 14 хоногийн төсөв / зарцуулсан / захиалга — удирдлага эсвэл хариуцагч */
export async function productSpend(actor: UserActor, productIdIn: unknown) {
  assertView(actor);
  const pid = Number(productIdIn);
  if (!Number.isInteger(pid) || pid <= 0) throw badRequest('Бараа буруу');
  const own = await ownProducts(actor);
  if (own && !own.includes(pid)) return { allowed: false as const, days: [] };
  const today = ubDay(); const from = addDays(today, -13);
  const [rows, aggs] = await Promise.all([
    db.$queryRaw<{ day: Date; spend: bigint; budget: bigint | null; chats: bigint }[]>`
      SELECT s.day, sum(s."spendCents") AS spend, sum(s."budgetCents") AS budget, sum(s.chats) AS chats
      FROM "MetaSpendDay" s JOIN "MetaAdCampaign" c ON c.id = s."campaignId"
      WHERE s.day >= ${dateOnly(from)} AND ${pidSql} = ${pid} GROUP BY 1`,
    unitsByDay(from, today, [pid]),
  ]);
  const m = new Map(rows.map((r) => [ymdOf(r.day), r])); const om = new Map(aggs.map((a) => [a.day, a.orders]));
  const days = Array.from({ length: 14 }, (_, i) => addDays(today, -i)).map((d) => {
    const r = m.get(d); const spend = r ? r2(Number(r.spend)) : 0; const chats = r ? Number(r.chats ?? 0) : 0; const orders = om.get(d) ?? 0;
    return { day: d, today: d === today, spend, budget: r?.budget === null || !r ? null : r2(Number(r.budget)), orders, target: spend > 0 ? Math.max(1, Math.round(spend)) : 0, chats, per5: per5(chats, spend), conv: chats > 0 ? Math.round((orders / chats) * 100) : null };
  }).filter((x) => x.spend > 0 || x.budget !== null || x.orders > 0);
  return { allowed: true as const, days };
}

const PAGE = 50;
/** tab: unknown (Танигдаагүй) | active (бүх Active) | skipped (#230c: Meta-д асаалттай ч Ads Manager-ийн «Active» биш) | product (нэг барааны кампанит-ууд); account — нэг ad account */
export async function metaCampaigns(actor: UserActor, p: { tab?: string; q?: string; page?: number; productId?: unknown; account?: string }) {
  assertView(actor);
  const st = await readStatus();
  const ok = st.okAccounts ?? [];
  const where: Prisma.MetaAdCampaignWhereInput = { accountId: { in: ok } };
  if (p.tab === 'product') {
    const pid = Number(p.productId);
    if (!Number.isInteger(pid) || pid <= 0) throw badRequest('Бараа буруу');
    where.OR = [{ manualProductId: pid }, { manualProductId: null, productId: pid }];
    where.active = true; // #235 (эзэн): унтарсан кампанит харуулахгүй (зарцуулалт нь тооцоонд хэвээр)
  } else if (p.tab === 'skipped') {
    where.active = false; where.status = { in: ['NO_ADSET', 'SCHEDULED', 'ENDED', 'NO_ADS'] };
  } else {
    where.active = true;
    if (p.tab !== 'active') { where.productId = null; where.manualProductId = null; }
  }
  if (p.account && ok.includes(p.account)) where.accountId = p.account;
  const qq = String(p.q ?? '').trim().slice(0, 60);
  if (qq) where.name = { contains: qq, mode: 'insensitive' };
  const total = await db.metaAdCampaign.count({ where });
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const page = Math.min(Math.max(1, Number(p.page) || 1), pages);
  const rows = await db.metaAdCampaign.findMany({ where, orderBy: [{ active: 'desc' }, { seenAt: 'desc' }, { name: 'asc' }], skip: (page - 1) * PAGE, take: PAGE });
  const pids = [...new Set(rows.map((r) => r.manualProductId ?? r.productId).filter((x): x is number => !!x))];
  const prods = pids.length ? await db.product.findMany({ where: { id: { in: pids } }, select: { id: true, code: true, name: true, status: true } }) : [];
  const pm = new Map(prods.map((x) => [x.id, x]));
  const names = new Map((st.accounts ?? []).map((a) => [a.id, a.name ?? '']));
  const skipped = await db.metaAdCampaign.count({ where: { accountId: { in: ok }, active: false, status: { in: ['NO_ADSET', 'SCHEDULED', 'ENDED', 'NO_ADS'] } } });
  const dup = await dupProducts(ok);
  return {
    skipped,
    rows: rows.map((r) => {
      const pid = r.manualProductId ?? r.productId; const pr = pid ? pm.get(pid) : undefined;
      return { id: r.id, name: r.name, ad: r.adNumber, account: names.get(r.accountId) || `AD${r.adNumber}`, active: r.active, reason: r.active ? null : REASON_TEXT[r.status as InactiveReason] ?? REASON_TEXT.OFF, dollar: r.dailyCents === null ? null : Math.round(r.dailyCents) / 100, note: r.matchNote, manual: r.manualProductId !== null, linkedByName: r.linkedByName,
        seenAt: r.seenAt, product: pr ? { id: pr.id, code: pr.code, name: pr.name, stopped: pr.status !== 'ACTIVE' } : null,
        // #232: энэ бараа өөр ad account-д бас Active бүүсттэй
        alsoIn: pid && r.active ? (dup.get(pid) ?? []).filter((a) => a !== r.adNumber) : [] };
    }),
    total, page, pages, unknown: await unknownCount(), lastOkAt: st.lastOkAt ?? null,
  };
}

/** Кампанит-ыг бараатай гараар холбох (productId хоосон бол гараар холбосныг арилгаж, нэрээр танихад буцна) */
export async function linkCampaign(actor: UserActor, b: { campaignId?: unknown; productId?: unknown }) {
  assertView(actor);
  const id = String(b.campaignId ?? '');
  const c = await db.metaAdCampaign.findUnique({ where: { id } });
  if (!c) throw notFound('Кампанит олдсонгүй');
  let product: { id: number; code: string; name: string } | null = null;
  if (b.productId !== null && b.productId !== undefined && b.productId !== '') {
    product = await db.product.findFirst({ where: { id: Number(b.productId), status: { not: 'ARCHIVED' } }, select: { id: true, code: true, name: true } });
    if (!product) throw notFound('Бараа олдсонгүй');
  }
  await db.$transaction(async (tx) => {
    await tx.metaAdCampaign.update({ where: { id }, data: { manualProductId: product?.id ?? null, linkedByName: product ? actor.name : null } });
    await writeAudit(actor, 'meta_ads.link', 'MetaAdCampaign', id, { campaign: c.name, product: product ? `${product.code} ${product.name}` : null, before: c.manualProductId }, tx);
  });
  // Холбоосыг шууд тусгана (Meta-г дахин уншихгүй)
  if (await metaManaged()) await applyToProducts((await readStatus()).okAccounts ?? []);
  return { ok: true };
}

// ───────────── #232: Маркетингийн ажилтан тус бүрийн үнэлгээ (товчлолоор) ─────────────

/** Кампанит-ын нэрний эхний үг (жижиг үсгээр): «DAV - гутлын үдээс 0124» → dav. Код, тоо бол null */
export function campaignTag(name: string): string | null {
  const t = name.trim().split(/[\s\-–—_|,.:;/()[\]]+/).filter(Boolean)[0];
  if (!t || /^\d+$/.test(t) || /^[A-Za-z]*\d{4}[A-Za-z]?$/.test(t) || t.length > 20) return null;
  return t.toLowerCase();
}
export interface TagMap { tag: string; userId: string }
async function readTags(): Promise<TagMap[]> {
  const r = await db.appSetting.findUnique({ where: { key: KEY_TAGS } });
  const v = (r?.value ?? {}) as { tags?: TagMap[] };
  return Array.isArray(v.tags) ? v.tags : [];
}
const marketersList = () => db.user.findMany({ where: { isActive: true, roles: { hasSome: ['MARKETING', 'MARKETING_LEAD'] } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
const assertTagEditor = (a: UserActor) => { if (!a.roles.some((r) => r === 'SUPER_ADMIN' || r === 'MARKETING_LEAD')) throw forbidden('Супер админ, Ахлах маркетинг засна'); };

/** Товчлолын тохиргоо + 30 хоногт гарсан оноогоогүй товчлолууд */
export async function getTags(actor: UserActor) {
  assertView(actor);
  const [tags, users] = await Promise.all([readTags(), marketersList()]);
  const known = new Set(tags.map((t) => t.tag));
  const names = await db.metaAdCampaign.findMany({ where: { OR: [{ createdTime: { gte: new Date(Date.now() - 30 * 86_400_000) } }, { active: true }] }, select: { name: true } });
  const cnt = new Map<string, number>();
  for (const n of names) { const t = campaignTag(n.name); if (t && !known.has(t)) cnt.set(t, (cnt.get(t) ?? 0) + 1); }
  return {
    canEdit: actor.roles.some((r) => r === 'SUPER_ADMIN' || r === 'MARKETING_LEAD'),
    tags, users,
    unmapped: [...cnt].map(([tag, n]) => ({ tag, campaigns: n })).sort((a, b) => b.campaigns - a.campaigns).slice(0, 100),
  };
}
export async function setTags(actor: UserActor, b: { tags?: unknown }) {
  assertTagEditor(actor);
  if (!Array.isArray(b.tags) || b.tags.length > 200) throw badRequest('Товчлолын жагсаалт буруу (200 хүртэл)');
  const users = new Map((await marketersList()).map((u) => [u.id, u.name]));
  const list: TagMap[] = [];
  for (const x of b.tags as { tag?: unknown; userId?: unknown }[]) {
    const tag = String(x?.tag ?? '').trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > 20 || /[\s\-–—_|,.:;/()[\]]/.test(tag) || campaignTag(tag) !== tag) throw badRequest(`Товчлол буруу: «${tag.slice(0, 20)}» (нэг үг, 20 хүртэл тэмдэгт)`);
    const userId = String(x?.userId ?? '');
    if (!users.has(userId)) throw badRequest(`«${tag}» — маркетингийн ажилтан сонгоно уу`);
    if (list.some((l) => l.tag === tag)) throw badRequest(`«${tag}» давхардсан`);
    list.push({ tag, userId });
  }
  const before = await readTags();
  const value = { tags: list } as unknown as Prisma.InputJsonValue;
  await db.$transaction(async (tx) => {
    await tx.appSetting.upsert({ where: { key: KEY_TAGS }, create: { key: KEY_TAGS, value, updatedById: actor.id }, update: { value, updatedById: actor.id } });
    await writeAudit(actor, 'meta_ads.tags', 'AppSetting', KEY_TAGS, { before: before.map((t) => `${t.tag}→${users.get(t.userId) ?? t.userId}`), after: list.map((t) => `${t.tag}→${users.get(t.userId)}`) } as unknown as Prisma.InputJsonValue, tx, ['settings']);
  });
  return getTags(actor);
}

const MAX_EVAL_DAYS = 62;
function evalRange(fromIn?: string, toIn?: string) {
  const today = ubDay();
  const ok = (x?: string) => !!x && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x));
  let to = ok(toIn) ? toIn! : today; if (to > today) to = today;
  let from = ok(fromIn) ? fromIn! : to; if (from > to) from = to;
  if (addDays(from, MAX_EVAL_DAYS - 1) < to) from = addDays(to, -(MAX_EVAL_DAYS - 1));
  return { from, to, today };
}
const ubYmd = (d: Date) => ubDay(d);
interface CampInfo { id: string; name: string; accountId: string; adNumber: number; active: boolean; pid: number | null; created: string; key: string }
/** Кампанит → бүлэг (ажилтан эсвэл «tag:xxx» оноогоогүй, «tag:» товчлолгүй) */
function groupKey(name: string, tm: Map<string, string>) {
  const t = campaignTag(name);
  return t ? tm.get(t) ?? `tag:${t}` : 'tag:';
}

/** Үнэлгээний түүхий өгөгдөл: хугацаанд үүссэн кампанит + хугацааны зарцуулалт, захиалгын хуваарилалт */
async function evalData(from: string, to: string) {
  const tags = await readTags();
  const tm = new Map(tags.map((t) => [t.tag, t.userId]));
  const t0 = new Date(`${from}T00:00:00+08:00`), t1 = new Date(`${addDays(to, 1)}T00:00:00+08:00`);
  // Хугацаанд үүссэн (үүссэн цаг тодорхойгүй бол ERP-д анх бүртгэгдсэн цаг)
  const created = await db.$queryRaw<{ id: string; name: string; accountId: string; adNumber: number; active: boolean; pid: number | null; ct: Date }[]>`
    SELECT id, name, "accountId", "adNumber", active, COALESCE("manualProductId", "productId") AS pid, COALESCE("createdTime", "createdAt") AS ct
    FROM "MetaAdCampaign" WHERE COALESCE("createdTime", "createdAt") >= ${t0} AND COALESCE("createdTime", "createdAt") < ${t1}`;
  const spend = await db.$queryRaw<{ id: string; name: string; accountId: string; adNumber: number; active: boolean; pid: number | null; ct: Date; day: Date; cents: number; chats: number }[]>`
    SELECT c.id, c.name, c."accountId", c."adNumber", c.active, COALESCE(c."manualProductId", c."productId") AS pid, COALESCE(c."createdTime", c."createdAt") AS ct, s.day, s."spendCents" AS cents, s.chats
    FROM "MetaSpendDay" s JOIN "MetaAdCampaign" c ON c.id = s."campaignId"
    WHERE s.day >= ${dateOnly(from)} AND s.day <= ${dateOnly(addDays(to, 1))} AND (s."spendCents" > 0 OR s.chats > 0)`;
  const camps = new Map<string, CampInfo>();
  const add = (r: { id: string; name: string; accountId: string; adNumber: number; active: boolean; pid: number | null; ct: Date }) => {
    if (!camps.has(r.id)) camps.set(r.id, { id: r.id, name: r.name, accountId: r.accountId, adNumber: r.adNumber, active: r.active, pid: r.pid, created: ubYmd(r.ct), key: groupKey(r.name, tm) });
  };
  created.forEach(add); spend.forEach(add);
  // campaignId|day → цент (хугацаа + дараагийн өдөр — «маргааш нь тогтсон»)
  const sp = new Map<string, number>(); const prodDay = new Map<string, number>(); const ch = new Map<string, number>();
  for (const r of spend) {
    const d = ymdOf(r.day); if (r.cents > 0) sp.set(`${r.id}|${d}`, r.cents); if (r.chats > 0) ch.set(`${r.id}|${d}`, r.chats);
    if (r.pid && d <= to) prodDay.set(`${r.pid}|${d}`, (prodDay.get(`${r.pid}|${d}`) ?? 0) + r.cents);
  }
  const pids = [...new Set([...prodDay.keys()].map((k) => Number(k.split('|')[0])))];
  const aggs = pids.length ? await unitsByDay(from, to, pids) : [];
  const om = new Map(aggs.map((a) => [`${a.productId}|${a.day}`, a.orders]));
  /** Кампанит-д ногдох захиалга (тэр өдрийн барааны зарцуулалтын харьцаагаар) */
  const ordersOf = (c: CampInfo, d: string) => {
    if (!c.pid) return 0; const cents = sp.get(`${c.id}|${d}`) ?? 0; const tot = prodDay.get(`${c.pid}|${d}`) ?? 0;
    return tot > 0 ? ((om.get(`${c.pid}|${d}`) ?? 0) * cents) / tot : 0;
  };
  const createdIds = new Set(created.map((c) => c.id));
  const dup = await dupProducts((await readStatus()).okAccounts ?? []);
  return { tags, tm, camps, sp, ch, ordersOf, createdIds, dup };
}
const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * #232: ажилтан тус бүрийн үнэлгээ. Удирдлага бүгдийг (оноогоогүй товчлол ч), энгийн маркетинг зөвхөн өөрийгөө.
 * «Маргааш нь тогтсон» = үүссэн дараагийн өдөр нь мөнгө зарцуулсан; өнөөдөр үүссэн бол «хүлээгдэж буй».
 */
export async function marketerEval(actor: UserActor, p: { from?: string; to?: string }) {
  assertView(actor);
  const { from, to, today } = evalRange(p.from, p.to);
  const lead = isLead(actor);
  const users = await marketersList();
  const un = new Map(users.map((u) => [u.id, u.name]));
  const { camps, sp, ch, ordersOf, createdIds, dup } = await evalData(from, to);
  const days: string[] = []; for (let d = to; d >= from; d = addDays(d, -1)) days.push(d);
  type Agg = { created: number; survived: number; pending: number; active: number; off: number; dup: number; spendCents: number; orders: number; chats: number; boosts: number; goalMet: number;
    daily: Map<string, { created: number; survived: number; spendCents: number; orders: number; chats: number }> };
  const by = new Map<string, Agg>();
  const g = (k: string) => { let a = by.get(k); if (!a) { a = { created: 0, survived: 0, pending: 0, active: 0, off: 0, dup: 0, spendCents: 0, orders: 0, chats: 0, boosts: 0, goalMet: 0, daily: new Map() }; by.set(k, a); } return a; };
  const dd = (a: Agg, d: string) => { let x = a.daily.get(d); if (!x) { x = { created: 0, survived: 0, spendCents: 0, orders: 0, chats: 0 }; a.daily.set(d, x); } return x; };
  for (const c of camps.values()) {
    const a = g(c.key);
    if (createdIds.has(c.id)) {
      a.created++; const x = dd(a, c.created); x.created++;
      if (c.created >= today) a.pending++;
      else if ((sp.get(`${c.id}|${addDays(c.created, 1)}`) ?? 0) > 0) { a.survived++; x.survived++; }
      if (c.active) { a.active++; if (c.pid && dup.has(c.pid)) a.dup++; } else a.off++;
    }
    let cents = 0, orders = 0;
    for (const d of days) {
      const cc = ch.get(`${c.id}|${d}`) ?? 0; if (cc) { a.chats += cc; dd(a, d).chats += cc; }
      const ce = sp.get(`${c.id}|${d}`) ?? 0; if (!ce) continue;
      const o = ordersOf(c, d); cents += ce; orders += o;
      const x = dd(a, d); x.spendCents += ce; x.orders += o;
    }
    if (cents > 0) { a.boosts++; a.spendCents += cents; a.orders += orders; if (orders >= Math.max(1, Math.round(cents / 100)) - 1e-9) a.goalMet++; }
  }
  const rows = [...by].filter(([k]) => lead || k === actor.id).map(([k, a]) => {
    const tag = k.startsWith('tag:') ? k.slice(4) : null;
    return {
      key: k, userId: tag === null ? k : null, name: tag === null ? un.get(k) ?? 'Хуучин ажилтан' : tag ? `❓ «${tag}» — ажилтан оноогоогүй` : '❓ Товчлолгүй кампанит',
      unmapped: tag !== null, created: a.created, survived: a.survived, pending: a.pending, active: a.active, off: a.off, dup: a.dup,
      survivedPct: a.created - a.pending > 0 ? Math.round((a.survived / (a.created - a.pending)) * 100) : null,
      spend: a.spendCents / 100, orders: r1(a.orders), perOrder: a.orders > 0 ? Math.round(a.spendCents / a.orders) / 100 : null, boosts: a.boosts, goalMet: a.goalMet,
      chats: a.chats, per5: per5(a.chats, a.spendCents / 100),
      daily: days.map((d) => { const x = a.daily.get(d); return { day: d, created: x?.created ?? 0, survived: x?.survived ?? 0, spend: (x?.spendCents ?? 0) / 100, orders: r1(x?.orders ?? 0), chats: x?.chats ?? 0, per5: per5(x?.chats ?? 0, (x?.spendCents ?? 0) / 100) }; })
        .filter((x) => x.created || x.spend || x.orders || x.chats),
    };
  }).sort((x, y) => Number(x.unmapped) - Number(y.unmapped) || y.created - x.created || y.spend - x.spend);
  // Өөрийн мөргүй энгийн маркетинг — хоосон мөр (товчлол оноогоогүй)
  if (!lead && !rows.length) rows.push({ key: actor.id, userId: actor.id, name: actor.name, unmapped: false, created: 0, survived: 0, pending: 0, active: 0, off: 0, dup: 0, survivedPct: null, spend: 0, orders: 0, perOrder: null, boosts: 0, goalMet: 0, chats: 0, per5: null, daily: [] });
  return { from, to, today, lead, rows };
}

/** Нэг ажилтны (эсвэл оноогоогүй товчлолын) кампанит-ууд — хугацаанд үүссэн эсвэл зарцуулсан */
export async function marketerCampaigns(actor: UserActor, p: { key?: string; from?: string; to?: string; page?: number }) {
  assertView(actor);
  const key = String(p.key ?? '');
  if (!isLead(actor) && key !== actor.id) throw forbidden();
  const { from, to, today } = evalRange(p.from, p.to);
  const { camps, sp, ch, ordersOf, createdIds, dup } = await evalData(from, to);
  const days: string[] = []; for (let d = to; d >= from; d = addDays(d, -1)) days.push(d);
  const st = await readStatus(); const names = new Map((st.accounts ?? []).map((a) => [a.id, a.name ?? '']));
  const list = [...camps.values()].filter((c) => c.key === key).map((c) => {
    let cents = 0, orders = 0, chats = 0;
    for (const d of days) { chats += ch.get(`${c.id}|${d}`) ?? 0; const ce = sp.get(`${c.id}|${d}`) ?? 0; if (ce) { cents += ce; orders += ordersOf(c, d); } }
    const isNew = createdIds.has(c.id);
    return { id: c.id, name: c.name, ad: c.adNumber, account: names.get(c.accountId) || `AD${c.adNumber}`, created: c.created, isNew, active: c.active,
      survived: !isNew ? null : c.created >= today ? null : (sp.get(`${c.id}|${addDays(c.created, 1)}`) ?? 0) > 0,
      spend: cents / 100, orders: r1(orders), target: cents > 0 ? Math.max(1, Math.round(cents / 100)) : 0, productId: c.pid, chats, per5: per5(chats, cents / 100),
      alsoIn: c.active && c.pid ? (dup.get(c.pid) ?? []).filter((a) => a !== c.adNumber) : [] };
  }).sort((a, b) => b.created.localeCompare(a.created) || b.spend - a.spend);
  const total = list.length; const pages = Math.max(1, Math.ceil(total / PAGE));
  const page = Math.min(Math.max(1, Number(p.page) || 1), pages);
  const slice = list.slice((page - 1) * PAGE, page * PAGE);
  const pids = [...new Set(slice.map((x) => x.productId).filter((x): x is number => !!x))];
  const prods = pids.length ? await db.product.findMany({ where: { id: { in: pids } }, select: { id: true, code: true, name: true } }) : [];
  const pm = new Map(prods.map((x) => [x.id, x]));
  return { from, to, total, page, pages, rows: slice.map((x) => ({ ...x, product: x.productId ? pm.get(x.productId) ?? null : null })) };
}
