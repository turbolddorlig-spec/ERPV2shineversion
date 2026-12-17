import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { Role } from '@prisma/client';
import type { UserActor } from '@/lib/services/users';
import { resetDb } from '../helpers/reset';

/** #233 Утсанд суулгадаг апп — дүрс (Тохиргооны лого эсвэл үндсэн), manifest */
let db: typeof import('@/lib/db').db;
let B: typeof import('@/lib/services/brand');
let MF: typeof import('@/app/manifest.webmanifest/route');
beforeAll(async () => {
  process.env.UPLOAD_DIR = await mkdtemp(path.join(tmpdir(), 'pwa-'));
  db = (await import('@/lib/db')).db;
  B = await import('@/lib/services/brand');
  MF = await import('@/app/manifest.webmanifest/route');
});
let sa: UserActor;
beforeEach(async () => {
  await resetDb(db as never);
  const u = await db.user.create({ data: { phone: '76100001', name: 'SA', roles: ['SUPER_ADMIN'] as Role[], passwordHash: 'x' } });
  sa = { id: u.id, name: u.name, roles: u.roles, ip: '127.0.0.1' };
});

describe('#233 апп-ын дүрс, manifest', () => {
  it('үндсэн дүрс → Тохиргооны лого; хэмжээ; тунгалаггүй; буруу нэр null', async () => {
    for (const [f, px] of Object.entries(B.APP_ICONS)) {
      const m = await sharp((await B.appIcon(f))!).metadata();
      expect([m.width, m.height, m.format]).toEqual([px, px, 'png']);
    }
    expect(await B.appIcon('../../etc/passwd')).toBeNull();
    expect(await B.appIcon('logo-512.png')).toBeNull();
    let j = await (await MF.GET()).json();
    expect(j).toMatchObject({ name: 'zahialga•', display: 'standalone', start_url: '/', scope: '/' });
    expect(j.icons.map((i: { src: string }) => i.src)).toEqual(['/app-icon/icon-192.png?v=0', '/app-icon/icon-512.png?v=0', '/app-icon/maskable-512.png?v=0']);
    // Тохиргооны лого (цэнхэр) ба нэр → апп-ын нэр, дүрс солигдоно
    const logo = await sharp({ create: { width: 600, height: 400, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } }).png().toBuffer();
    await B.setBrandLogo(sa, logo);
    await B.setBrandName(sa, { name: 'Shine', dot: false });
    j = await (await MF.GET()).json();
    const v = (await B.getBrand()).logoVersion;
    expect(j.name).toBe('Shine');
    expect(j.icons[0].src).toBe(`/app-icon/icon-192.png?v=${v}`);
    const icon = await sharp((await B.appIcon('apple-180.png'))!).raw().toBuffer({ resolveWithObject: true });
    expect(icon.info.channels === 3 || icon.data[3] === 255).toBe(true); // тунгалаггүй
    const mask = await sharp((await B.appIcon('maskable-512.png'))!).raw().toBuffer({ resolveWithObject: true });
    expect([mask.data[0], mask.data[1], mask.data[2]]).toEqual([255, 255, 255]); // зах цагаан (лого тасрахгүй)
  });
});
