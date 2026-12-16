'use client';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { CardFace } from './BoardClient';
import { CardDialog } from './CardDialog';
import { isHttp, type CardSummary } from './types';

const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');

/** #229: «🌐 Бүх бараа» — маркетинг: бүх самбарын (компани + нийлүүлэгчид) картууд нэг дор, шинэ нь эхэнд. Үнэ харагдахгүй */
export function AllCards() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [d, setD] = useState<{ total: number; pageSize: number; items: CardSummary[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const load = useCallback(async () => {
    try { setD(await api(`/api/board/all?${new URLSearchParams({ page: String(page), ...(q.trim() ? { q: q.trim() } : {}) })}`)); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [page, q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 300 : 0); return () => clearTimeout(t); }, [load, q]);
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;
  return (
    <div className="flex flex-col gap-3" data-board-all>
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Барааны нэр, линкээр хайх…" aria-label="Хайх" data-board-all-search
          className="h-10 min-w-[180px] flex-1 rounded-[10px] border border-line bg-surface px-3 text-[13.5px]" />
        <span className="text-[13px] text-muted">{d ? `${d.total} бараа` : ''}</span>
      </div>
      {err ? <Notice>{err}</Notice> : null}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {d?.items.map((k) => (
          <div key={k.id} className="flex min-w-0 flex-col gap-1.5" data-board-all-card={k.id}>
            <button type="button" className="text-left" onClick={() => setOpen(k.id)}><CardFace card={k} price={false} /></button>
            {k.link ? (
              <div className="flex gap-1.5">
                {isHttp(k.link) ? <a href={k.link} target="_blank" rel="noopener noreferrer" className="grid h-8 flex-1 place-items-center rounded-lg border border-line text-[12.5px] font-bold hover:bg-surface2">🔗 Линк нээх</a> : null}
                <button type="button" className="h-8 flex-1 rounded-lg border border-line text-[12.5px] font-bold hover:bg-surface2" onClick={() => { void navigator.clipboard?.writeText(k.link); setCopied(k.id); }}>{copied === k.id ? '✓ Хууллаа' : '📋 Линк хуулах'}</button>
              </div>
            ) : null}
          </div>
        ))}
      </div>
      {d && !d.items.length ? <p className="py-10 text-center text-muted">Бараа олдсонгүй.</p> : null}
      {pages > 1 ? (
        <div className="flex items-center justify-center gap-2">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Өмнөх</Button>
          <span className="text-[13px] text-muted">{page} / {pages}</span>
          <Button size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Дараах ›</Button>
        </div>
      ) : null}
      {open !== null ? <CardDialog cardId={open} onClose={() => setOpen(null)} onChanged={() => void load()} /> : null}
    </div>
  );
}
