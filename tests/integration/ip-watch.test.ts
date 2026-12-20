import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '@prisma/client';
import { AppError } from '@/lib/errors';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

let db: typeof import('@/lib/db').db;
let IW: typeof import('@/lib/services/ip-watch');
let OFF: typeof import('@/lib/services/office');
let U: typeof import('@/lib/ubdate');
beforeAll(async () => {
  process.env.DISABLE_JOBS = '1';
  db = (await import('@/lib/db')).db;
  IW = await import('@/lib/services/ip-watch');
  OFF = await import('@/lib/services/office');
  U = await import('@/lib/ubdate');
});
let seq = 0;
async function actor(roles: Role[]): Promise<UserActor> {
  seq++;
  const u = await db.user.create({ data: { phone: String(77100000 + seq), name: `${roles.join('+')} ${seq}`, roles, passwordHash: 'x' } });
  return { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
}
async function err(p: Promise<unknown>, status: number) {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(AppError); expect((e as AppError).status).toBe(status); return; }
  throw new Error(`Алдаа гарах ёстой байсан (${status})`);
}
/** daysAgo өдөр тэр IP-аас ажилласан мөр (өнөөдөр бол trackIp-ээр) */
async function seen(u: UserActor, ip: string, daysAgo = 0) {
  if (daysAgo === 0) { await IW.trackIp(u, ip, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1'); return; }
  await db.userIpDay.create({ data: { userId: u.id, ip, day: U.dateOnly(U.ubDay(new Date(), -daysAgo)) } });
}
const names = async (sa: UserActor) => (await IW.ipWatchView(sa)).rows.map((r) => `${r.name}@${r.ip}`).sort();

let sa: UserActor; let op1: UserActor; let op2: UserActor; let mk: UserActor; let drv: UserActor;
beforeEach(async () => {
  await resetDb(db as never);
  IW.resetIpSeen();
  sa = await actor(['SUPER_ADMIN']); op1 = await actor(['OPERATOR']); op2 = await actor(['OPERATOR']); mk = await actor(['MARKETING']); drv = await actor(['DRIVER']);
});

describe('#248 «🌐 Өөр газраас нэвтэрсэн»', () => {
  it('3+ хүн ордог IP (ажлын) танил; өөр IP → мэдэгдэл; нэг хүн / IP / өдөрт 1; жолооч, СА-г мэдэгдэхгүй', async () => {
    for (const u of [op1, op2, mk]) await seen(u, '10.0.0.1');
    await seen(op1, '5.5.5.5'); await seen(op1, '5.5.5.5'); // давхар — 1 мөр
    await seen(drv, '9.9.9.9'); await seen(sa, '8.8.8.8');
    expect(await names(sa)).toEqual([`${op1.name}@5.5.5.5`]);
    expect(await db.userIpDay.count({ where: { userId: op1.id, ip: '5.5.5.5' } })).toBe(1);
    expect(await db.userIpDay.count({ where: { userId: drv.id } })).toBe(0); // жолоочийг бүртгэхгүй
    const row = (await IW.ipWatchView(sa)).rows[0]!;
    expect(row.device).toMatch(/Утас/);
    expect(await IW.ipAlertBanner(sa.roles)).toEqual({ count: 1 });
    expect(await IW.ipAlertBanner(op1.roles)).toBeNull();
    await err(IW.ipWatchView(op1), 403);
  });

  it('ажлын IP солигдсон өглөө: 3 дахь хүн ормогц өмнөх 2-ын мэдэгдэл алга', async () => {
    await seen(op1, '20.0.0.1'); await seen(op2, '20.0.0.1');
    expect((await names(sa)).length).toBe(2);
    IW.resetIpSeen();
    await seen(mk, '20.0.0.1');
    expect(await names(sa)).toEqual([]);
  });

  it('тэр хүн өмнө 3+ өдөр орсон IP танил; Тохиргооны ажлын IP танил; «Мэдлээ»-гээр арилна', async () => {
    for (const d of [5, 3, 1]) await seen(op1, '30.0.0.1', d);
    await seen(op1, '30.0.0.1');
    await seen(op2, '40.0.0.7');
    await seen(mk, '50.0.0.1');
    // өмнөх өдрүүдийнх (анх 3 өдөр хүрээгүй үеийнх) харагдана, өнөөдрийнх — танил тул үгүй
    const today = U.ubDay();
    expect((await IW.ipWatchView(sa)).rows.filter((r) => r.day === today).map((r) => `${r.name}@${r.ip}`).sort()).toEqual([`${mk.name}@50.0.0.1`, `${op2.name}@40.0.0.7`].sort());
    expect((await IW.ipWatchView(sa)).rows.filter((r) => r.ip === '30.0.0.1').length).toBe(3);
    await OFF.setOffice(sa, { enabled: false, roles: [], ips: [{ ip: '40.0.0.0/24', label: 'Оффис' }] }, null);
    // office кэш 15 сек — шууд уншина
    await new Promise((r) => setTimeout(r, 10));
    const rows = (await IW.ipWatchView(sa)).rows;
    const target = rows.find((r) => r.ip === '50.0.0.1')!;
    await IW.ackIp(sa, { id: target.id });
    expect((await IW.ipWatchView(sa)).rows.map((r) => r.ip)).not.toContain('50.0.0.1');
    expect(await db.auditLog.count({ where: { action: 'security.ip_ack' } })).toBe(1);
    await err(IW.ackIp(op1, { all: true }), 403);
  });

  it('унтраавал мэдэгдэхгүй, бүртгэхгүй; шалгахгүй ролийг тохируулна', async () => {
    await IW.setIpWatch(sa, { enabled: false });
    IW.resetIpSeen();
    await seen(op1, '60.0.0.1');
    expect(await db.userIpDay.count()).toBe(0);
    await IW.setIpWatch(sa, { enabled: true, skipRoles: ['MARKETING'] });
    await seen(mk, '61.0.0.1'); await seen(drv, '62.0.0.1');
    expect(await names(sa)).toEqual([`${drv.name}@62.0.0.1`]);
    await err(IW.setIpWatch(op1, { enabled: false }), 403);
  });

  it('deviceOf: утас / компьютер', () => {
    expect(IW.deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36')).toBe('💻 Компьютер — Windows · Chrome');
    expect(IW.deviceOf('Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36')).toBe('📱 Утас — Android · Chrome');
    expect(IW.deviceOf(null)).toBe('—');
  });
});
