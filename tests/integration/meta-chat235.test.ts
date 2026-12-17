import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #235 — зараас эхэлсэн чат ($5-д хэдэн чат), барааны цонхонд унтарсан кампанит харагдахгүй. Хуурамч fetch. */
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
let insights: { campaign_id: string; campaign_name: string; spend: string; date_start: string; actions?: { action_type: string; value: string }[] }[] = [];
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
      expect(u.searchParams.get('fields')).toContain('actions');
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
    { campaign_id: 'c1', campaign_name: 'one - sushi maker 0260', spend: '7.53', date_start: y, actions: [{ action_type: 'link_click', value: '50' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '6' }] },
    { campaign_id: 'c1', campaign_name: 'one - sushi maker 0260', spend: '2.10', date_start: today },
    { campaign_id: 'c2', campaign_name: 'mega yellow - бордоо 0204', spend: '12.00', date_start: y, actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '4' }] },
    // Унтарсан (Active жагсаалтад байхгүй) кампанит — нэрээр бараа танина
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '1.00', date_start: y, actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '2' }] },
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '3.00', date_start: addDays(today, -20) },
    // 30 хоногоос хуучин — уншигдахгүй
    { campaign_id: 'c9', campaign_name: 'dav - хуучин 0260', spend: '9.00', date_start: addDays(today, -40) },
    { campaign_id: 'c8', campaign_name: 'нэргүй кампанит', spend: '4.00', date_start: y },
  ];
  insightsDown = false; ranges = []; calls = []; tz = 'Asia/Ulaanbaatar';
  fakeMeta();
  await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }], enabled: true });
});

describe('#235 чат', () => {
  it('chatsOf, per5', () => {
    expect(M.chatsOf({ actions: [{ action_type: 'link_click', value: '9' }, { action_type: M.CHAT_ACTION, value: '7' }] })).toBe(7);
    expect(M.chatsOf({})).toBe(0); expect(M.chatsOf({ actions: [{ action_type: M.CHAT_ACTION, value: 'x' }] })).toBe(0);
    expect(M.per5(8, 10)).toBe(4); expect(M.per5(6, 7.53)).toBe(4); expect(M.per5(3, 0)).toBeNull(); expect(M.per5(0, 5)).toBe(0);
  });

  it('чат хадгалагдана; дээд мөр, өдрийн цонх, 14 хоног, үнэлгээ; хуучин account дахин 30 хоногоор нөхөгдөнө', async () => {
    // #231-ээр (чатгүй) бүрэн уншсан account — #235 гарахад нэг удаа 30 хоногоор дахин
    await db.appSetting.upsert({ where: { key: 'metaAds.status' }, create: { key: 'metaAds.status', value: { spendFull: ['act_111111'], spendAt: new Date(Date.now() - 3600_000).toISOString() } }, update: { value: { spendFull: ['act_111111'], spendAt: new Date(Date.now() - 3600_000).toISOString() } } });
    await M.syncMetaAds({ force: true });
    expect(ranges).toEqual([{ since: addDays(today, -29), until: today }]);
    await M.syncMetaAds({ force: true });
    expect(ranges[1]).toEqual({ since: addDays(today, -2), until: today });
    const rows = await db.metaSpendDay.findMany({ where: { day: new Date(`${y}T00:00:00Z`) }, orderBy: { campaignId: 'asc' } });
    expect(rows.map((r) => [r.campaignId, r.chats])).toEqual([['c1', 6], ['c2', 4], ['c8', 0], ['c9', 2]]);

    const b = await M.metaBanner(sa) as { spend: { chats: number; per5: number | null }[] };
    expect(b.spend[1]).toMatchObject({ chats: 12, per5: 2.4 }); // 12 чат / $24.53
    const bm = await M.metaBanner(mk) as { spend: { chats: number; per5: number | null }[] };
    expect(bm.spend[1]).toMatchObject({ chats: 8, per5: 4.7 }); // өөрийн бараа: 8 чат / $8.53

    const s = await M.metaSpend(lead, { day: y });
    expect(s.totals).toMatchObject({ chats: 12, per5: 2.4, accounts: [{ chats: 12, per5: 2.4 }] });
    expect(s.rows.map((r) => [r.code, r.chats, r.per5, r.conv])).toEqual([['GSHOPY0204', 4, 1.7, 0], ['GSHOPY0260', 8, 4.7, 0]]);

    const ps = await M.productSpend(mk, pid.GSHOPY0260);
    expect(ps.days.map((d) => [d.day, d.chats, d.per5])).toEqual([[today, 0, 0], [y, 8, 4.7]]);

    await M.setTags(sa, { tags: [{ tag: 'one', userId: mk.id }] });
    const ev = await M.marketerEval(lead, { from: y, to: y });
    expect(ev.rows.find((r) => r.userId === mk.id)).toMatchObject({ chats: 6, per5: 4 });
    expect(ev.rows.find((r) => r.name.includes('dav'))).toMatchObject({ chats: 2, per5: 10 });
    const ec = await M.marketerCampaigns(lead, { key: mk.id, from: y, to: y });
    expect(ec.rows.map((r) => [r.id, r.chats, r.per5])).toEqual([['c1', 6, 4]]);
  });

  it('барааны кампанит цонх — зөвхөн Active (унтарсан нь харагдахгүй, зарцуулалт нь тооцоонд)', async () => {
    await M.syncMetaAds({ force: true });
    expect(await db.metaAdCampaign.count({ where: { productId: pid.GSHOPY0260, active: false } })).toBe(1); // c9
    const r = await M.metaCampaigns(sa, { tab: 'product', productId: pid.GSHOPY0260 });
    expect(r.rows.map((x) => [x.id, x.active])).toEqual([['c1', true]]);
    expect((await M.metaSpend(sa, { day: y })).rows.find((x) => x.code === 'GSHOPY0260')).toMatchObject({ spend: 8.53, campaigns: 2 });
  });
});
