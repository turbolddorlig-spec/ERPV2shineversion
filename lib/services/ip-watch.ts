import type { Prisma, Role } from '@prisma/client';
import { db } from '../db';
import { badRequest, forbidden } from '../errors';
import { writeAudit } from '../audit';
import { ALL_ROLES, ROLE_LABEL } from '../roles';
import { dateOnly, ubDay, ymdOf } from '../ubdate';
import { ipMatches, normIp, readOffice } from './office';
import type { UserActor } from './users';

/**
 * #248 (эзэн): «🌐 Өөр газраас нэвтэрсэн» — ажилтан байнга ордог газраасаа өөр IP-аас ажилласан бол Супер админд мэдэгдэнэ.
 * IP бүртгэх шаардлагагүй — систем өөрөө таньна. IP «танил» гэж үзэх нь:
 *  - сүүлийн 30 хоногт (тэр өдрийг оруулаад) 3+ өөр ажилтан орсон IP (ажлын интернэт);
 *  - тэр хүн өмнөх 30 хоногт 3+ өөр өдөр орсон IP (өөрийн байнгын);
 *  - Тохиргооны «Зөвхөн ажлын байрнаас» жагсаалтын IP.
 * Хүн / IP / УБ өдөрт нэг мөр (нэвтэрсэн ч, өмнөх сессээрээ ажилласан ч). Жолооч, нийлүүлэгчийг бүртгэхгүй;
 * Супер админыг бүртгэнэ (ажлын IP тоолоход) — гэхдээ мэдэгдэхгүй.
 */
const KEY = 'security.ipWatch';
export interface IpWatchSettings { enabled: boolean; skipRoles: Role[] }
const DEFAULTS: IpWatchSettings = { enabled: true, skipRoles: ['DRIVER', 'DRIVER_LEAD', 'SUPPLIER'] };
const NEVER_ALERT: Role[] = ['SUPER_ADMIN'];
export const OFFICE_MIN_USERS = 3;
export const OWN_MIN_DAYS = 3;
const WINDOW_DAYS = 30;
const SHOW_DAYS = 7;

let cfgCache: { at: number; v: IpWatchSettings } | null = null;
export async function readIpWatch(): Promise<IpWatchSettings> {
  if (cfgCache && Date.now() - cfgCache.at < 15_000) return cfgCache.v;
  const s = await db.appSetting.findUnique({ where: { key: KEY } });
  const v = { ...DEFAULTS, ...((s?.value as object | null) ?? {}) } as IpWatchSettings;
  cfgCache = { at: Date.now(), v };
  return v;
}

// Нэг процесст хүн / IP / өдөрт нэг л удаа database-д бичнэ
const seen = new Set<string>();
let seenDay = '';
/** Хүсэлт бүрт (requireUser / requireApiUser) — алдаа гарсан ч хүсэлтийг саатуулахгүй */
export async function trackIp(user: { id: string; roles: Role[] }, ipIn: string | null | undefined, userAgent?: string | null): Promise<void> {
  const ip = normIp(ipIn);
  if (!ip) return;
  const day = ubDay();
  if (day !== seenDay) { seen.clear(); seenDay = day; }
  const k = `${user.id}|${ip}`;
  if (seen.has(k)) return;
  try {
    const cfg = await readIpWatch();
    if (!cfg.enabled || user.roles.some((r) => cfg.skipRoles.includes(r))) { seen.add(k); return; }
    seen.add(k);
    await db.$executeRaw`INSERT INTO "UserIpDay" ("userId", ip, day, "userAgent") VALUES (${user.id}::uuid, ${ip}, ${dateOnly(day)}, ${userAgent?.slice(0, 300) ?? null})
      ON CONFLICT ("userId", ip, day) DO NOTHING`;
    alertCache = null;
  } catch { seen.delete(k); }
}
/** Тест: процессын санах ойг цэвэрлэнэ */
export function resetIpSeen() { seen.clear(); seenDay = ''; alertCache = null; cfgCache = null; }

export interface IpAlertRow { id: number; userId: string; name: string; roles: string; ip: string; day: string; at: Date; device: string }

/** Хэрэглэгчийн төхөөрөмж — товч (утас / компьютер, хөтөч) */
export function deviceOf(ua: string | null | undefined): string {
  const s = ua ?? '';
  if (!s) return '—';
  const kind = /iPhone|Android.*Mobile|Mobile/i.test(s) ? '📱 Утас' : /iPad|Tablet|Android/i.test(s) ? '📱 Таблет' : '💻 Компьютер';
  const os = /iPhone|iPad|iOS/i.test(s) ? 'iOS' : /Android/i.test(s) ? 'Android' : /Windows/i.test(s) ? 'Windows' : /Mac OS/i.test(s) ? 'Mac' : /Linux/i.test(s) ? 'Linux' : '';
  const br = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return [kind, [os, br].filter(Boolean).join(' · ')].filter(Boolean).join(' — ');
}

