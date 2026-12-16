import type { NextRequest } from 'next/server';
import { errorResponse, json, requireApiUser } from '@/lib/http';
import * as S from '@/lib/services/meta-ads';
import { notFound } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/** #230 Meta Ads (зөвхөн уншина). ?view = banner | campaigns | settings | spend | productSpend */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'goods-outflow' });
    const sp = req.nextUrl.searchParams;
    const g = (k: string) => sp.get(k) ?? undefined;
    switch (g('view') ?? 'banner') {
      case 'banner': return json(await S.metaBanner(ctx.actor));
      case 'campaigns': return json(await S.metaCampaigns(ctx.actor, { tab: g('tab'), q: g('q'), page: Number(g('page') ?? 1), productId: g('productId'), account: g('account') }));
      case 'settings': return json(await S.getMetaAdsSettings(ctx.actor));
      // #231: өдрийн бодит зарцуулалт
      case 'spend': return json(await S.metaSpend(ctx.actor, { day: g('day'), page: Number(g('page') ?? 1), q: g('q') }));
      case 'productSpend': return json(await S.productSpend(ctx.actor, g('productId')));
      default: throw notFound();
    }
  } catch (e) { return errorResponse(e); }
}

/** { action: link | settings | test | sync } — settings/test/sync зөвхөн Супер админ (service шалгана) */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApiUser(req, { page: 'goods-outflow', need: 'edit' });
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case 'link': return json(await S.linkCampaign(ctx.actor, b));
      case 'settings': return json(await S.setMetaAdsSettings(ctx.actor, b));
      case 'test': return json(await S.testMetaAds(ctx.actor));
      case 'sync': return json(await S.syncNow(ctx.actor));
      default: throw notFound();
    }
  } catch (e) { return errorResponse(e); }
}
