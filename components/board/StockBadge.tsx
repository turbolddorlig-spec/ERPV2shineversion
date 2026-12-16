'use client';
import clsx from 'clsx';
import { LEVEL, md, type StockBrief } from './types';

/** #229d: ERP барааны нөөц — «📦 40ш · 3 хоног · 🔴 Яаралтай», захиалсан бол «🚚 300ш · 12/20» (СА, бараа захиалгад) */
export function StockBadge({ s, big }: { s: StockBrief; big?: boolean }) {
  const lv = LEVEL[s.level];
  return (
    <span data-card-stock={s.level} className={clsx('inline-flex max-w-full flex-wrap items-center gap-x-1.5 rounded-md px-1.5 py-0.5 font-bold leading-tight [overflow-wrap:anywhere]', lv.cls, big ? 'text-[13px]' : 'text-[11px]')}>
      <span className="tabular-nums">📦 {s.available}ш{s.days !== null ? ` · ${s.days} хоног` : ''}</span>
      {s.order ? <span>🚚 {s.order.qty}ш · {md(s.order.expectedDay)}</span> : <span>{lv.l}</span>}
    </span>
  );
}