let alertCache: { at: number; rows: IpAlertRow[] } | null = null;
/** Сүүлийн 7 хоногийн «✓ Мэдлээ» дараагүй, танил бус IP-аас ажилласан мөрүүд (шинэ нь дээр) */
async function computeAlerts(): Promise<IpAlertRow[]> {
  if (alertCache && Date.now() - alertCache.at < 60_000) return alertCache.rows;
  const cfg = await readIpWatch();
  if (!cfg.enabled) { alertCache = { at: Date.now(), rows: [] }; return []; }
  const from = dateOnly(ubDay(new Date(), -(SHOW_DAYS - 1)));
  const raw = await db.$queryRaw<{ id: number; userId: string; ip: string; day: Date; firstAt: Date; userAgent: string | null }[]>`
    SELECT r.id, r."userId", r.ip, r.day, r."firstAt", r."userAgent" FROM "UserIpDay" r
    WHERE r.day >= ${from} AND r."ackAt" IS NULL
      AND (SELECT count(DISTINCT o."userId") FROM "UserIpDay" o WHERE o.ip = r.ip AND o.day > r.day - ${WINDOW_DAYS}::int AND o.day <= r.day) < ${OFFICE_MIN_USERS}
      AND (SELECT count(DISTINCT s.day) FROM "UserIpDay" s WHERE s."userId" = r."userId" AND s.ip = r.ip AND s.day >= r.day - ${WINDOW_DAYS}::int AND s.day < r.day) < ${OWN_MIN_DAYS}
    ORDER BY r."firstAt" DESC LIMIT 500`;
  const office = await readOffice();
  const users = raw.length ? await db.user.findMany({ where: { id: { in: [...new Set(raw.map((r) => r.userId))] } }, select: { id: true, name: true, roles: true } }) : [];
  const um = new Map(users.map((u) => [u.id, u]));
  const rows: IpAlertRow[] = [];
  for (const r of raw) {
    const u = um.get(r.userId);
    if (!u || u.roles.some((x) => NEVER_ALERT.includes(x) || cfg.skipRoles.includes(x))) continue;
    if (office.ips.some((x) => ipMatches(x.ip, r.ip))) continue;
    rows.push({ id: r.id, userId: r.userId, name: u.name, roles: u.roles.map((x) => ROLE_LABEL[x]).join(', '), ip: r.ip, day: ymdOf(r.day), at: r.firstAt, device: deviceOf(r.userAgent) });
  }
  alertCache = { at: Date.now(), rows };
  return rows;
}

const assertSA = (actor: UserActor) => { if (!actor.roles.includes('SUPER_ADMIN')) throw forbidden('Зөвхөн Супер админ'); };

/** Хонх: Супер админд тоо */
export async function ipAlertBanner(roles: Role[]): Promise<{ count: number } | null> {
  if (!roles.includes('SUPER_ADMIN')) return null;
  const n = (await computeAlerts()).length;
  return n ? { count: n } : null;
}

export async function ipWatchView(actor: UserActor) {
  assertSA(actor);
  const cfg = await readIpWatch();
  return {
    enabled: cfg.enabled, skipRoles: cfg.skipRoles,
    roleOptions: ALL_ROLES.filter((r) => !NEVER_ALERT.includes(r)).map((r) => ({ role: r, label: ROLE_LABEL[r] })),
    rows: (await computeAlerts()).map((r) => ({ ...r, at: r.at.toISOString() })),
    rules: { officeMinUsers: OFFICE_MIN_USERS, ownMinDays: OWN_MIN_DAYS, windowDays: WINDOW_DAYS, showDays: SHOW_DAYS },
  };
}

/** «✓ Мэдлээ» — нэг мөр эсвэл бүгд */
export async function ackIp(actor: UserActor, input: { id?: unknown; all?: unknown }) {
  assertSA(actor);
  const ids = input.all === true ? (await computeAlerts()).map((r) => r.id) : [Number(input.id)].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw badRequest('Мөр сонгоогүй байна');
  const list = await db.userIpDay.findMany({ where: { id: { in: ids }, ackAt: null }, select: { id: true, userId: true, ip: true, day: true } });
  await db.$transaction(async (tx) => {
    await tx.userIpDay.updateMany({ where: { id: { in: list.map((x) => x.id) }, ackAt: null }, data: { ackAt: new Date(), ackById: actor.id } });
    await writeAudit(actor, 'security.ip_ack', 'UserIpDay', list.length === 1 ? String(list[0]!.id) : 'bulk', { count: list.length, items: list.slice(0, 50).map((x) => ({ userId: x.userId, ip: x.ip, day: ymdOf(x.day) })) } as Prisma.InputJsonValue, tx);
  });
  alertCache = null;
  return { acked: list.length };
}

export async function setIpWatch(actor: UserActor, input: { enabled?: unknown; skipRoles?: unknown }) {
  assertSA(actor);
  const before = await readIpWatch();
  const next: IpWatchSettings = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : before.enabled,
    skipRoles: Array.isArray(input.skipRoles) ? input.skipRoles.map(String).filter((r): r is Role => (ALL_ROLES as string[]).includes(r) && !NEVER_ALERT.includes(r as Role)) : before.skipRoles,
  };
  await db.$transaction(async (tx) => {
    await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id }, update: { value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id } });
    await writeAudit(actor, 'settings.ip_watch', 'AppSetting', KEY, { before, after: next } as unknown as Prisma.InputJsonValue, tx);
  });
  cfgCache = null; alertCache = null;
  return ipWatchView(actor);
}
