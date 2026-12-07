'use client';
import clsx from 'clsx';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { ubDateTime } from '@/lib/format';

/** #227 (эзэн): «50-аас доош» — агуулахын хүн бодит тоотой тулгана; Супер админ дахиж зарахгүй барааг нууна */
interface Item { variantId: number; code: string; name: string; label: string; productId: number | null; shelfCode: string | null; thumb: string | null; total: number; since: string | null; hidden: { at: string; by: string } | null }
interface Resp { threshold: number; tab: string; page: number; pages: number; total: number; counts: { open: number; hidden: number }; canHide: boolean; items: Item[] }
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');

export function LowStockClient() {
  const [tab, setTab] = useState<'open' | 'hidden'>('open');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [d, setD] = useState<Resp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [th, setTh] = useState('');
  const load = useCallback(async () => {
    try { const r = await api<Resp>(`/api/stock/low?${new URLSearchParams({ tab, page: String(page), ...(q.trim() ? { q: q.trim() } : {}) })}`); setD(r); setTh(String(r.threshold)); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [tab, page, q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);
  const act = async (json: Record<string, unknown>, id: number) => {
    setBusy(id); setErr(null);
    try { await api('/api/stock/low', { method: 'POST', json }); await load(); } catch (e) { setErr(msg(e)); } finally { setBusy(null); }
  };
  return (
    <div className="flex flex-col gap-3" data-low-stock>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-[12px] bg-surface2 p-1">
          <button type="button" onClick={() => { setTab('open'); setPage(1); }} className={clsx('h-9 rounded-[10px] px-3 text-[13px] font-bold', tab === 'open' ? 'bg-surface text-ink shadow-card' : 'text-muted')}>📉 {d?.threshold ?? 50}-аас доош ({d?.counts.open ?? '…'})</button>
          {d?.canHide ? <button type="button" data-low-hidden-tab onClick={() => { setTab('hidden'); setPage(1); }} className={clsx('h-9 rounded-[10px] px-3 text-[13px] font-bold', tab === 'hidden' ? 'bg-surface text-ink shadow-card' : 'text-muted')}>🙈 Нуусан ({d.counts.hidden})</button> : null}
        </div>
        <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Код, нэр…" aria-label="Хайх" className="h-9 min-w-[160px] flex-1 rounded-[10px] border border-line bg-surface px-3 text-[13.5px]" />
        {d?.canHide ? (
          <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-muted">Босго
            <input value={th} onChange={(e) => setTh(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" aria-label="Босго" className="h-9 w-16 rounded-lg border border-line bg-surface text-center text-[13.5px] text-ink" />
            <Button size="sm" disabled={!th || Number(th) === d.threshold} loading={busy === -1} onClick={() => void act({ action: 'threshold', value: Number(th) }, -1)}>Хадгалах</Button>
          </span>
        ) : null}
      </div>
      {err ? <Notice>{err}</Notice> : null}
      <div className="overflow-hidden rounded-[16px] border border-line bg-surface shadow-card">
        <div className="overflow-x-auto"><table className="w-full min-w-[640px] text-[13.5px]">
          <thead className="bg-surface2 text-[12px] text-muted"><tr><th className="px-3 py-2 text-left">Бараа</th><th className="px-2 py-2 text-left">Тавиур</th><th className="px-2 py-2 text-right">Үлдэгдэл</th><th className="px-3 py-2 text-left">{tab === 'hidden' ? 'Нуусан' : 'Доош орсон'}</th>{d?.canHide ? <th className="px-3 py-2" /> : null}</tr></thead>
          <tbody className="divide-y divide-line">
            {d?.items.map((r) => (
              <tr key={r.variantId} data-low-row className="align-middle">
                <td className="max-w-[360px] px-3 py-2"><div className="flex items-center gap-2">
                  {r.thumb ? <img src={r.thumb} alt="" className="h-9 w-9 shrink-0 rounded-lg object-cover" /> : <span className="h-9 w-9 shrink-0 rounded-lg bg-surface2" />}
                  <span className="min-w-0 [overflow-wrap:anywhere]">{r.productId ? <Link href={`/products/${r.productId}`} className="font-semibold hover:underline">{r.name}</Link> : <b>{r.name}</b>}{r.label ? ` · ${r.label}` : ''}<span className="block text-[12px] text-subtle">{r.code}</span></span>
                </div></td>
                <td className="px-2 py-2 font-semibold">{r.shelfCode ?? '—'}</td>
                <td className={clsx('px-2 py-2 text-right text-[15px] font-extrabold', r.total <= 0 ? 'text-bad-ink' : r.total < 10 ? 'text-warn' : 'text-ink')}>{r.total}</td>
                <td className="px-3 py-2 text-[12.5px] text-muted">{tab === 'hidden' ? (r.hidden ? `${ubDateTime(r.hidden.at)} · ${r.hidden.by}` : '—') : r.since ? ubDateTime(r.since) : '—'}</td>
                {d.canHide ? <td className="px-3 py-2 text-right">{tab === 'hidden'
                  ? <Button size="sm" loading={busy === r.variantId} onClick={() => void act({ action: 'unhide', variantId: r.variantId }, r.variantId)}>Буцааж гаргах</Button>
                  : <Button size="sm" variant="ghost" data-low-hide loading={busy === r.variantId} onClick={() => { if (confirm(`«${r.name}${r.label ? ` · ${r.label}` : ''}» — дахиж зарахгүй бол нуух уу? Агуулахын хүнд харагдахгүй болно.`)) void act({ action: 'hide', variantId: r.variantId }, r.variantId); }}>🙈 Нуух</Button>}</td> : null}
              </tr>
            ))}
          </tbody>
        </table></div>
        {d && !d.items.length ? <p className="px-4 py-10 text-center text-muted">{tab === 'hidden' ? 'Нуусан бараа алга' : `${d.threshold}-аас доош орсон бараа алга ✓`}</p> : null}
        {d && d.pages > 1 ? <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-[13px]"><span className="text-muted">{d.total} мөр · {d.page}/{d.pages}</span><span className="flex gap-1.5"><Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button><Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button></span></div> : null}
      </div>
    </div>
  );
}
