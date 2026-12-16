'use client';
import { useCallback, useEffect, useState } from 'react';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { CardFace } from './BoardClient';
import { CardDialog } from './CardDialog';
import { isHttp, type AllColumn, type CardSummary } from './types';

const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');

/**
 * #229c (эзэн): «🌐 Бүх бараа» — тэр хүнд сонгогдсон баганууд (компани + нийлүүлэгчид), багана тус бүрээрээ, холилдохгүй.
 * Үнэ харагдахгүй, зөвхөн харна. Линк нээх / хуулах.
 */
export function AllCards() {
  const [q, setQ] = useState('');
  const [d, setD] = useState<AllColumn[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(async () => {
    try { const r = await api<{ columns: AllColumn[] }>(`/api/board/all?${new URLSearchParams(q.trim() ? { q: q.trim() } : {})}`); setD(r.columns); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 300 : 0); return () => clearTimeout(t); }, [load, q]);
  const more = async (c: AllColumn) => {
    try {
      const r = await api<{ cards: CardSummary[] }>(`/api/board/columns/${c.id}?${new URLSearchParams({ offset: String(c.cards.length), ...(q.trim() ? { q: q.trim() } : {}) })}`);
      setD((prev) => prev && prev.map((x) => (x.id === c.id ? { ...x, cards: [...x.cards, ...r.cards.filter((k) => !x.cards.some((y) => y.id === k.id))] } : x)));
    } catch (e) { setErr(msg(e)); }
  };
  return (
    <div className="flex min-w-0 flex-col gap-3" data-board-all>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Барааны нэр, линкээр хайх…" aria-label="Хайх" data-board-all-search
        className="h-10 min-w-0 rounded-[10px] border border-line bg-surface px-3 text-[13.5px]" />
      {err ? <Notice>{err}</Notice> : null}
      {d && !d.length ? <p className="py-10 text-center text-muted">{q ? 'Бараа олдсонгүй.' : 'Танд харагдах багана одоогоор алга — Супер админ сонгож өгнө.'}</p> : null}
      <div className="-mx-[max(16px,env(safe-area-inset-left))] overflow-x-auto scroll-px-[max(16px,env(safe-area-inset-left))] px-[max(16px,env(safe-area-inset-left))] pb-3 max-sm:snap-x max-sm:snap-mandatory lg:-mx-7 lg:px-7">
        <div className="flex items-start gap-2 sm:gap-3">
          {d?.map((c) => (
            <section key={c.id} data-all-column={c.id}
              className="flex max-h-[calc(100dvh-210px)] min-h-[120px] w-[calc((100vw-40px)/2)] max-sm:max-h-[calc(100dvh-175px)] shrink-0 snap-start flex-col rounded-[14px] border border-line bg-surface2 sm:w-[272px]">
              <header className="px-2 pb-1 pt-2 sm:px-3 sm:pt-2.5">
                <p className="text-[11px] font-semibold text-muted [overflow-wrap:anywhere]">{c.company ? '🏢' : '🏪'} {c.boardName}</p>
                <div className="flex items-start gap-1">
                  <h3 className="min-w-0 flex-1 whitespace-pre-wrap text-[12.5px] font-bold [overflow-wrap:anywhere] sm:text-[13.5px]">{c.name}</h3>
                  <span className="shrink-0 text-[12px] font-semibold text-muted tabular-nums">{c.total}</span>
                </div>
              </header>
              <div className="flex min-h-[8px] flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-2 sm:gap-2 sm:px-2"
                onScroll={(e) => { const el = e.currentTarget; if (c.cards.length < c.total && el.scrollTop + el.clientHeight > el.scrollHeight - 300) void more(c); }}>
                {c.cards.map((k) => (
                  <div key={k.id} className="flex min-w-0 flex-col gap-1" data-board-all-card={k.id}>
                    <button type="button" className="text-left" onClick={() => setOpen(k.id)}><CardFace card={k} price={false} /></button>
                    {(k.links?.length ? k.links : k.link ? [k.link] : []).map((l, i, all) => <LinkButtons key={i} link={l} n={all.length > 1 ? i + 1 : null} />)}
                  </div>
                ))}
                {c.cards.length < c.total ? <button type="button" onClick={() => void more(c)} className="py-2 text-[12.5px] font-semibold text-muted">… дахиад {c.total - c.cards.length}</button> : null}
                {!c.total ? <p className="py-3 text-center text-[12px] text-muted">Хоосон</p> : null}
              </div>
            </section>
          ))}
        </div>
      </div>
      {open !== null ? <CardDialog cardId={open} onClose={() => setOpen(null)} onChanged={() => void load()} /> : null}
    </div>
  );
}

function LinkButtons({ link, n }: { link: string; n: number | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex gap-1">
      {isHttp(link) ? <a href={link} target="_blank" rel="noopener noreferrer" className="grid h-7 min-w-0 flex-1 place-items-center rounded-lg border border-line bg-surface text-[11.5px] font-bold hover:bg-surface2">🔗{n ? ` ${n}` : ''} Нээх</a> : null}
      <button type="button" className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface text-[11.5px] font-bold hover:bg-surface2" onClick={() => { void navigator.clipboard?.writeText(link); setCopied(true); }}>{copied ? '✓ Хууллаа' : `📋 Линк${n ? ` ${n}` : ''}`}</button>
    </div>
  );
}
