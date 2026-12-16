import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #232 — маркетингийн ажилтан тус бүрийн үнэлгээ (кампанит-ын нэрний эхний үг), давхар AD. Хуурамч fetch — сүлжээгүй. */
let db: typeof import('@/lib/db').db;
let M: typeof import('@/lib/services/meta-ads');
let P: typeof import('@/lib/services/products');
let W: typeof import('@/lib/services/stock/warehouses');
let D: typeof import('@/lib/services/stock/docs');
let O: typeof import('@/lib/services/orders/orders');
let A: typeof import('@/lib/services/orders/admin');
let U: typeof import('@/lib/ubdate');
let addDays: typeof import('@/lib/services/delivery/core').addDays;

beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  M = await import('@/lib/services/meta-ads');
  P = await import('@/lib/services/products'); W = await import('@/lib/services/stock/warehouses'); D = await import('@/lib/services/stock/docs');
  O = await import('@/lib/services/orders/orders'); A = await import('@/lib/services/orders/admin'); U = await import('@/lib/ubdate');
  addDays = (await import('@/lib/services/delivery/core')).addDays;
});
let seq = 0;
async function actor(roles: Role[], name?: string): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(79000000 + seq), name: name ?? `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
async function err(p: Promise<unknown>, status: number) {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(AppError); expect((e as AppError).status).toBe(status); return; }
  throw new Error(`Алдаа гарах ёстой байсан (${status})`);
}

const TOKEN = 'EAAtest' + 'z'.repeat(40);
let today = ''; let d1 = ''; let d2 = '';
const ct = (day: string) => `${day}T10:00:00+0800`;
type C = { id: string; name: string; created: string };
let camps: Record<string, C[]> = {};
let insights: Record<string, { campaign_id: string; campaign_name: string; spend: string; date_start: string }[]> = {};
let created: Record<string, string> = {};
function fakeMeta() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length === 1 && u.searchParams.get('ids')) {
      const ids = u.searchParams.get('ids')!.split(',');
      if (ids.some((i) => !created[i])) return new Response(JSON.stringify({ error: { message: 'x', code: 100 } }), { status: 400 });
      return new Response(JSON.stringify(Object.fromEntries(ids.map((i) => [i, { id: i, created_time: created[i] }]))));
    }
    const acc = parts[1]!;
    if (!camps[acc]) {
      if (created[acc]) return new Response(JSON.stringify({ id: acc, created_time: created[acc] }));
      return new Response(JSON.stringify({ error: { message: 'x', code: 100 } }), { status: 400 });
    }
    if (parts[2] === 'campaigns') return new Response(JSON.stringify({ data: camps[acc]!.map((c) => ({ id: c.id, name: c.name, created_time: c.created, effective_status: 'ACTIVE', daily_budget: '500', adsets: { data: [{ effective_status: 'ACTIVE' }] } })), paging: {} }));
    if (parts[2] === 'insights') {
      const r = JSON.parse(u.searchParams.get('time_range')!) as { since: string; until: string };
      return new Response(JSON.stringify({ data: (insights[acc] ?? []).filter((x) => x.date_start >= r.since && x.date_start <= r.until) }));
    }
    return new Response(JSON.stringify({ id: acc, name: acc === 'act_111111' ? 'Zagalmai 1' : 'Zagalmai 2', currency: 'USD', timezone_name: 'Asia/Ulaanbaatar' }));
  }));
}
afterEach(() => { vi.unstubAllGlobals(); });

let sa: UserActor; let lead: UserActor; let dav: UserActor; let mega: UserActor; let op: UserActor;
const pid: Record<string, number> = {};
let ph = 0;

beforeEach(async () => {
  await resetDb(db as never);
  sa = await actor(['SUPER_ADMIN']); lead = await actor(['MARKETING_LEAD']); op = await actor(['OPERATOR']);
  dav = await actor(['MARKETING'], 'Даваа'); mega = await actor(['MARKETING'], 'Мийгаа');
  today = U.ubDay(); d1 = addDays(today, -1); d2 = addDays(today, -2);
  const p1 = await P.createProduct(sa, { code: 'GSHOPY0124', name: 'Гутлын үдээс', price: 20000 });
  pid.GSHOPY0124 = p1.id;
  pid.GSHOPY0204 = (await P.createProduct(sa, { code: 'GSHOPY0204', name: 'Бордоо', price: 20000 })).id;
  // Өчигдөр гутлын үдээс 15 захиалга (зарцуулалтын харьцаагаар хуваагдана)
  const page = (await A.savePage(sa, { name: 'greenshopy' })).id;
  const wh = (await W.createWarehouse(sa, { name: 'Төв' })).id;
  const v = p1.variants[0]!.id;
  await D.createReceipt(sa, { warehouseId: wh, lines: [{ variantId: v, qty: 100 }], idemKey: randomUUID() });
  const at = new Date(U.ubDayStart(d1).getTime() + 3 * 3_600_000);
  for (let i = 0; i < 15; i++) {
    const { order: o } = await O.createOrder(op, { phone: String(99600000 + ++ph), province: 'Улаанбаатар', district: 'Баянзүрх', khoroo: 1, addressDetail: 'Тест', pageId: page, lines: [{ variantId: v, qty: 1 }], idemKey: randomUUID(), deliveryDate: U.ubDay(new Date(), 1) });
    await db.order.update({ where: { id: o.id }, data: { confirmedAt: at, createdAt: at, status: 'DELIVERED' } });
  }
  camps = {
    act_111111: [
      { id: 'a1', name: 'DAV - гутлын үдээс 0124', created: ct(d2) },
      { id: 'a2', name: 'dav - бордоо 0204', created: ct(d1) },
      { id: 'a3', name: 'dAV-шинэ бордоо 0204', created: ct(today).replace('10:00', '00:30') },
      { id: 'x1', name: 'xyz - нэргүй 0204', created: ct(d1) },
    ],
    // Гутлын үдээс AD2 дээр ч (давхар AD)
    act_222222: [{ id: 'b1', name: 'MEGA - гутлын үдээс 0124', created: ct(d1) }],
  };
  insights = {
    act_111111: [
      { campaign_id: 'a1', campaign_name: 'DAV - гутлын үдээс 0124', spend: '5.00', date_start: d2 },
      { campaign_id: 'a1', campaign_name: 'DAV - гутлын үдээс 0124', spend: '9.00', date_start: d1 },
      { campaign_id: 'a2', campaign_name: 'dav - бордоо 0204', spend: '3.00', date_start: d1 },
      // Унтарсан (Active жагсаалтад байхгүй) — үүссэн цагийг ?ids=-ээр уншина
      { campaign_id: 'z1', campaign_name: 'Dav - хуучин 0124', spend: '1.00', date_start: d2 },
    ],
    act_222222: [
      { campaign_id: 'b1', campaign_name: 'MEGA - гутлын үдээс 0124', spend: '6.00', date_start: d1 },
      { campaign_id: 'b1', campaign_name: 'MEGA - гутлын үдээс 0124', spend: '2.00', date_start: today },
    ],
  };
  created = { z1: ct(d2) };
  fakeMeta();
  await M.setMetaAdsSettings(sa, { token: TOKEN, accounts: [{ id: 'act_111111', ad: 1 }, { id: 'act_222222', ad: 2 }], enabled: true });
});

describe('#232 товчлол (цэвэр функц)', () => {
  it('эхний үг, том/жижиг үсэг ялгахгүй', () => {
    for (const n of ['DAV - гутлын үдээс 0124', 'dav - x', 'Dav x', 'dAV-x 0124', 'daV_x', 'DaV | x']) expect(M.campaignTag(n)).toBe('dav');
    expect(M.campaignTag('mega yellow - бордоо 0204')).toBe('mega');
    expect(M.campaignTag('0124 бараа')).toBeNull();
    expect(M.campaignTag('GSHOPY0124 бараа')).toBeNull();
    expect(M.campaignTag('   ')).toBeNull();
  });
});

describe('#232 ажилтны үнэлгээ, давхар AD', () => {
  it('товчлол тохируулах — эрх, шалгалт, түүх', async () => {
    await err(M.setTags(dav, { tags: [] }), 403);
    await err(M.setTags(lead, { tags: [{ tag: 'dav', userId: op.id }] }), 400); // маркетинг биш
    await err(M.setTags(lead, { tags: [{ tag: 'da v', userId: dav.id }] }), 400);
    await err(M.setTags(lead, { tags: [{ tag: 'DAV', userId: dav.id }, { tag: 'dav', userId: mega.id }] }), 400); // давхардсан
    const r = await M.setTags(lead, { tags: [{ tag: 'DAV', userId: dav.id }, { tag: 'black', userId: dav.id }, { tag: 'Mega', userId: mega.id }, { tag: '', userId: '' }] });
    expect(r.tags).toEqual([{ tag: 'dav', userId: dav.id }, { tag: 'black', userId: dav.id }, { tag: 'mega', userId: mega.id }]);
    expect(r.canEdit).toBe(true);
    expect((await M.getTags(dav)).canEdit).toBe(false);
    await err(M.getTags(op), 403);
    expect(await db.auditLog.count({ where: { action: 'meta_ads.tags' } })).toBe(1);
  });

  it('хийсэн, маргааш нь тогтсон, Active, зарцуулсан, захиалга (харьцаагаар), зорилт; давхар AD', async () => {
    await M.setTags(sa, { tags: [{ tag: 'dav', userId: dav.id }, { tag: 'mega', userId: mega.id }] });
    expect((await M.syncMetaAds({ force: true })).ok).toBe(true);
    // Унтарсан кампанит-ын үүссэн цаг
    expect((await db.metaAdCampaign.findUniqueOrThrow({ where: { id: 'z1' } })).createdTime?.toISOString()).toBe(new Date(ct(d2).replace('+0800', '+08:00')).toISOString());
    expect((await db.metaAdCampaign.findUniqueOrThrow({ where: { id: 'a1' } })).createdTime).not.toBeNull();

    const e = await M.marketerEval(lead, { from: d2, to: today });
    const by = Object.fromEntries(e.rows.map((r) => [r.key, r]));
    expect(by[dav.id]).toMatchObject({ name: 'Даваа', created: 4, pending: 1, survived: 1, survivedPct: 33, active: 3, off: 1, dup: 1, spend: 18, orders: 9, perOrder: 2, boosts: 3, goalMet: 0 });
    expect(by[mega.id]).toMatchObject({ name: 'Мийгаа', created: 1, survived: 1, survivedPct: 100, active: 1, dup: 1, spend: 8, orders: 6, goalMet: 0 }); // 6 захиалга < $8
    expect(by['tag:xyz']).toMatchObject({ unmapped: true, created: 1, survived: 0, pending: 0 });
    expect(e.rows[e.rows.length - 1]!.unmapped).toBe(true);
    // Өдрөөр
    expect(by[dav.id]!.daily.find((x) => x.day === d1)).toMatchObject({ created: 1, survived: 0, spend: 12, orders: 9 });
    expect(by[dav.id]!.daily.find((x) => x.day === d2)).toMatchObject({ created: 2, survived: 1, spend: 6 });
    // Өчигдөр л: бүх өдрийн зарцуулалт хугацаагаар
    const y = await M.marketerEval(lead, { from: d1, to: d1 });
    expect(y.rows.find((r) => r.key === dav.id)).toMatchObject({ created: 1, spend: 12, orders: 9 });
    expect(y.rows.find((r) => r.key === mega.id)).toMatchObject({ spend: 6, orders: 6, goalMet: 1, boosts: 1 }); // 6 захиалга ≥ $6

    // Энгийн маркетинг — зөвхөн өөрийгөө
    const own = await M.marketerEval(dav, { from: d2, to: today });
    expect(own.rows.map((r) => r.key)).toEqual([dav.id]);
    await err(M.marketerEval(op, {}), 403);
    await err(M.marketerCampaigns(dav, { key: mega.id, from: d2, to: today }), 403);
    const cs = await M.marketerCampaigns(dav, { key: dav.id, from: d2, to: today });
    expect(cs.rows.map((c) => c.id).sort()).toEqual(['a1', 'a2', 'a3', 'z1']);
    expect(cs.rows.find((c) => c.id === 'a1')).toMatchObject({ alsoIn: [2], survived: true, spend: 14, orders: 9, product: { code: 'GSHOPY0124' } });
    expect(cs.rows.find((c) => c.id === 'a3')).toMatchObject({ survived: null, isNew: true });
    expect(cs.rows.find((c) => c.id === 'a2')).toMatchObject({ survived: false, alsoIn: [] });

    // Давхар AD — Барааны гарцын тэмдэг ба кампанит бүр дээр
    const bn = await M.metaBanner(dav) as { dup: Record<string, number[]> };
    expect(bn.dup).toEqual({ [String(pid.GSHOPY0124)]: [1, 2] });
    const pc = await M.metaCampaigns(dav, { tab: 'product', productId: pid.GSHOPY0124 });
    expect(Object.fromEntries(pc.rows.map((r) => [r.id, r.alsoIn]))).toEqual({ a1: [2], b1: [1], z1: [] });
    // AD2-ийнхийг унтраахад давхар арилна
    camps.act_222222 = [];
    await M.syncMetaAds({ force: true });
    expect((await M.metaBanner(dav) as { dup: unknown }).dup).toEqual({});

    // 62 хоногоос урт хугацаа таслагдана
    expect((await M.marketerEval(lead, { from: '2020-01-01', to: today })).from).toBe(addDays(today, -61));
  });

  it('оноогоогүй товчлолын жагсаалт', async () => {
    await M.setTags(sa, { tags: [{ tag: 'dav', userId: dav.id }] });
    await M.syncMetaAds({ force: true });
    const t = await M.getTags(lead);
    expect(t.unmapped.map((u) => u.tag).sort()).toEqual(['mega', 'xyz']);
    expect(t.users.map((u) => u.name)).toEqual(expect.arrayContaining(['Даваа', 'Мийгаа']));
  });
});
