import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #231 — Meta-гийн өдрийн БОДИТ зарцуулалт (insights). Хуурамч fetch — жинхэнэ түлхүүр, сүлжээ ашиглахгүй. */
let db: typeof import('@/lib/db').db;
let M: typeof import('@/lib/services/meta-ads');
let OF: typeof import('@/lib/services/outflow');
let P: typeof import('@/lib/services/products');
let ubDay: typeof import('@/lib/ubdate').ubDay;
let addDays: typeof import('@/lib/services/delivery/core').addDays;

beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  M = await import('@/lib/services/meta-ads');
  OF = await import('@/lib/services/outflow');
  P = await import('@/lib/services/products');
  ubDay = (await import('@/lib/ubdate')).ubDay;
  addDays = (await import('@/lib/services/delivery/core')).addDays;
});
let seq = 0;
async function actor(roles: Role[]): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(77000000 + seq), name: `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
async function err(p: Promise<unknown>, status: number) {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(AppError); expect((e as AppError).status).toBe(status); return; }
  throw new Error(`Алдаа гарах ёстой байсан (${status})`);
}

const TOKEN = 'EAAtest' + 'y'.repeat(40);
let tz = 'Asia/Ulaanbaatar';
let insights: { campaign_id: string; campaign_name: string; spend: string; date_start: string }[] = [];
let insightsDown = false;
let ranges: { since: string; until: string }[] = [];
let calls: { url: string; auth: string | null }[] = [];
const campaigns = [
  { id: 'c1', name: 'one - sushi maker 0260', effective_status: 'ACTIVE', daily_budget: '500', adsets: { data: [{ effective_status: 'ACTIVE' }] } },
  { id: 'c2', name: 'mega yellow - бордоо 0204', effective_status: 'ACTIVE', daily_budget: '1000', adsets: { data: [{ effective_status: 'ACTIVE' }] } },
];
function fakeMeta() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[1] !== 'act_111111') return new Response(JSON.stringify({ error: { message: 'x', code: 100 } }), { status: 400 });
    if (parts[2] === 'campaigns') return new Response(JSON.stringify({ data: campaigns, paging: {} }));
    if (parts[2] === 'insights') {
      if (insightsDown) return new Response(JSON.stringify({ error: { message: 'limit', code: 17 } }), { status: 400 });
      const r = JSON.parse(u.searchParams.get('time_range')!) as { since: string; until: string };
      if (!u.searchParams.get('after')) ranges.push(r);
      expect(u.searchParams.get('level')).toBe('campaign');
      expect(u.searchParams.get('time_increment')).toBe('1');
      const data = insights.filter((x) => x.date_start >= r.since && x.date_start <= r.until);
      // Хуудаслалт: 3 мөр / хуудас
      const after = Number(u.searchParams.get('after') ?? 0);
      const next = after + 3 < data.length ? (() => { const n = new URL(url); n.searchParams.set('after', String(after + 3)); return n.toString(); })() : undefined;
      return new Response(JSON.stringify({ data: data.slice(after, after + 3), paging: next ? { next } : {} }));
    }
    return new Response(JSON.stringify({ id: 'act_111111', name: 'Zagalmai 1', currency: 'USD', account_status: 1, timezone_name: tz }));
  }));
}
afterEach(() => { vi.unstubAllGlobals(); });

let sa: UserActor; let lead: UserActor; let mk: UserActor; let op: UserActor;
const pid: Record<string, number> = {};
let today = ''; let y = '';

beforeEach(async () => {
  await resetDb(db as never);
  sa = await actor(['SUPER_ADMIN']); lead = await actor(['MARKETING_LEAD']); mk = await actor(['MARKETING']); op = await actor(['OPERATOR']);
  for (const code of ['GSHOPY0260', 'GSHOPY0204']) pid[code] = (await P.createProduct(sa, { code, name: `Бараа ${code}`, price: 20000 })).id;
  await db.productMarketing.create({ data: { productId: pid.GSHOPY0260!, ownerId: mk.id } });
  today = ubDay(); y = addDays(today, -1);
  insights = [
    { campaign_id: 'c1', campaign_name: 'one - sushi maker 0260', spend: '7.53', date_start: y },
    { campaign_id: 'c1', campaign_name: 'one - sushi maker 0260', spend: '2.10', date_start: today },
    { campaign_id: 'c2', campaign_name: 'mega yellow - бордоо 0204', spend: '12.00', date_start: y },
    // Унтарсан (Active жагсаалтад байхгүй) кампанит — нэрээр бараа танина
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '1.00', date_start: y },
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '3.00', date_start: addDays(today, -20) },
    // 30 хоногоос хуучин — уншигдахгүй
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '9.00', date_start: addDays(today, -40) },
    { campaign_id: 'c8', campaign_name: 'нэргүй кампанит', spend: '4.00', date_start: y },
  ];
  insightsDown = false; ranges = []; calls = []; tz = 'Asia/Ulaanbaatar';
  fakeMeta();
  await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }], enabled: true });
});

describe('#231 бодит зарцуулалт (цэвэр функц)', () => {
  it('accountDay, toCents, spendTarget', () => {
    const at = new Date('2026-12-16T20:00:00Z'); // УБ 12/17 04:00, Лос-Анжелес 12/16 12:00
    expect(M.accountDay('Asia/Ulaanbaatar', at)).toBe('2026-12-17');
    expect(M.accountDay('America/Los_Angeles', at)).toBe('2026-12-16');
    expect(M.accountDay('Буруу/Бүс', at)).toBe('2026-12-17');
    expect(M.toCents('7.53')).toBe(753); expect(M.toCents('0')).toBe(0); expect(M.toCents(undefined)).toBe(0); expect(M.toCents('abc')).toBe(0);
    expect(OF.spendTarget(750)).toBe(8); expect(OF.spendTarget(30)).toBe(1); expect(OF.spendTarget(0)).toBe(0);
  });
});

describe('#231 зарцуулалт унших, харах', () => {
  it('анх 30 хоног, дараа нь 3 хоног; унтарсан кампанит, төсөв, нийт/бараа/account', async () => {
    expect((await M.syncMetaAds({ force: true })).ok).toBe(true);
    expect(ranges).toEqual([{ since: addDays(today, -29), until: today }]);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.url.includes(TOKEN))).toBe(true);
    const rows = await db.metaSpendDay.findMany({ orderBy: [{ campaignId: 'asc' }, { day: 'asc' }] });
    expect(rows.map((r) => [r.campaignId, r.day.toISOString().slice(0, 10), r.spendCents, r.budgetCents])).toEqual([
      ['c1', y, 753, null], ['c1', today, 210, 500], ['c2', y, 1200, null], ['c2', today, 0, 1000],
      ['c8', y, 400, null], ['c9', addDays(today, -20), 300, null], ['c9', y, 100, null],
    ]);
    // Унтарсан кампанит: идэвхгүй, бараа танигдсан; бүүстэд тоологдохгүй
    expect(await db.metaAdCampaign.findUnique({ where: { id: 'c9' } })).toMatchObject({ active: false, status: 'OFF', productId: pid.GSHOPY0260 });
    expect((await db.productMarketing.findUnique({ where: { productId: pid.GSHOPY0260! } }))?.zones).toBe(1);
    expect((await M.metaCampaigns(mk, { tab: 'unknown' })).rows.map((r) => r.id)).toEqual([]); // c8 идэвхгүй — танигдаагүйд тоологдохгүй

    // Дараагийн уншилт — сүүлийн 3 өдөр; Meta өчигдрийн дүнг зассан
    insights[0]!.spend = '7.90';
    await M.syncMetaAds({ force: true });
    expect(ranges[1]).toEqual({ since: addDays(today, -2), until: today });
    expect((await db.metaSpendDay.findUnique({ where: { campaignId_day: { campaignId: 'c1', day: new Date(`${y}T00:00:00Z`) } } }))?.spendCents).toBe(790);
    // Төсөв өдрийн дотор өсвөл хамгийн их нь
    campaigns[0]!.daily_budget = '1500';
    await M.syncMetaAds({ force: true });
    campaigns[0]!.daily_budget = '500';
    await M.syncMetaAds({ force: true });
    expect((await db.metaSpendDay.findUnique({ where: { campaignId_day: { campaignId: 'c1', day: new Date(`${today}T00:00:00Z`) } } }))?.budgetCents).toBe(1500);

    // Өчигдөр — удирдлага: нийт, account, бараа (зорилт = зарцуулсан $)
    const s = await M.metaSpend(lead, { day: y });
    expect(s.totals).toMatchObject({ spend: 24.9, budget: null, unknownSpend: 4, accounts: [{ ad: 1, name: 'Zagalmai 1', spend: 24.9 }] });
    expect(s.rows.map((r) => [r.code, r.spend, r.target, r.campaigns, r.orders])).toEqual([['GSHOPY0204', 12, 12, 1, 0], ['GSHOPY0260', 8.9, 9, 2, 0]]);
    expect(s.isToday).toBe(false);
    const t = await M.metaSpend(sa, { day: today });
    expect(t).toMatchObject({ isToday: true, totals: { spend: 2.1, budget: 25 } });
    expect((await M.metaSpend(sa, { day: y, q: '0204' })).rows.map((r) => r.code)).toEqual(['GSHOPY0204']);
    // Энгийн маркетинг — зөвхөн өөрийн бараа, нийт алга
    const m = await M.metaSpend(mk, { day: y });
    expect(m.totals).toBeNull();
    expect(m.rows.map((r) => r.code)).toEqual(['GSHOPY0260']);
    await err(M.metaSpend(op, {}), 403);
    // 30 хоногоос гадуурх өдөр → өчигдөр
    expect((await M.metaSpend(sa, { day: addDays(today, -45) })).day).toBe(y);

    // Дээд мөр
    expect((await M.metaBanner(sa) as { spend: unknown }).spend).toEqual([{ day: today, today: true, spend: 2.1, budget: 25, chats: 0, per5: 0 }, { day: y, today: false, spend: 24.9, budget: null, chats: 0, per5: 0 }]);
    expect((await M.metaBanner(mk) as { spend: unknown }).spend).toEqual([{ day: today, today: true, spend: 2.1, budget: 15, chats: 0, per5: 0 }, { day: y, today: false, spend: 8.9, budget: null, chats: 0, per5: 0 }]);

    // Нэг барааны 14 хоног — хариуцагч харна, бусдынхыг үгүй
    const ps = await M.productSpend(mk, pid.GSHOPY0260);
    expect(ps.allowed).toBe(true);
    expect(ps.days.map((d) => [d.day, d.spend, d.target])).toEqual([[today, 2.1, 2], [y, 8.9, 9]]);
    expect(await M.productSpend(mk, pid.GSHOPY0204)).toEqual({ allowed: false, days: [] });
    expect((await M.productSpend(lead, pid.GSHOPY0204)).days.map((d) => d.spend)).toEqual([0, 12]);

    // Ашиг (СА): зардал = зарцуулсан $ × ханш, зорилт = зарцуулсан $
    const pd = await OF.profitDetail(sa, pid.GSHOPY0260);
    const cfg = await OF.getConfig();
    expect(pd.days[1]).toMatchObject({ day: y, spent: 8.9, target: 9, boost: Math.round(890 * cfg.rate / 100), orders: 0, status: 'LOSS' });
    expect(pd.days[0]).toMatchObject({ spent: 2.1, target: 2 });
    // Мэдээгүй өдөр — хуучин дүрэм (spent null)
    expect(pd.days[3]!.spent).toBeNull();
  });

  it('зарцуулалт уншиж чадаагүй ч бүүст шинэчлэгдэнэ; 15 минут тутам; цагийн бүс', async () => {
    insightsDown = true;
    const r = await M.syncMetaAds({ force: true });
    expect(r.ok).toBe(true);
    expect((await db.productMarketing.findUnique({ where: { productId: pid.GSHOPY0204! } }))?.zones).toBe(1);
    const st = (await db.appSetting.findUnique({ where: { key: 'metaAds.status' } }))!.value as { spendError: string; spendFull: string[] };
    expect(st.spendError).toContain('AD1');
    expect(st.spendFull).toEqual([]);
    expect(await db.metaSpendDay.count({ where: { spendCents: { gt: 0 } } })).toBe(0);
    expect((await M.metaBanner(sa) as { spendError: string }).spendError).toContain('хязгаар');
    expect((await M.metaBanner(mk) as { spendError: unknown }).spendError).toBeNull();
    // Сэргэхэд дахин 30 хоногоор
    insightsDown = false;
    await M.syncMetaAds({ force: true });
    expect(ranges).toEqual([{ since: addDays(today, -29), until: today }]);
    // 5 минутын уншилт: 15 минут болоогүй бол insights дуудахгүй
    const key = 'metaAds.status';
    const cur = (await db.appSetting.findUniqueOrThrow({ where: { key } })).value as Record<string, unknown>;
    await db.appSetting.update({ where: { key }, data: { value: { ...cur, lastRunAt: new Date(Date.now() - 6 * 60_000).toISOString(), spendAt: new Date(Date.now() - 6 * 60_000).toISOString() } } });
    calls = [];
    expect((await M.syncMetaAds()).ran).toBe(true);
    expect(calls.some((c) => c.url.includes('/insights'))).toBe(false);
    await db.appSetting.update({ where: { key }, data: { value: { ...cur, lastRunAt: new Date(Date.now() - 16 * 60_000).toISOString(), spendAt: new Date(Date.now() - 16 * 60_000).toISOString() } } });
    expect((await M.syncMetaAds()).ran).toBe(true);
    expect(calls.some((c) => c.url.includes('/insights'))).toBe(true);
    // Улаанбаатар биш цагийн бүс — анхааруулга
    tz = 'America/Los_Angeles';
    await M.syncMetaAds({ force: true });
    expect((await M.metaSpend(sa, {})).tzWarn).toEqual([{ ad: 1, timezone: 'America/Los_Angeles' }]);
    expect((await M.metaSpend(mk, {})).tzWarn).toEqual([]);
    expect((await M.testMetaAds(sa)).accounts[0]).toMatchObject({ timezone: 'America/Los_Angeles' });
  });
});
