import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #230 — Meta Ads-аас бүүст автоматаар (зөвхөн уншина). Meta-г хуурамч fetch-ээр орлуулна — жинхэнэ түлхүүр, сүлжээ ашиглахгүй. */
let db: typeof import('@/lib/db').db;
let M: typeof import('@/lib/services/meta-ads');
let OF: typeof import('@/lib/services/outflow');
let P: typeof import('@/lib/services/products');

beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  M = await import('@/lib/services/meta-ads');
  OF = await import('@/lib/services/outflow');
  P = await import('@/lib/services/products');
});
let seq = 0;
async function actor(roles: Role[]): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(76000000 + seq), name: `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
async function err(p: Promise<unknown>, status: number) {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(AppError); expect((e as AppError).status).toBe(status); return (e as AppError).message; }
  throw new Error(`Алдаа гарах ёстой байсан (${status})`);
}

const TOKEN = 'EAAtest' + 'x'.repeat(40);
type Camp = { id: string; name: string; effective_status?: string; daily_budget?: string; adsets?: { effective_status: string; daily_budget?: string; start_time?: string; end_time?: string; ads?: { data: { effective_status: string }[] } }[] };
let accounts: Record<string, { currency: string; campaigns: Camp[] }> = {};
let calls: { url: string; auth: string | null }[] = [];
let down = false;
function fakeMeta() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (down) throw new TypeError('fetch failed');
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean); // [v19.0, act_x, campaigns?]
    const acc = accounts[parts[1]!];
    if (!acc) return new Response(JSON.stringify({ error: { message: 'Unsupported get request', code: 100 } }), { status: 400 });
    if (parts[2] !== 'campaigns') return new Response(JSON.stringify({ id: parts[1], name: `Account ${parts[1]}`, currency: acc.currency, account_status: 1 }));
    const data = acc.campaigns.map((c) => ({ id: c.id, name: c.name, effective_status: c.effective_status ?? 'ACTIVE', ...(c.daily_budget ? { daily_budget: c.daily_budget } : {}),
      adsets: { data: c.adsets ?? [{ effective_status: 'ACTIVE' }] } }));
    // Хуудаслалт: эхний хуудсанд 2, дараагийнх нь paging.next-ээр
    const after = Number(u.searchParams.get('after') ?? 0);
    const page = data.slice(after, after + 2);
    const next = after + 2 < data.length ? (() => { const n = new URL(url); n.searchParams.set('after', String(after + 2)); return n.toString(); })() : undefined;
    return new Response(JSON.stringify({ data: page, paging: next ? { next } : {} }));
  }));
}
afterEach(() => { vi.unstubAllGlobals(); });

let sa: UserActor; let mk: UserActor; let op: UserActor;
const pid: Record<string, number> = {};
const pm = (code: string) => db.productMarketing.findUnique({ where: { productId: pid[code]! } });

beforeEach(async () => {
  await resetDb(db as never);
  sa = await actor(['SUPER_ADMIN']); mk = await actor(['MARKETING']); op = await actor(['OPERATOR']);
  for (const code of ['GSHOPY0260', 'GSHOPY0204', 'GSHOPY0259', 'TUS0259', 'GSHOPY0211A', '0183', 'GSHOPY7005']) {
    pid[code] = (await P.createProduct(sa, { code, name: `Бараа ${code}`, price: 20000 })).id;
  }
  accounts = {
    act_111111: { currency: 'USD', campaigns: [
      { id: 'c1', name: 'one - sushi maker 0260', daily_budget: '500' },
      { id: 'c2', name: 'tus - sushi maker 0260', adsets: [{ effective_status: 'ACTIVE', daily_budget: '1000' }, { effective_status: 'ACTIVE', daily_budget: '500' }, { effective_status: 'PAUSED', daily_budget: '9900' }] },
      { id: 'c3', name: 'red - sushi maker 0260', daily_budget: '1900' },
      { id: 'c4', name: 'mega yellow - шингэн бордоо 0204 15$', daily_budget: '1500' },
      { id: 'c5', name: 'green - 0259', daily_budget: '500' },
      { id: 'c6', name: 'white - нүүрний тос TUS0259', daily_budget: '700' },
      { id: 'c7', name: 'black - нэргүй кампанит', daily_budget: '500' },
      { id: 'c8', name: 'ad set бүгд зогссон 0183', daily_budget: '500', adsets: [{ effective_status: 'PAUSED' }] },
      // #230c: Ads Manager-ийн «Active» биш — тоологдохгүй
      { id: 'c9', name: 'хугацаа дууссан 0204', daily_budget: '500', adsets: [{ effective_status: 'ACTIVE', end_time: '2020-01-01T00:00:00+0800' }] },
      { id: 'c10', name: 'зар бүгд зогссон 0204', daily_budget: '500', adsets: [{ effective_status: 'ACTIVE', ads: { data: [{ effective_status: 'PAUSED' }, { effective_status: 'DISAPPROVED' }] } }] },
      { id: 'c11', name: 'ирээдүйд эхлэх 0204', daily_budget: '500', adsets: [{ effective_status: 'ACTIVE', start_time: '2099-01-01T00:00:00+0800' }] },
    ] },
  };
  calls = []; down = false;
  fakeMeta();
});

describe('#230 нэрээс код таних (цэвэр функц)', () => {
  it('codeToken, matchCode, campaignState', () => {
    expect(M.codeToken('one - 3н төрлийн нудний тень 0320 15$')).toBe('0320');
    expect(M.codeToken('mega yellow - шингэн бордоо 0204')).toBe('0204');
    expect(M.codeToken('разетка 0211a')).toBe('0211A');
    expect(M.codeToken('крем TUS0259')).toBe('TUS0259');
    expect(M.codeToken('x 0260 $19')).toBe('0260');
    expect(M.codeToken('нэргүй кампанит')).toBeNull();
    expect(M.codeToken('2026 оны шинэ бараа')).toBeNull();
    const idx = M.buildIndex([{ id: 1, code: 'GSHOPY0260' }, { id: 2, code: 'GSHOPY0259' }, { id: 3, code: 'TUS0259' }, { id: 4, code: 'GSHOPY0211A' }, { id: 5, code: 'GSHOPY0250C' }, { id: 6, code: 'GSHOPY0250D' }, { id: 7, code: '0183' }, { id: 8, code: 'GSHOPY0300' }, { id: 9, code: 'GSHOPY0300A' }]);
    expect(M.matchCode('sushi 0260', idx)).toEqual({ productId: 1, note: null });
    expect(M.matchCode('x 0259', idx)).toEqual({ productId: null, note: 'ambiguous:0259:2' });
    expect(M.matchCode('x TUS0259', idx)).toEqual({ productId: 3, note: null });
    expect(M.matchCode('x 0211', idx)).toEqual({ productId: 4, note: null });
    expect(M.matchCode('x 0250', idx)).toEqual({ productId: null, note: 'ambiguous:0250:2' });
    expect(M.matchCode('x 0250c', idx)).toEqual({ productId: 5, note: null });
    expect(M.matchCode('x 0183', idx)).toEqual({ productId: 7, note: null });
    expect(M.matchCode('x 0300', idx)).toEqual({ productId: 8, note: null });
    expect(M.matchCode('x 9999', idx)).toEqual({ productId: null, note: 'notfound:9999' });
    expect(M.matchCode('x бараа', idx)).toEqual({ productId: null, note: 'nocode' });
    expect(M.campaignState({ id: 'a', effective_status: 'ACTIVE', daily_budget: '1500', adsets: { data: [{ effective_status: 'ACTIVE' }] } })).toEqual({ active: true, cents: 1500, reason: null });
    expect(M.campaignState({ id: 'a', effective_status: 'ACTIVE', adsets: { data: [{ effective_status: 'ACTIVE', daily_budget: '500' }, { effective_status: 'ACTIVE', daily_budget: '700' }] } })).toEqual({ active: true, cents: 1200, reason: null });
    expect(M.campaignState({ id: 'a', effective_status: 'ACTIVE', daily_budget: '500', adsets: { data: [{ effective_status: 'PAUSED' }] } }).active).toBe(false);
    expect(M.campaignState({ id: 'a', effective_status: 'PAUSED', daily_budget: '500', adsets: { data: [{ effective_status: 'ACTIVE' }] } }).active).toBe(false);
    // #230c: Ads Manager-ийн «Active»-тай адил — хугацаа, зар
    const now = Date.parse('2026-12-17T12:00:00+0800');
    const st = (adsets: object[]) => M.campaignState({ id: 'a', effective_status: 'ACTIVE', adsets: { data: adsets } } as never, now);
    expect(st([{ effective_status: 'ACTIVE', daily_budget: '500', end_time: '2026-12-10T00:00:00+0800' }])).toMatchObject({ active: false, reason: 'ENDED' });
    expect(st([{ effective_status: 'ACTIVE', daily_budget: '500', start_time: '2026-12-20T00:00:00+0800' }])).toMatchObject({ active: false, reason: 'SCHEDULED' });
    expect(st([{ effective_status: 'ACTIVE', daily_budget: '500', ads: { data: [{ effective_status: 'PAUSED' }] } }])).toMatchObject({ active: false, reason: 'NO_ADS' });
    expect(st([{ effective_status: 'PAUSED', daily_budget: '500' }])).toMatchObject({ active: false, reason: 'NO_ADSET' });
    expect(M.campaignState({ id: 'a', effective_status: 'PAUSED' }, now)).toMatchObject({ active: false, reason: 'PAUSED' });
    // Дууссан / зар унтарсан ad set-ийн төсөв нийлбэрт орохгүй
    expect(st([
      { effective_status: 'ACTIVE', daily_budget: '500', start_time: '2026-12-01T00:00:00+0800', end_time: '2026-12-31T00:00:00+0800', ads: { data: [{ effective_status: 'ACTIVE' }] } },
      { effective_status: 'ACTIVE', daily_budget: '900', end_time: '2026-12-10T00:00:00+0800' },
      { effective_status: 'ACTIVE', daily_budget: '700', ads: { data: [{ effective_status: 'PAUSED' }] } },
    ])).toEqual({ active: true, cents: 500, reason: null });
    // Нийт төсөв (10 хоног × $10)
    expect(M.campaignState({ id: 'a', effective_status: 'ACTIVE', lifetime_budget: '10000', start_time: '2026-12-01T00:00:00+0800', stop_time: '2026-12-11T00:00:00+0800', adsets: { data: [{ effective_status: 'ACTIVE' }] } })).toEqual({ active: true, cents: 1000, reason: null });
  });
});

describe('#230 Meta Ads тохиргоо, унших, бүүст', () => {
  it('тохиргоо зөвхөн СА; түлхүүр шифрлэгдэж, хэзээ ч гарахгүй', async () => {
    await err(M.getMetaAdsSettings(mk), 403);
    await err(M.setMetaAdsSettings(mk, { token: TOKEN }), 403);
    await err(M.setMetaAdsSettings(sa, { enabled: true }), 400); // account алга
    await err(M.setMetaAdsSettings(sa, { accounts: [{ id: 'abc', ad: 1 }] }), 400);
    await err(M.setMetaAdsSettings(sa, { accounts: [{ id: 'act_111111', ad: 1 }, { id: '222222', ad: 1 }] }), 400); // AD давхардсан
    await err(M.setMetaAdsSettings(sa, { accounts: [{ id: 'act_111111', ad: 1 }], enabled: true }), 400); // түлхүүр алга
    const r = await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: '111111', ad: 1 }] });
    expect(r).toMatchObject({ enabled: false, tokenSet: true, tokenHint: `…${TOKEN.slice(-4)}`, accounts: [{ id: 'act_111111', ad: 1 }] });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const raw = await db.appSetting.findUniqueOrThrow({ where: { key: 'metaAds.token' } });
    expect(String(raw.value)).toMatch(/^v1:/);
    expect(String(raw.value)).not.toContain(TOKEN);
    const audits = await db.auditLog.findMany({ where: { action: 'settings.meta_ads' } });
    expect(audits.length).toBe(1);
    expect(JSON.stringify(audits.map((a) => a.details))).not.toContain(TOKEN);
    // Унтраастай үед юу ч уншихгүй
    expect(await M.syncMetaAds({ force: true })).toEqual({ ran: false });
    expect(calls.length).toBe(0);
    // «Шалгах» — юуг ч хадгалахгүй
    const t = await M.testMetaAds(sa);
    expect(t.accounts[0]).toMatchObject({ ok: true, currency: 'USD', active: 7, matched: 5, unknown: 2 });
    expect(await db.metaAdCampaign.count()).toBe(0);
    expect(await db.productMarketing.count()).toBe(0);
    // Түлхүүр URL-д биш, header-т
    expect(calls.every((c) => !c.url.includes(TOKEN) && c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('уншаад бүүст бөглөнө; унтраах, доллар солих, гараар засах хориг; хязгаар', async () => {
    await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }], enabled: true });
    const r = await M.syncMetaAds({ force: true });
    expect(r).toMatchObject({ ran: true, ok: true });
    // 0260: $5 + $15 (2 ad set) + $19 = $39, 3 бүүст, $ = 13
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 3, dollarTotal: 39, dollar: 13, adNumber: 1 });
    expect((await pm('GSHOPY0260'))!.boostOnAt).not.toBeNull();
    expect(await pm('GSHOPY0204')).toMatchObject({ zones: 1, dollarTotal: 15, dollar: 15 });
    expect(await pm('TUS0259')).toMatchObject({ zones: 1, dollarTotal: 7 });
    expect(await pm('GSHOPY0259')).toBeNull(); // давхардсан тоо — гараар
    expect(await pm('0183')).toBeNull(); // ad set бүгд зогссон
    const ev = await db.boostEvent.findFirstOrThrow({ where: { productId: pid.GSHOPY0260 } });
    expect(ev).toMatchObject({ byName: 'Meta (автомат)', byId: null, zones: 3, dollarTotal: 39 });
    expect(await db.auditLog.count({ where: { action: 'outflow.boost_on', actorName: 'Meta (автомат)' } })).toBe(3);
    // Танигдаагүй: c5 (0259 давхардсан), c7 (кодгүй)
    const unk = await M.metaCampaigns(mk, { tab: 'unknown' });
    expect(unk.rows.map((x) => x.id).sort()).toEqual(['c5', 'c7']);
    expect(unk.rows.find((x) => x.id === 'c5')!.note).toBe('ambiguous:0259:2');
    const one = await M.metaCampaigns(mk, { tab: 'product', productId: pid.GSHOPY0260 });
    expect(one.rows.map((x) => x.dollar).sort((a, b) => a! - b!)).toEqual([5, 15, 19]);
    // #230c: нийт ба account тус бүрээр
    const bn = await M.metaBanner(mk);
    // #231: энгийн маркетинг нийт долларыг харахгүй, Супер админ харна
    expect(bn).toMatchObject({ enabled: true, managed: true, unknown: 2, totals: { active: 7, products: 3, boosts: 5, dollars: null } });
    expect(await M.metaBanner(sa)).toMatchObject({ totals: { dollars: 61 } });
    expect((bn as { accounts: unknown[] }).accounts).toEqual([{ id: 'act_111111', ad: 1, name: 'Account act_111111', active: 7, unknown: 2, ok: true }]);
    // Тоологдоогүй (Meta-д асаалттай ч Ads Manager-ийн Active биш) — шалтгаантай
    const sk = await M.metaCampaigns(mk, { tab: 'skipped' });
    expect(Object.fromEntries(sk.rows.map((x) => [x.id, x.reason]))).toEqual({ c8: 'Ad set бүгд унтарсан', c9: 'Ad set-ийн хугацаа дууссан', c10: 'Зар бүгд унтарсан / зөвшөөрөгдөөгүй', c11: 'Ad set хараахан эхлээгүй' });
    expect(sk.skipped).toBe(4);
    expect((await M.metaCampaigns(mk, { tab: 'active', account: 'act_111111' })).total).toBe(7);
    expect((await M.metaCampaigns(mk, { tab: 'active', account: 'act_999' })).total).toBe(7); // танихгүй account — шүүхгүй
    expect((await M.metaCampaigns(mk, { tab: 'active' })).rows[0]!.account).toBe('Account act_111111');
    // Зорилт = нийт өдрийн доллар
    expect((await OF.profitDetail(sa, pid.GSHOPY0260)).boost).toMatchObject({ zones: 3, dollarTotal: 39, target: 39 });
    expect(OF.boostTarget({ zones: 3, dollar: 13, dollarTotal: 39 })).toBe(39);
    expect(OF.boostTarget({ zones: 3, dollar: 13, dollarTotal: null })).toBe(39);
    expect(OF.boostTarget({ zones: 0, dollar: 13, dollarTotal: 39 })).toBe(0);
    // Гараар засахгүй
    await err(OF.saveBoost(mk, { productId: pid.GSHOPY0260, zones: 5 }), 403);
    await err(OF.saveBoost(mk, { productId: pid['0183'], zones: 1 }), 403);
    // 5 минутаас өмнө дахин уншихгүй
    const n = calls.length;
    expect(await M.syncMetaAds()).toEqual({ ran: false });
    expect(calls.length).toBe(n);
    // Ads Manager дээр: c3 унтраасан, c1 $5 → $7, 0204-ийг бүгд унтраасан
    accounts.act_111111!.campaigns = accounts.act_111111!.campaigns.filter((c) => c.id !== 'c3' && c.id !== 'c4');
    accounts.act_111111!.campaigns[0]!.daily_budget = '700';
    const r2 = await M.syncMetaAds({ force: true });
    expect(r2).toMatchObject({ ok: true, changed: 2 });
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 2, dollarTotal: 22, dollar: 11 });
    expect(await pm('GSHOPY0204')).toMatchObject({ zones: 0, dollarTotal: null, boostOnAt: null });
    expect(await db.auditLog.count({ where: { action: 'outflow.boost_off', actorName: 'Meta (автомат)' } })).toBe(1);
    expect((await db.metaAdCampaign.findUniqueOrThrow({ where: { id: 'c3' } })).active).toBe(false);
    // Өөрчлөлтгүй бол юу ч бичихгүй
    const evN = await db.boostEvent.count();
    expect(await M.syncMetaAds({ force: true })).toMatchObject({ ok: true, changed: 0 });
    expect(await db.boostEvent.count()).toBe(evN);
  });

  it('гараар холбох / салгах (маркетинг), оператор хориотой', async () => {
    await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }], enabled: true });
    await M.syncMetaAds({ force: true });
    await err(M.linkCampaign(op, { campaignId: 'c5', productId: pid.GSHOPY0259 }), 403);
    await err(M.metaCampaigns(op, { tab: 'unknown' }), 403);
    await err(M.linkCampaign(mk, { campaignId: 'nope', productId: pid.GSHOPY0259 }), 404);
    await M.linkCampaign(mk, { campaignId: 'c5', productId: pid.GSHOPY0259 });
    expect(await pm('GSHOPY0259')).toMatchObject({ zones: 1, dollarTotal: 5 });
    expect((await M.metaBanner(mk)).unknown).toBe(1);
    // Дахин уншихад гараар холбосон хэвээр
    await M.syncMetaAds({ force: true });
    expect(await pm('GSHOPY0259')).toMatchObject({ zones: 1 });
    // Танигдсан кампанит-ыг өөр бараа руу шилжүүлэх (c1: 0260 → 0183)
    await M.linkCampaign(mk, { campaignId: 'c1', productId: pid['0183'] });
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 2, dollarTotal: 34 });
    expect(await pm('0183')).toMatchObject({ zones: 1, dollarTotal: 5 });
    // Салгах → нэрээр танихад буцна
    await M.linkCampaign(mk, { campaignId: 'c1', productId: null });
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 3 });
    expect(await pm('0183')).toMatchObject({ zones: 0 });
    expect(await db.auditLog.count({ where: { action: 'meta_ads.link' } })).toBe(3);
  });

  it('холболт тасарвал юуг ч өөрчлөхгүй; 20 минутаас хойш гараар засна; USD биш account алгасна', async () => {
    accounts.act_222222 = { currency: 'MNT', campaigns: [{ id: 'm1', name: 'төгрөгийн 0204', daily_budget: '5000000' }] };
    await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }, { id: 'act_222222', ad: 2 }], enabled: true });
    const r = await M.syncMetaAds({ force: true });
    expect(r.ok).toBe(true);
    expect(await pm('GSHOPY0204')).toMatchObject({ zones: 1, dollarTotal: 15, adNumber: 1 }); // MNT account-ынх орохгүй
    const st = (await M.getMetaAdsSettings(sa)).status;
    expect(st.error).toContain('AD2');
    expect(st.accounts?.find((a) => a.ad === 2)).toMatchObject({ ok: false, currency: 'MNT' });
    // Сүлжээ тасарсан → хуучин төлөв хэвээр
    down = true;
    const r2 = await M.syncMetaAds({ force: true });
    expect(r2).toMatchObject({ ran: true, ok: false });
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 3 });
    expect(await M.metaManaged()).toBe(true); // 20 минут болоогүй
    // Түлхүүр хүчингүй
    down = false;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token', code: 190 } }), { status: 400 })));
    const r3 = await M.syncMetaAds({ force: true });
    expect(r3.error).toContain('Түлхүүр');
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 3 });
    // 20 минутаас удаан амжилтгүй → гараар засах нээгдэнэ, banner анхааруулна
    const cur = (await db.appSetting.findUniqueOrThrow({ where: { key: 'metaAds.status' } })).value as Record<string, unknown>;
    await db.appSetting.update({ where: { key: 'metaAds.status' }, data: { value: { ...cur, lastOkAt: new Date(Date.now() - 25 * 60_000).toISOString() } } });
    expect(await M.metaManaged()).toBe(false);
    expect(await M.metaBanner(mk)).toMatchObject({ enabled: true, managed: false });
    await OF.saveBoost(mk, { productId: pid.GSHOPY0260, zones: 4, dollar: 10 });
    expect(await pm('GSHOPY0260')).toMatchObject({ zones: 4, dollar: 10, dollarTotal: null });
    // Автомат унтраавал гараар
    await M.setMetaAdsSettings(sa, { enabled: false });
    expect(await M.metaBanner(mk)).toEqual({ enabled: false });
    await OF.saveBoost(mk, { productId: pid.GSHOPY0204, zones: 0 });
    expect(await pm('GSHOPY0204')).toMatchObject({ zones: 0 });
  });
});
