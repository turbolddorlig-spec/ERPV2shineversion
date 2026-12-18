'use client';
import clsx from 'clsx';
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '@/components/ui/Notice';
import { Badge } from '@/components/ui/Badge';
import { api, ApiError } from '@/components/ui/api';
import { money, ubDateTime } from '@/lib/format';
import { Thumb } from '@/components/products/ProductsClient';

/**
 * Барааны гарц (Модуль 7г): 7 хоногийн гарц (захиалгын өдрөөр, өдөр дуусахад бэхлэгдэнэ), $/Бүүст/AD, хариуцагч, «Хийсэн ✓»,
 * бүүстийн анхааруулга (🔴 / 🟠 / 👁 / 💎), ажлын цонх, өөрийн ажил, пэйж, статистик, үнэлгээ, ашгийн задаргаа (Супер админ).
 */
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');
const ubToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const digits = (s: string) => s.replace(/\D/g, '').slice(0, 7);
const inputCls = 'h-10 min-w-0 rounded-[10px] border border-line bg-surface px-2.5 text-[13.5px]';
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
/** #230: бүүст Meta-гаас автоматаар (гараар засахгүй) — нүд дарахад тухайн барааны кампанит-ууд */
const MetaCtx = createContext<{ managed: boolean; open: (productId: number, name: string) => void; dup: Record<string, number[]> }>({ managed: false, open: () => undefined, dup: {} });
/** #232 (эзэн): нэг бараа 2+ ad account-д — жижиг тэмдэг (том анхааруулга биш) */
function DupMark({ ads }: { ads?: number[] }) {
  if (!ads || ads.length < 2) return null;
  return <span data-dup-ad className="block text-[10.5px] font-semibold leading-tight text-warn" title={`Энэ бараа ${ads.map((a) => `AD${a}`).join(', ')} дээр зэрэг бүүсттэй`}>давхар AD{ads.join('+')}</span>;
}
interface MetaBanner {
  enabled: boolean; managed?: boolean; lastOkAt?: string | null; error?: string | null; unknown?: number;
  totals?: { active: number; products: number; boosts: number; dollars: number | null };
  accounts?: { id: string; ad: number; name: string; active: number; unknown: number; ok: boolean }[];
  /** #231: өнөөдөр (одоогоор), өчигдрийн төсөв / зарцуулсан — удирдлагад нийт, маркетингт өөрийн барааных */
  spend?: { day: string; today: boolean; spend: number; budget: number | null; chats?: number; per5?: number | null }[]; spendError?: string | null; spendAt?: string | null;
  dup?: Record<string, number[]>;
}
const pill = 'shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-[12.5px] font-bold';
const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 2 })}`);
/** #235: «💬 41 чат · $5-д 2.6» */
const chatTxt = (chats: number, p5: number | null) => (chats > 0 ? `💬 ${chats} чат${p5 !== null ? ` · $5-д ${p5}` : ''}` : '💬 0 чат');
const pct = (spend: number, budget: number | null) => (budget && budget > 0 ? ` (${Math.round((spend / budget) * 100)}%)` : '');
/** Зорилтын төлөв (захиалга ÷ зарцуулсан $) */
const goalOf = (orders: number, target: number): Status | null => (target <= 0 ? null : orders >= 1.5 * target ? 'DIAMOND' : orders >= target ? 'GOOD' : orders >= 0.8 * target ? 'LOW' : 'LOSS');
type MetaInit = { tab: 'unknown' | 'active' | 'skipped'; account?: { id: string; name: string } } | { tab: 'product'; productId: number; name: string };
const dayTotal = (r: { zones: number; dollar: number; dollarTotal?: number | null }) => (r.zones > 0 ? r.dollarTotal ?? r.zones * (r.dollar || 5) : 0);

type Status = 'DIAMOND' | 'GOOD' | 'LOW' | 'LOSS';
const STATUS: Record<Status, { icon: string; label: string; cls: string }> = {
  DIAMOND: { icon: '💎', label: 'Зорилт 150%+', cls: 'text-info' }, GOOD: { icon: '🟢', label: 'Зорилт хангасан', cls: 'text-ok-ink' },
  LOW: { icon: '🟠', label: 'Зорилт 80–99%', cls: 'text-warn' }, LOSS: { icon: '🔴', label: 'Зорилт хангаагүй', cls: 'text-bad-ink' },
};
interface Row {
  id: number; code: string; name: string; price: number | null; imageKey?: string | null; dollar: number; zones: number; adNumber: number | null; dollarTotal?: number | null; ownerId: string | null; ownerName: string | null;
  doneAt: string | null; doneByName: string | null; note: string; daily: number[]; weekTotal: number; avg: number; phones: number[]; phoneWeek: number; variantCount: number; bulk: { n: number; qty: number }[];
  stock?: { total: number; available: number; driver: number }; newBoost?: { at: string; n: number } | null; alert?: 'RED' | 'ORANGE' | null; profit?: { status: Status | null; perUnit: number | null; orders: number; target: number } | null;
  alertInfo?: { level: 'RED' | 'ORANGE'; reasons: string[]; pages: { name: string; n: number }[]; watchedUntil: string | null; watchedBy: string | null } | null;
  reorder?: Reorder | null;
  stockOut?: StockOut | null;
}
/** #198: бүүсттэй барааны үлдэгдэл дуусах */
interface StockOut { level: 'TODAY' | 'TOMORROW' | 'VARIANT'; available: number; runOutAt: string | null; dayRate: number; variants: { label: string; available: number; runOutAt: string | null }[] }
function StockOutChip({ s }: { s: StockOut }) {
  const v = s.variants.map((x) => `${x.label} (${x.available})`).join(', ');
  const text = s.level === 'TODAY' ? (s.available <= 0 ? '🔴 Үлдэгдэл дууссан — бүүст унтраа' : `🔴 Үлдэгдэл ${s.available}${s.runOutAt ? ` · ~${s.runOutAt} дуусна` : ''} — бүүст унтраа`)
    : s.level === 'TOMORROW' ? `🟠 Үлдэгдэл ${s.available} · маргааш дуусна`
    : `🟡 Өнөөдөр дуусах: ${v}`;
  return <div data-stockout={s.level} title={`Өдрийн хурд ≈ ${s.dayRate}ш${v ? ` · дуусах өнгө: ${v}` : ''}`}
    className={clsx('mt-0.5 rounded px-1.5 py-0.5 text-[11.5px] font-bold [overflow-wrap:anywhere]', s.level === 'TODAY' ? 'bg-bad text-white' : s.level === 'TOMORROW' ? 'bg-warn-soft text-warn' : 'bg-cell-mid text-cell-ink')}>{text}</div>;
}
type RLevel = 'OK' | 'ORDER' | 'URGENT' | 'ORDERED' | 'LATE';
interface Reorder {
  productId: number; available: number; pace: number; days: number | null; runOutDay: string | null; level: RLevel;
  basis: { avg7: number; avg3: number; today: number; fullDays: number };
  order: { id: number; qty: number; expectedDay: string; orderedAt: string; byName: string; note: string; variantId: number | null } | null;
  worstLabel: string | null;
  variants: { variantId: number; label: string; available: number; pace: number; days: number | null; runOutDay: string | null; level: RLevel; order: Reorder['order']; plan?: ReorderPlan | null }[];
  plan?: ReorderPlan | null; suggestQty?: number;
}
/** #205: «Захиалсан»-ы дараах төлөвлөгөө */
export interface ReorderPlan { incoming: { day: string; qty: number }[]; gapFrom: string | null; gapDays: number; coverUntil: string | null; nextOrderDay: string | null; suggestQty: number; again: boolean }
export function PlanLine({ p, compact }: { p: ReorderPlan; compact?: boolean }) {
  const inc = p.incoming.map((x) => `${md(x.day)} ${x.qty}ш`).join(' + ');
  return (
    <div data-plan className={clsx('flex flex-col gap-0.5 [overflow-wrap:anywhere]', compact ? 'text-[11.5px]' : 'text-[12.5px]')}>
      <span>🚚 Ирэх: {inc}{p.coverUntil ? <> → <b>{md(p.coverUntil)}</b> хүртэл хүрэлцэнэ</> : ''}</span>
      {p.gapDays ? <span className="font-bold text-bad-ink">⚠ Ачаа ирэхээс өмнө {md(p.gapFrom!)}-аас {p.gapDays} хоног бараагүй болно</span> : null}
      {p.nextOrderDay ? <span className={clsx('font-bold', p.again ? 'text-warn' : 'text-muted')}>{p.again ? '🟠 Дахин татах цаг боллоо' : `Дараагийн таталт: ${md(p.nextOrderDay)}`}{p.suggestQty ? ` · ~${p.suggestQty}ш` : ''}</span> : null}
    </div>
  );
}
interface Table {
  rows: Row[]; total: number; page: number; pages: number; days: string[]; counts: { all: number; boost: number; noboost: number; new?: number; red: number; orange: number; watched: number; pageShort: number; stockout?: number; reorder?: number; ordered?: number };
  totals: { today: number; yesterday: number }; dollars: number[]; owners: { id: string; name: string }[]; isLead: boolean; isSA: boolean;
}

/** Нүдний өнгө: бүүстэй — бүс × $ босго; бүүстгүй — дунджийн харьцаа (хуучин шиг) */
function cellCls(v0: number, r: Row, i = -1) {
  // Бөөний захиалгыг өнгөнд тооцохгүй (#117)
  const v = i >= 0 ? v0 - (r.bulk?.[i]?.qty ?? 0) : v0;
  // #189 (эзэн): хуучин шиг битүү, арай шахуу өнгө — нүдээр шууд ялгагдана (дүрэм өөрчлөгдөөгүй)
  const G = 'bg-cell-good text-cell-ink', M = 'bg-cell-mid text-cell-ink', B = 'bg-cell-bad text-cell-ink';
  if (r.zones > 0) { const t = dayTotal(r); return v >= t ? G : v === 0 ? 'text-subtle' : B; }
  if (v === 0) return 'text-subtle';
  const k = r.avg > 0 ? v / r.avg : 0;
  return k >= 2 ? `${G} font-extrabold` : k >= 1 ? G : k >= 0.4 ? M : B;
}

export function OutflowClient() {
  const sp = useSearchParams();
  const [tab, setTab] = useState(sp.get('tab') ?? 'all');
  const [q, setQ] = useState(''); const [qd, setQd] = useState('');
  const [zone, setZone] = useState(''); const [owner, setOwner] = useState(''); const [dollar, setDollar] = useState(''); const [status, setStatus] = useState('');
  const [sort, setSort] = useState('week'); const [dir, setDir] = useState<'asc' | 'desc'>('desc'); const [page, setPage] = useState(1);
  const [d, setD] = useState<Table | null>(null);
  const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [dlg, setDlg] = useState<null | { k: 'alert'; row: Row } | { k: 'reorder'; row: Row } | { k: 'edit'; row: Row } | { k: 'profit'; id: number } | { k: 'bulk'; ids: number[] } | { k: 'pages' | 'stats' | 'work' | 'my' | 'eval' | 'config' | 'pageshort' }>(sp.get('dlg') === 'pageshort' ? { k: 'pageshort' } : null);
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const toggle = (id: number) => { const n = new Set(open); if (n.has(id)) n.delete(id); else n.add(id); setOpen(n); };
  const [hover, setHover] = useState<{ id: number; x: number; y: number; variantId?: number; label?: string } | null>(null);
  useEffect(() => { const t = setTimeout(() => setQd(q), 300); return () => clearTimeout(t); }, [q]);
  const params = useMemo(() => new URLSearchParams({ tab, q: qd, zone, owner, dollar, status, sort, dir, page: String(page) }).toString(), [tab, qd, zone, owner, dollar, status, sort, dir, page]);
  const [meta, setMeta] = useState<MetaBanner | null>(null);
  const [metaDlg, setMetaDlg] = useState<null | MetaInit>(null);
  const [spendDlg, setSpendDlg] = useState<string | null>(null);
  const [mevalDlg, setMevalDlg] = useState(false);
  const [metaMore, setMetaMore] = useState(false);
  useEffect(() => { try { setMetaMore(localStorage.getItem('outflow-meta-more') === '1'); } catch { /* */ } }, []);
  const toggleMetaMore = () => { const v = !metaMore; setMetaMore(v); try { localStorage.setItem('outflow-meta-more', v ? '1' : '0'); } catch { /* */ } };
  const load = useCallback(async () => {
    try {
      api<MetaBanner>('/api/meta-ads?view=banner').then(setMeta).catch(() => null);
      setD(await api<Table>(`/api/goods-outflow?view=table&${params}`)); setErr(null);
    } catch (e) { setErr(msg(e)); }
  }, [params]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const t = setInterval(() => void load(), 120_000); return () => clearInterval(t); }, [load]);
  const post = async (json: Record<string, unknown>, m?: string) => {
    try { const r = await api<Record<string, unknown>>('/api/goods-outflow', { method: 'POST', json }); if (m) setOk(m); setErr(null); await load(); return r; } catch (e) { setErr(msg(e)); setOk(null); return null; }
  };
  // #242: «🆕 Шинэ бүүст» — хамгийн шинэ нь дээр (өөр таб руу шилжихэд 7 хоногийн эрэмбэ)
  const go = (t: string) => { setTab(t); setPage(1); setSel(new Set()); if (t !== 'diamond') setStatus(''); if (t === 'new') { setSort('new'); setDir('desc'); } else if (sort === 'new') setSort('week'); };
  const sortBy = (k: string) => { if (sort === k) setDir(dir === 'desc' ? 'asc' : 'desc'); else { setSort(k); setDir(k === 'name' ? 'asc' : 'desc'); } setPage(1); };
  const th = (k: string, l: string, extra = '') => (
    <th className={clsx('cursor-pointer select-none whitespace-nowrap px-2 py-2 text-right', extra)} onClick={() => sortBy(k)}>{l}{sort === k ? (dir === 'desc' ? ' ↓' : ' ↑') : ''}</th>
  );

  const managed = !!meta?.managed;
  const dupMap = meta?.dup;
  const metaCtx = useMemo(() => ({ managed, open: (productId: number, name: string) => setMetaDlg({ tab: 'product', productId, name }), dup: dupMap ?? {} }), [managed, dupMap]);
  return (
    <MetaCtx.Provider value={metaCtx}>
    <div className="full-bleed flex flex-col gap-4">
      {/* #234 нягт толгой: нэг мөр гарчиг + нэг мөр Meta (дэлгэрэнгүй нь «Дэлгэрэнгүй ▾»-д) */}
      <div data-outflow-head className="flex min-w-0 flex-col gap-2 rounded-[14px] border border-line border-l-[5px] border-l-[var(--m-outflow)] bg-surface px-3 py-2.5 shadow-card md:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="mr-1 text-[19px] font-extrabold tracking-tight md:text-[21px]">Барааны гарц</h1>
          {d ? <><span className="rounded-full bg-accent-soft px-2.5 py-0.5 text-[13px] font-bold text-accent-ink">Өнөөдөр {d.totals.today}</span><span className="rounded-full bg-surface2 px-2.5 py-0.5 text-[13px] font-bold">Өчигдөр {d.totals.yesterday}</span></> : null}
          <span className="cursor-help text-[13px] text-subtle" title="7 хоног · захиалгын өдрөөр (төлбөр хүлээж буй, тэр өдөртөө цуцлагдсан орохгүй) · өдрийн дундаж = 7 хоног ÷ 7" aria-label="Тайлбар">ⓘ</span>
          <div className="relative ml-auto">
            <Button size="sm" onClick={() => setMenu(!menu)} aria-expanded={menu} aria-label="Бусад цэс">⋯</Button>
            {menu ? (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
                <div className="absolute right-0 z-20 mt-1 flex w-[220px] flex-col rounded-[12px] border border-line bg-surface p-1 shadow-card">
                  {([['my', 'Өөрийн ажил'], ['work', 'Ажлын цонх'], ['eval', 'Үнэлгээ'], ...(d?.isLead ? [['pages', 'Пэйж хувиарлах'], ['stats', 'Статистик'], ['config', 'Тохиргоо']] : [])] as ['my' | 'work' | 'eval' | 'pages' | 'stats' | 'config', string][]).map(([k, l]) => (
                    <button key={k} type="button" onClick={() => { setMenu(false); setDlg({ k }); }} className="rounded-[9px] px-3 py-2 text-left text-[13.5px] font-semibold hover:bg-surface2">{l}</button>
                  ))}
                  {meta?.enabled ? <button type="button" data-meval-open onClick={() => { setMenu(false); setMevalDlg(true); }} className="rounded-[9px] px-3 py-2 text-left text-[13.5px] font-semibold hover:bg-surface2">👥 Ажилтны үнэлгээ (Meta)</button> : null}
                </div>
              </>
            ) : null}
          </div>
        </div>
        {meta?.enabled ? (
          <div data-meta-banner className="flex min-w-0 flex-col gap-2 border-t border-line pt-2 text-[13px]">
            {!managed ? <div className="rounded-lg bg-bad-soft px-2.5 py-1.5 font-semibold text-bad-ink [overflow-wrap:anywhere]">⚠ Meta холболт тасарсан (сүүлд {meta.lastOkAt ? ubDateTime(meta.lastOkAt) : '—'}){meta.error ? ` — ${meta.error}` : ''} · бүүстийг гараар засах түр нээгдсэн</div> : null}
            <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1.5 text-muted">
              {meta.totals ? <span className="[overflow-wrap:anywhere]">📣 Meta: <b className="text-ink">{meta.totals.boosts}</b> бүүст · <b className="text-ink">{meta.totals.products}</b> бараа{meta.totals.dollars !== null ? <> · <b className="text-ink">${meta.totals.dollars.toLocaleString('en-US')}</b>/өдөр</> : null}</span> : <span>📣 Meta</span>}
              {meta.spend?.length && meta.totals?.dollars === null ? <span>💵 Миний бараа:</span> : null}
              {(meta.spend ?? []).map((x) => (
                <button key={x.day} type="button" data-meta-spend-day={x.today ? 'today' : 'yesterday'} onClick={() => setSpendDlg(x.day)} title={x.budget !== null ? `төсөв ${usd(x.budget)}` : undefined} className="min-w-0 text-left hover:underline [overflow-wrap:anywhere]">
                  {meta.totals?.dollars === null ? '' : '💵 '}{x.today ? 'Өнөөдөр' : 'Өчигдөр'} <b className="text-ink">{usd(x.spend)}</b>{pct(x.spend, x.budget)}{x.chats ? <> · 💬 <b className="text-ink">{x.chats}</b> чат{x.per5 !== null && x.per5 !== undefined ? <> ($5-д <b className="text-ink">{x.per5}</b>)</> : null}</> : null}
                </button>
              ))}
              {meta.unknown ? <button type="button" onClick={() => setMetaDlg({ tab: 'unknown' })} className="rounded-full bg-warn-soft px-2.5 py-0.5 font-bold text-warn-ink">❓ танигдаагүй {meta.unknown}</button> : null}
              {managed ? <span className="text-[12px] text-ok-ink" title="Meta-гаас 5 минут тутам шинэчлэгдэнэ">✓ {meta.lastOkAt ? ubDateTime(meta.lastOkAt).slice(-5) : '—'}</span> : null}
              <button type="button" data-meta-more onClick={toggleMetaMore} aria-expanded={metaMore} className="ml-auto font-bold text-info">{metaMore ? 'Хураах ▴' : 'Дэлгэрэнгүй ▾'}</button>
            </div>
            {metaMore ? (
              <div data-meta-totals className="flex min-w-0 flex-col gap-2">
                {meta.totals ? <div className="text-[12.5px] text-muted [overflow-wrap:anywhere]">Нийт <b className="text-ink">{meta.totals.active}</b> Active кампанит · <b className="text-ink">{meta.totals.boosts}</b> бүүст · <b className="text-ink">{meta.totals.products}</b> бүүсттэй бараа</div> : null}
                {(meta.accounts ?? []).some((a) => a.active > 0 || !a.ok) ? (
                  <div className="flex min-w-0 flex-wrap gap-1.5">
                    {(meta.accounts ?? []).filter((a) => a.active > 0 || !a.ok).map((a) => (
                      <button key={a.id} type="button" data-meta-acc-chip={a.ad} title={a.id} onClick={() => setMetaDlg({ tab: 'active', account: { id: a.id, name: a.name } })}
                        className={clsx('min-w-0 max-w-full rounded-full border px-2.5 py-0.5 text-left text-[12.5px] [overflow-wrap:anywhere]', a.ok ? 'border-line bg-surface text-ink' : 'border-bad/40 bg-bad-soft text-bad-ink')}>
                        {a.name} · <b>{a.ok ? a.active : '⚠'}</b>{a.unknown ? <span className="text-warn"> (❓{a.unknown})</span> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12.5px]">
                  <button type="button" data-meta-unknown onClick={() => setMetaDlg({ tab: 'unknown' })} className={clsx('rounded-full border px-2.5 py-0.5 font-semibold', meta.unknown ? 'border-warn/40 bg-warn-soft text-warn' : 'border-line bg-surface')}>❓ Танигдаагүй кампанит ({meta.unknown ?? 0})</button>
                  <button type="button" data-meta-all onClick={() => setMetaDlg({ tab: 'active' })} className="rounded-full border border-line bg-surface px-2.5 py-0.5 font-semibold">Бүх Active кампанит</button>
                  {meta.spend?.length ? <button type="button" data-meta-spend-open onClick={() => setSpendDlg('')} className="rounded-full border border-line bg-surface px-2.5 py-0.5 font-semibold">📅 Өдрөөр харах</button> : null}
                  <span className="text-[12px] text-subtle [overflow-wrap:anywhere]">5 минут тутам шинэчлэгдэнэ (сүүлд {meta.lastOkAt ? ubDateTime(meta.lastOkAt) : '—'}) · Ads Manager дээр асааж, унтрааж, доллараа солино</span>
                </div>
                {meta.spendError ? <span className="text-[12px] text-warn [overflow-wrap:anywhere]">⚠ Зарцуулалт: {meta.spendError}</span> : null}
              </div>
            ) : meta.spendError ? <span className="text-[12px] text-warn [overflow-wrap:anywhere]">⚠ Зарцуулалт: {meta.spendError}</span> : null}
          </div>
        ) : null}
      </div>
      {err ? <Notice>{err}</Notice> : null}
      {ok ? <Notice tone="ok">{ok}</Notice> : null}
      {d ? (
        <div data-alert-row className="flex gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible">
          {/* #234: 0-тэй анхааруулга нуугдана (сонгосон таб бол харагдана) */}
          {d.counts.red > 0 || tab === 'red' ? <button type="button" data-alert-tab="red" onClick={() => go('red')} className={clsx(pill, tab === 'red' ? 'border-bad bg-bad text-white' : 'border-bad/40 bg-bad-soft text-bad-ink', d.counts.red > 0 && tab !== 'red' && 'animate-pulse')}>🔴 Алдагдалтай ({d.counts.red})</button> : null}
          {d.counts.orange > 0 || tab === 'orange' ? <button type="button" data-alert-tab="orange" onClick={() => go('orange')} className={clsx(pill, tab === 'orange' ? 'border-warn bg-warn text-white' : 'border-warn/40 bg-warn-soft text-warn')}>🟠 Ашиг бага ({d.counts.orange})</button> : null}
          {d.counts.watched > 0 || tab === 'watched' ? <button type="button" onClick={() => go('watched')} className={clsx(pill, tab === 'watched' ? 'border-ink bg-ink text-surface' : 'border-line bg-surface')}>👁 Ажиглаж буй ({d.counts.watched})</button> : null}
          {(d.counts.stockout ?? 0) > 0 || tab === 'stockout' ? <button type="button" data-stockout-tab onClick={() => go('stockout')} className={clsx(pill, tab === 'stockout' ? 'border-bad bg-bad text-white' : d.counts.stockout ? 'border-bad/40 bg-bad-soft text-bad-ink' : 'border-line bg-surface')}>⛔ Үлдэгдэл дуусах ({d.counts.stockout ?? 0})</button> : null}
          {d.counts.pageShort > 0 ? <button type="button" data-pageshort-btn onClick={() => setDlg({ k: 'pageshort' })} className={clsx(pill, 'border-bad/40 bg-bad-soft text-bad-ink')}>⚠ Гаралтаа хангаагүй пэйж ({d.counts.pageShort})</button> : null}
          {d.isSA ? <button type="button" onClick={() => { go('diamond'); setStatus('DIAMOND'); }} className={clsx(pill, tab === 'diamond' ? 'border-info bg-info text-white' : 'border-line bg-surface')}>💎 Зорилт 150%+</button> : null}
          {d.isSA && ((d.counts.reorder ?? 0) > 0 || tab === 'reorder') ? <button type="button" data-reorder-tab onClick={() => go('reorder')} className={clsx(pill, tab === 'reorder' ? 'border-warn bg-warn text-white' : 'border-warn/40 bg-warn-soft text-warn')}>🚚 Бараа татах ({d.counts.reorder ?? 0})</button> : null}
          {d.isSA && ((d.counts.ordered ?? 0) > 0 || tab === 'ordered') ? <button type="button" onClick={() => go('ordered')} className={clsx(pill, tab === 'ordered' ? 'border-ink bg-ink text-surface' : 'border-line bg-surface')}>📦 Захиалсан ({d.counts.ordered ?? 0})</button> : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 overflow-x-auto rounded-xl bg-surface2 p-1">
          {([['all', `Бүгд${d ? ` (${d.counts.all})` : ''}`], ['boost', `Бүүстэй${d ? ` (${d.counts.boost})` : ''}`], ['new', `🆕 Шинэ бүүст${d ? ` (${d.counts.new ?? 0})` : ''}`], ['noboost', `Бүүстгүй${d ? ` (${d.counts.noboost})` : ''}`], ['mine', 'Миний бараа']] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => go(k)} className={clsx('shrink-0 rounded-lg px-3 py-1.5 text-[13px] font-semibold', tab === k ? 'bg-surface text-ink shadow-sm' : 'text-muted')}>{l}</button>
          ))}
        </div>
        <input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Нэр, код" aria-label="Бараа хайх" className={clsx(inputCls, 'w-full sm:w-[200px]')} />
        <select value={zone} onChange={(e) => { setZone(e.target.value); setPage(1); }} className={inputCls} aria-label="AD"><option value="">AD бүгд</option>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 99].map((n) => <option key={n} value={n}>AD{n}</option>)}</select>
        <select value={owner} onChange={(e) => { setOwner(e.target.value); setPage(1); }} className={inputCls} aria-label="Хариуцагч"><option value="">Хариуцагч бүгд</option><option value="none">Хариуцагчгүй</option>{d?.owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
        <select value={dollar} onChange={(e) => { setDollar(e.target.value); setPage(1); }} className={inputCls} aria-label="$"><option value="">$ бүгд</option><option value="none">$ байхгүй</option>{d?.dollars.map((n) => <option key={n} value={n}>${n}</option>)}</select>
        {d?.isSA ? <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} className={inputCls} aria-label="Зорилт"><option value="">Зорилт (өчигдөр) бүгд</option>{(Object.keys(STATUS) as Status[]).map((k) => <option key={k} value={k}>{STATUS[k].icon} {STATUS[k].label}</option>)}</select> : null}
        {d?.isLead ? (
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            {sel.size ? <Button size="sm" variant="primary" onClick={() => setDlg({ k: 'bulk', ids: [...sel] })}>Сонгосон {sel.size}-д оноох</Button> : null}
            <Button size="sm" onClick={async () => { try { const r = await api<{ ids: number[] }>(`/api/goods-outflow?view=ids&${params}`); setDlg({ k: 'bulk', ids: r.ids }); } catch (e) { setErr(msg(e)); } }}>Шүүсэн бүгдэд ({d.total}) оноох</Button>
          </div>
        ) : null}
      </div>
      {d ? (
        <>
          <div className="hidden overflow-x-auto rounded-2xl border border-line bg-surface xl:block">
            <table className="w-full min-w-[960px] text-[13px]">
              <thead><tr className="bg-surface2 text-[12px] text-muted">
                {d.isLead ? <th className="w-8 px-2"><input type="checkbox" aria-label="Бүгдийг сонгох" checked={d.rows.length > 0 && d.rows.every((r) => sel.has(r.id))} onChange={(e) => setSel(e.target.checked ? new Set(d.rows.map((r) => r.id)) : new Set())} /></th> : null}
                <th className="cursor-pointer px-2 py-2 text-left" onClick={() => sortBy('name')}>Бараа{sort === 'name' ? (dir === 'desc' ? ' ↓' : ' ↑') : ''}</th>
                <th className="px-1 py-2" title={managed ? 'Өдрийн нийт доллар (Meta)' : undefined}>{managed ? '$/өдөр' : '$'}</th>{th('zones', 'Бүүст', 'text-center')}<th className="px-1 py-2">AD</th>
                {d.days.map((day, i) => th(`d${i}`, i === 0 ? 'Өнөөдөр' : md(day), clsx('text-center', i === 0 && 'border-l-[3px] border-l-divider')))}
                {th('week', '7 хоног', 'text-center border-l-[3px] border-l-divider')}{th('avg', 'Дундаж', 'hidden min-[1360px]:table-cell')}
                <th className="px-2 py-2 text-right">Боломжтой</th>
                {d.isSA ? th('profit', 'Зорилт (өчигдөр)') : null}
                <th className="px-1.5 py-2 text-left">Хариуцагч</th><th className="px-2 py-2 text-right">⚠</th>
                {d.isSA ? th('cover', 'Нөөц', 'text-center') : null}
              </tr></thead>
              <tbody>
                {d.rows.map((r) => (<Fragment key={r.id}>
                  <tr className={clsx('group border-t border-line', r.alert === 'RED' && 'shadow-[inset_3px_0_0_var(--bad)]', r.alert === 'ORANGE' && 'shadow-[inset_3px_0_0_var(--warn-ink)]')}>
                    {d.isLead ? <td className="bg-surface2 group-hover:bg-lane px-2"><input type="checkbox" aria-label={`${r.name} сонгох`} checked={sel.has(r.id)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setSel(n); }} /></td> : null}
                    <td className="bg-surface2 group-hover:bg-lane w-[210px] min-w-[210px] max-w-[210px] px-2 py-1.5" onMouseEnter={(e) => setHover({ id: r.id, x: e.clientX, y: e.clientY })} onMouseLeave={() => setHover(null)}>
                      <div className="flex items-start gap-1.5">
                        {r.variantCount > 1 ? <button type="button" data-variants={r.id} aria-label={`${r.name} өнгө, хэмжээгээр`} aria-expanded={open.has(r.id)} onClick={() => toggle(r.id)} className="mt-0.5 h-5 w-5 shrink-0 rounded text-[12px] text-muted hover:bg-surface2">{open.has(r.id) ? '▾' : '▸'}</button> : null}
                        {/* Хуучин ERP шиг барааны зураг (томруулж харна) */}
                        <span data-outflow-thumb><Thumb src={r.imageKey ? `/media/${r.imageKey}-sm.webp` : null} alt={r.name} size={36} zoom={r.code} /></span>
                        <div className="min-w-0">
                          <div title={r.name} className="line-clamp-2 [overflow-wrap:anywhere] font-semibold">{r.name}</div>
                          <div className="[overflow-wrap:anywhere] text-[11.5px] text-muted">{r.code}{r.price !== null ? ` · ${money(r.price)}` : ''}{r.doneAt ? ` · ✓ ${r.doneByName ?? ''}` : ''}</div>
                          <NewBoostTag nb={r.newBoost} />
                          {r.stockOut ? <StockOutChip s={r.stockOut} /> : null}
                        </div>
                      </div>
                    </td>
                    <BoostCell row={r} field="dollar" post={post} />
                    <BoostCell row={r} field="zones" post={post} />
                    <BoostCell row={r} field="adNumber" post={post} />
                    {r.daily.map((v, i) => (
                      <td key={i} className={clsx('h-px p-0 text-center align-middle', cellCls(v, r, i), cellCls(v, r, i).startsWith('bg-') && 'border-2 border-surface', i === 0 && '!border-l-[3px] !border-l-divider')}><div className="flex h-full min-w-[42px] flex-col items-center justify-center px-1 py-2 text-[14px] font-bold tabular-nums">{v}{r.bulk[i]?.n ? <div className="text-[10.5px] font-semibold text-info" title={`Бөөний захиалга: ${r.bulk[i]!.n} захиалга, ${r.bulk[i]!.qty} ширхэг — өнгө, дунджид тооцохгүй`}>📦{r.bulk[i]!.n}×{r.bulk[i]!.qty}</div> : null}{r.phones[i] ? <div className="text-[10.5px] font-semibold">☎{r.phones[i]}</div> : null}</div></td>
                    ))}
                    <td className="border-l-[3px] border-l-divider px-1 py-1 text-center font-bold group-hover:bg-surface2">{r.weekTotal}{r.phoneWeek ? <div className="text-[10.5px] font-normal text-warn">☎{r.phoneWeek}</div> : null}</td>
                    <td className="hidden px-2 py-1 text-right min-[1360px]:table-cell">{r.avg}</td>
                    <td className={clsx('px-2 py-1 text-right', (r.stock?.available ?? 0) < r.avg && 'font-bold text-bad-ink')}>{r.stock?.available ?? 0}</td>
                    {d.isSA ? <td className="px-2 py-1 text-right">{r.profit?.status ? <button type="button" onClick={() => setDlg({ k: 'profit', id: r.id })} className={clsx('font-bold underline', STATUS[r.profit.status].cls)}>{STATUS[r.profit.status].icon} {r.profit.orders}/{r.profit.target}</button> : <button type="button" onClick={() => setDlg({ k: 'profit', id: r.id })} className="text-subtle underline">задаргаа</button>}</td> : null}
                    <td className="w-[110px] min-w-[110px] max-w-[110px] px-1.5 py-1"><div className="line-clamp-1 [overflow-wrap:anywhere] text-[12.5px] font-semibold">{r.ownerName ?? '—'}</div>{r.note ? <div title={r.note} className="line-clamp-1 [overflow-wrap:anywhere] text-[11.5px] text-muted">{r.note}</div> : null}</td>
                    <td className="px-1 py-1"><div className="flex items-center justify-end gap-1"><button type="button" aria-label={`${r.name} засах`} title="Засах" onClick={() => setDlg({ k: 'edit', row: r })} className="h-8 w-8 rounded-lg border border-line bg-surface text-[14px] hover:bg-surface2">✎</button><AlertChip r={r} onOpen={() => setDlg({ k: 'alert', row: r })} /></div></td>
                    {d.isSA ? <td className="px-1 py-1 text-center"><ReorderChip r={r} onOpen={() => setDlg({ k: 'reorder', row: r })} /></td> : null}
                  </tr>
                  {open.has(r.id) ? <VariantRows id={r.id} lead={d.isLead} sa={d.isSA} cover={r.reorder?.variants} onCover={() => setDlg({ k: 'reorder', row: r })} onHover={(variantId, label, e) => setHover(e ? { id: r.id, x: e.clientX, y: e.clientY, variantId, label } : null)} /> : null}
                </Fragment>
                ))}
              </tbody>
            </table>
            {d.rows.length === 0 ? <p className="p-6 text-center text-[14px] text-muted">Бараа олдсонгүй</p> : null}
          </div>
          <div className="flex flex-col gap-2 xl:hidden">
            {d.rows.map((r) => (
              <div key={r.id} className={clsx('flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface p-3', r.alert === 'RED' && 'border-l-4 border-l-bad', r.alert === 'ORANGE' && 'border-l-4 border-l-warn')}>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2"><Thumb src={r.imageKey ? `/media/${r.imageKey}-sm.webp` : null} alt={r.name} size={44} zoom={r.code} /><div className="min-w-0"><b className="[overflow-wrap:anywhere]">{r.name}</b><div className="[overflow-wrap:anywhere] text-[12px] text-muted">{r.code} · {r.ownerName ?? 'хариуцагчгүй'}{r.doneAt ? ' · ✓' : ''}</div><NewBoostTag nb={r.newBoost} />{r.stockOut ? <StockOutChip s={r.stockOut} /> : null}</div></div>
                  <div className="shrink-0 text-right"><b className="text-[18px]">{r.weekTotal}</b><div className="text-[11px] text-muted">7 хоног · ⌀{r.avg}</div></div>
                </div>
                <div className="grid grid-cols-7 gap-1 text-center text-[12px]">
                  {r.daily.map((v, i) => <div key={i} className={clsx('rounded-md py-1.5 font-bold', cellCls(v, r, i))}><div className="text-[10px] font-normal opacity-75">{i === 0 ? 'Өнөө' : md(d.days[i]!)}</div>{v}{r.bulk[i]?.n ? <div className="text-[9.5px] text-info">📦{r.bulk[i]!.qty}</div> : null}</div>)}
                </div>
                {r.variantCount > 1 ? <button type="button" onClick={() => toggle(r.id)} className="self-start text-[12.5px] font-semibold text-accent">{open.has(r.id) ? '▾ Өнгө, хэмжээ нуух' : `▸ Өнгө, хэмжээгээр (${r.variantCount})`}</button> : null}
                {open.has(r.id) ? <VariantCards id={r.id} days={d.days} /> : null}
                <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
                  {managed ? <button type="button" data-meta-row={r.id} onClick={() => setMetaDlg({ tab: 'product', productId: r.id, name: r.name })} className="font-semibold text-accent underline">📣 {r.zones ? `$${dayTotal(r)}/өдөр · бүүст ${r.zones}` : 'бүүстгүй'} · AD{r.adNumber ?? '—'}{meta?.dup?.[String(r.id)] ? <span data-dup-ad className="ml-1 text-[11px] font-semibold text-warn no-underline">давхар AD{meta.dup[String(r.id)]!.join('+')}</span> : null}</button>
                    : <span>${r.dollar} · бүүст {r.zones} · AD{r.adNumber ?? '—'}</span>}<span>Боломжтой {r.stock?.available ?? 0}</span>
                  {d.isSA ? (r.profit?.status ? <button type="button" onClick={() => setDlg({ k: 'profit', id: r.id })} className={clsx('font-bold underline', STATUS[r.profit.status].cls)}>{STATUS[r.profit.status].icon} {r.profit.orders}/{r.profit.target}</button>
                    : <button type="button" onClick={() => setDlg({ k: 'profit', id: r.id })} className="text-subtle underline">задаргаа</button>) : null}
                  <span className="ml-auto flex items-center gap-2">{d.isSA ? <ReorderChip r={r} onOpen={() => setDlg({ k: 'reorder', row: r })} /> : null}<AlertChip r={r} onOpen={() => setDlg({ k: 'alert', row: r })} /><Button size="sm" onClick={() => setDlg({ k: 'edit', row: r })}>Засах</Button></span>
                </div>
              </div>
            ))}
          </div>
          {d.pages > 1 ? (
            <div className="flex flex-wrap items-center justify-center gap-2 text-[13px]">
              <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button>
              <span>{page} / {d.pages} · {d.total} бараа</span>
              <Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button>
            </div>
          ) : null}
        </>
      ) : <p className="text-muted">Ачаалж байна…</p>}
      {hover ? <HoverCard id={hover.id} x={hover.x} y={hover.y} variantId={hover.variantId} label={hover.label} /> : null}
      {metaDlg ? <MetaDialog init={metaDlg} onClose={() => setMetaDlg(null)} onChanged={() => void load()} /> : null}
      {spendDlg !== null ? <SpendDialog day={spendDlg} onClose={() => setSpendDlg(null)} /> : null}
      {mevalDlg ? <MarketerEvalDialog onClose={() => setMevalDlg(false)} /> : null}
      {dlg?.k === 'alert' ? <AlertDialog row={dlg.row} onClose={() => setDlg(null)} post={post} /> : null}
      {dlg?.k === 'pageshort' ? <PageShortDialog onClose={() => setDlg(null)} post={post} /> : null}
      {dlg?.k === 'reorder' ? <ReorderDialog row={dlg.row} onClose={() => setDlg(null)} post={post} /> : null}
      {dlg?.k === 'edit' ? <EditDialog row={dlg.row} lead={!!d?.isLead} owners={d?.owners ?? []} onClose={() => setDlg(null)} post={post} /> : null}
      {dlg?.k === 'bulk' ? <BulkDialog ids={dlg.ids} owners={d?.owners ?? []} onClose={() => setDlg(null)} onDone={async (m) => { setDlg(null); setSel(new Set()); setOk(m); await load(); }} /> : null}
      {dlg?.k === 'profit' ? <ProfitDialog id={dlg.id} onClose={() => setDlg(null)} /> : null}
      {dlg?.k === 'pages' ? <PagesDialog onClose={() => setDlg(null)} /> : null}
      {dlg?.k === 'stats' ? <StatsDialog onClose={() => setDlg(null)} /> : null}
      {dlg?.k === 'work' ? <WorkDialog onClose={() => { setDlg(null); void load(); }} /> : null}
      {dlg?.k === 'my' ? <MyWorkDialog onClose={() => { setDlg(null); void load(); }} /> : null}
      {dlg?.k === 'eval' ? <EvalDialog onClose={() => setDlg(null)} /> : null}
      {dlg?.k === 'config' ? <ConfigDialog sa={!!d?.isSA} onClose={() => setDlg(null)} onDone={async () => { setDlg(null); setOk('Тохиргоо хадгалагдлаа'); await load(); }} /> : null}
    </div>
    </MetaCtx.Provider>
  );
}

interface VarData { days: string[]; variants: { id: number; code: string; label: string; daily: number[]; week: number; avg: number; phones: number[]; available: number }[] }
function useVariants(id: number) {
  const [v, setV] = useState<VarData | null>(null);
  useEffect(() => { let on = true; api<VarData>(`/api/goods-outflow?view=variants&id=${id}`).then((x) => { if (on) setV(x); }).catch(() => null); return () => { on = false; }; }, [id]);
  return v;
}
/** Өнгө / хэмжээ бүрийн догол мөр (хүснэгт) */
function VariantRows({ id, lead, sa, cover, onCover, onHover }: { id: number; lead: boolean; sa: boolean; cover?: Reorder['variants']; onCover?: () => void; onHover?: (variantId: number, label: string, e: React.MouseEvent | null) => void }) {
  const v = useVariants(id);
  if (!v) return <tr><td colSpan={30} className="px-8 py-1 text-[12px] text-muted">Ачаалж байна…</td></tr>;
  return (
    <>
      {v.variants.map((x) => (
        <tr key={x.id} data-variant-row className="border-t border-line/60 bg-surface2/50 text-[12px]">
          {lead ? <td /> : null}
          <td className="w-[210px] min-w-[210px] max-w-[210px] py-1 pl-7 pr-2" onMouseEnter={(e) => onHover?.(x.id, x.label, e)} onMouseLeave={() => onHover?.(x.id, x.label, null)}><div className="line-clamp-2 [overflow-wrap:anywhere] text-muted">↳ <b className="text-ink">{x.label}</b></div><div className="text-[10.5px] text-subtle">{x.code}</div></td>
          <td /><td /><td />
          {x.daily.map((n, i) => <td key={i} className="px-0.5 py-1 text-center"><div className={clsx('mx-auto w-9 rounded-md py-0.5', n ? 'font-semibold text-ink' : 'text-subtle')}>{n}</div>{x.phones[i] ? <div className="text-[10px] text-warn">☎{x.phones[i]}</div> : null}</td>)}
          <td className="px-1 py-1 text-center font-bold">{x.week}</td>
          <td className="hidden px-2 py-1 text-right min-[1360px]:table-cell">{x.avg}</td>
          <td className={clsx('px-2 py-1 text-right', x.available < x.avg && 'font-bold text-bad-ink')}>{x.available}</td>
          {sa ? <td /> : null}
          <td /><td />
          {sa ? <td className="px-1 py-1 text-center">{(() => { const c = cover?.find((y) => y.variantId === x.id); if (!c) return <span className="inline-flex w-[76px] flex-col items-center leading-tight text-subtle" title="Сүүлийн 7 хоногт зарагдаагүй — нөөц хангалттай" data-variant-cover="none"><b className="text-[12px]">∞</b><span className="text-[10px]">зарагдаагүй</span></span>; return (
            <button type="button" data-variant-cover={c.level} onClick={onCover} className={clsx('inline-flex w-[76px] flex-col items-center rounded-lg px-1 py-0.5 leading-tight', RL[c.level].cls)}>
              <b className="text-[12px]">{c.days === null ? '—' : `${c.days} хоног`}</b><span className="text-[10px]">{c.order ? `🚚 ${md(c.order.expectedDay)}` : RL[c.level].label}</span>
            </button>); })()}</td> : null}
        </tr>
      ))}
    </>
  );
}
function VariantCards({ id, days }: { id: number; days: string[] }) {
  const v = useVariants(id);
  if (!v) return <p className="text-[12px] text-muted">Ачаалж байна…</p>;
  return (
    <div className="flex flex-col gap-1.5 border-l-2 border-line pl-2">
      {v.variants.map((x) => (
        <div key={x.id} className="flex min-w-0 flex-col gap-1">
          <div className="flex justify-between gap-2 text-[12.5px]"><b className="min-w-0 [overflow-wrap:anywhere]">↳ {x.label}</b><span className="shrink-0 text-muted">7 хоног <b className="text-ink">{x.week}</b> · боломжтой {x.available}</span></div>
          <div className="grid grid-cols-7 gap-1 text-center text-[11.5px]">{x.daily.map((n, i) => <div key={i} className="rounded bg-surface2 py-0.5"><div className="text-[9.5px] text-muted">{i === 0 ? 'Өнөө' : md(days[i]!)}</div>{n}</div>)}</div>
        </div>
      ))}
    </div>
  );
}

/** Мөрийн ард жижиг тэмдэг: 🔴 / 🟠 (ажиглаж буй бол 👁) — дарахад дэлгэрэнгүй */
const RL: Record<RLevel, { cls: string; label: string }> = {
  OK: { cls: 'text-muted hover:bg-surface2', label: 'хангалттай' },
  ORDER: { cls: 'bg-warn-soft text-warn', label: '🟠 татах' },
  URGENT: { cls: 'animate-pulse bg-bad text-white', label: '🔴 яаралтай' },
  ORDERED: { cls: 'bg-surface2 text-info-ink', label: '🚚 захиалсан' },
  LATE: { cls: 'bg-bad-soft text-bad-ink', label: '⏰ хоцорсон' },
};
/** Мөрийн хамгийн ард: нөөц хоног (зөвхөн Супер админ, #119) */
function ReorderChip({ r, onOpen }: { r: Row; onOpen: () => void }) {
  const x = r.reorder;
  if (!x) return <span className="text-[12px] text-subtle" title="Сүүлийн 7 хоногт зарагдаагүй">—</span>;
  const t = RL[x.level];
  return (
    <button type="button" data-reorder-chip={x.level} onClick={onOpen} title={`Боломжтой ${x.available} · өдөрт ~${x.pace}`}
      className={clsx('inline-flex w-[76px] flex-col items-center rounded-lg px-1 py-0.5 leading-tight', t.cls)}>
      <b className="text-[13px]">{x.days === null ? '—' : `${x.days} хоног`}</b>
      {x.worstLabel && (x.level === 'ORDER' || x.level === 'URGENT') ? <span className="line-clamp-1 max-w-full text-[10px] [overflow-wrap:anywhere]">{x.worstLabel}</span> : null}
      <span className="text-[10.5px]">{x.order ? (x.level === 'LATE' ? t.label : `🚚 ${md(x.order.expectedDay)}`) : t.label}</span>
    </button>
  );
}
interface ReorderD { info: Reorder | null; leadDays: number; urgentDays: number; coverDays?: number; defaultExpected: string; history: { id: number; qty: number; expectedDay: string; orderedAt: string; byName: string; note: string; receivedAt: string | null; cancelledAt: string | null; variantId: number | null }[] }
const coverCls = (l: RLevel) => (l === 'URGENT' || l === 'LATE' ? 'bg-bad-soft text-bad-ink' : l === 'ORDER' ? 'bg-warn-soft text-warn' : 'bg-surface2');
/** «Захиалсан» маягт — бараа бүхэлд нь эсвэл нэг өнгө / хэмжээнд (#128) */
function OrderForm({ defaultDay, defaultQty, onSave, onCancel }: { defaultDay: string; defaultQty?: number; onSave: (qty: number, day: string, note: string) => Promise<void>; onCancel?: () => void }) {
  const [qty, setQty] = useState(defaultQty ? String(defaultQty) : ''); const [day, setDay] = useState(defaultDay); const [note, setNote] = useState(''); const [e, setE] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-3">
      {e ? <p className="text-[12.5px] text-bad-ink">{e}</p> : null}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted">Ширхэг<input value={qty} inputMode="numeric" onChange={(ev) => setQty(digits(ev.target.value))} className={clsx(inputCls, 'text-right')} /></label>
        <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted">Ирэх өдөр<input type="date" value={day} onChange={(ev) => setDay(ev.target.value)} className={inputCls} /></label>
      </div>
      <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted">Тайлбар<input value={note} maxLength={300} onChange={(ev) => setNote(ev.target.value)} className={inputCls} /></label>
      <div className="flex justify-end gap-2">{onCancel ? <Button size="sm" onClick={onCancel}>Болих</Button> : null}<Button size="sm" variant="primary" onClick={() => { if (!Number(qty)) { setE('Захиалсан ширхэгээ бичнэ үү'); return; } void onSave(Number(qty), day, note); }}>Захиалсан</Button></div>
    </div>
  );
}
export function ReorderDialog({ row, onClose, post, detailUrl, sub = 'зөвхөн Супер админ' }: { row: { id: number; name: string; code: string }; onClose: () => void; post: (j: Record<string, unknown>, m?: string) => Promise<unknown>; detailUrl?: string; sub?: string }) {
  const [d, setD] = useState<ReorderD | null>(null); const [err, setErr] = useState<string | null>(null);
  const [formFor, setFormFor] = useState<number | 'all' | null>(null);
  const load = useCallback(() => api<ReorderD>(detailUrl ?? `/api/goods-outflow?view=reorder&id=${row.id}`).then((r) => { setD(r); }).catch((e) => setErr(msg(e))), [row.id, detailUrl]);
  useEffect(() => { void load(); }, [load]);
  const x = d?.info;
  const multi = !!x && x.variants.length > 1;
  const labelOf = (vid: number | null) => (vid === null ? null : x?.variants.find((v) => v.variantId === vid)?.label ?? `#${vid}`);
  const save = async (variantId: number | null, qty: number, day: string, note: string) => {
    const r = await post({ action: 'reorder', productId: row.id, ...(variantId ? { variantId } : {}), qty, expectedDay: day, note }, `«${row.name}${variantId ? ` · ${labelOf(variantId)}` : ''}» — захиалсан (${qty} ш, ${md(day)} ирнэ)`);
    if (r) { setFormFor(null); await load(); }
  };
  const cancel = async (id: number) => { if (confirm('«Захиалсан» тэмдгийг цуцлах уу? Сануулга дахин гарна.')) { const r = await post({ action: 'reorder-cancel', id }, 'Цуцаллаа'); if (r) await load(); } };
  const wholeOrder = x?.order && x.order.variantId === null ? x.order : null;
  return (
    <Modal open onClose={onClose} size={multi ? 'xl' : undefined} title={`🚚 Нөөц · ${row.name}`} subtitle={`${row.code} · ${sub}`} footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      {d ? (
        <div className="flex flex-col gap-3 text-[13.5px]">
          {x ? (<>
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Боломжтой (нийт)</div><b className="text-[17px]">{x.available}</b></div>
              <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Өдөрт гарц (нийт)</div><b className="text-[17px]">~{x.pace}</b></div>
              <div className={clsx('rounded-xl p-3', coverCls(x.level))}><div>Нөөц{x.worstLabel ? ` · ${x.worstLabel}` : ''}</div><b className="text-[17px]">{x.days === null ? '—' : `${x.days} хоног`}</b></div>
            </div>
            <p className="[overflow-wrap:anywhere]">
              {x.days === null ? 'Сүүлийн 7 хоногт зарагдаагүй — нөөц бодогдохгүй.' : <>{x.worstLabel ? <>Хамгийн түрүүнд <b>«{x.worstLabel}»</b> </> : 'Энэ хурдаар '}<b>{md(x.runOutDay!)}</b> орчим дуусна. Хятадаас захиалбал ~{d.leadDays} хоногт ирнэ
                {x.level === 'URGENT' ? <b className="text-bad-ink"> — яаралтай!</b> : x.level === 'ORDER' ? <b className="text-warn"> — бараагаа одоо татаарай.</b> : x.level === 'OK' ? ' — одоохондоо хангалттай.' : ''}</>}
            </p>
            {multi && x.plan ? <div className="rounded-xl bg-surface2 p-2.5"><b className="text-[12.5px]">Бараа нийтдээ:</b> <PlanLine p={x.plan} /></div> : null}
            {multi ? (
              <div className="overflow-x-auto rounded-xl border border-line">
                <table className="w-full min-w-[560px] text-[13px]">
                  <thead><tr className="bg-surface2 text-[12px] text-muted"><th className="px-2 py-1.5 text-left">Өнгө / хэмжээ</th><th className="px-2 text-right">Боломжтой</th><th className="px-2 text-right">Өдөрт</th><th className="px-2 text-center">Нөөц</th><th className="px-2 text-right">Захиалга</th></tr></thead>
                  <tbody>{x.variants.map((v) => (
                    <Fragment key={v.variantId}>
                      <tr data-cover-variant={v.variantId} className="border-t border-line">
                        <td className="max-w-[200px] px-2 py-1.5 font-semibold [overflow-wrap:anywhere]">{v.label}</td>
                        <td className={clsx('px-2 text-right', v.available <= 0 && 'font-bold text-bad-ink')}>{v.available}</td>
                        <td className="px-2 text-right">{v.pace ? `~${v.pace}` : '—'}</td>
                        <td className="px-2 text-center"><span className={clsx('inline-block rounded-md px-1.5 py-0.5 text-[12px] font-bold', coverCls(v.level))}>{v.days === null ? '—' : `${v.days} хоног`} {RL[v.level].label.split(' ')[0]}</span></td>
                        <td className="px-2 py-1 text-right">{v.order ? (
                          <span className="inline-flex flex-col items-end gap-0.5 text-[12px]">
                            <span className="inline-flex flex-wrap items-center justify-end gap-1">🚚 {v.order.qty}ш · {md(v.order.expectedDay)}{v.order.variantId !== null ? <button type="button" onClick={() => void cancel(v.order!.id)} className="text-bad-ink underline">цуцлах</button> : <span className="text-subtle">(бүхэлд)</span>}
                              <button type="button" onClick={() => setFormFor(v.variantId)} className="font-bold text-accent-ink underline">+ дахин</button></span>
                            {v.plan ? <PlanLine p={v.plan} compact /> : null}
                          </span>
                        ) : <Button size="sm" onClick={() => setFormFor(v.variantId)}>Захиалсан</Button>}</td>
                      </tr>
                      {formFor === v.variantId ? <tr><td colSpan={5} className="px-2 pb-2"><OrderForm defaultDay={d.defaultExpected} defaultQty={v.plan?.suggestQty || (v.pace ? Math.ceil(v.pace * (d.coverDays ?? 30)) : undefined)} onSave={(q, dy, n) => save(v.variantId, q, dy, n)} onCancel={() => setFormFor(null)} /></td></tr> : null}
                    </Fragment>
                  ))}</tbody>
                </table>
              </div>
            ) : null}
            <p className="text-[12.5px] text-muted [overflow-wrap:anywhere]">Хурд = аль их нь: 7 хоногийн дундаж, сүүлийн 3 өдөр, өнөөдөр (өнгө тус бүрээр). Бөөний захиалга орохгүй.{multi ? ' Нэг өнгийг «Захиалсан» болгосон ч бусад өнгөний нөөц бодогдсоор байна; тэр өнгөний орлого ормогц дахин эхэлнэ.' : ''}</p>
          </>) : <p className="text-muted">Сүүлийн 7 хоногт зарагдаагүй.</p>}
          {!multi ? (wholeOrder || x?.order ? (() => { const o = (wholeOrder ?? x!.order)!; return (
            <div className={clsx('rounded-xl p-3', x?.level === 'LATE' ? 'bg-bad-soft text-bad-ink' : 'bg-surface2')}>
              <b>{x?.level === 'LATE' ? '⏰ Ирэх хугацаа хэтэрсэн' : '🚚 Захиалсан — ирэхийг хүлээж байна'}</b>
              <div className="[overflow-wrap:anywhere]">{o.qty} ширхэг · {md(o.expectedDay)} ирнэ · {o.byName}, {ubDateTime(o.orderedAt)}{o.note ? ` · ${o.note}` : ''}</div>
              {x?.plan ? <PlanLine p={x.plan} /> : null}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted">Агуулахад орлого бүртгэгдэхэд автоматаар хаагдана.
                <span className="flex flex-wrap gap-2"><Button size="sm" variant={x?.plan?.again ? 'primary' : 'secondary'} onClick={() => setFormFor('all')}>+ Дахин захиалсан</Button><Button size="sm" onClick={() => void cancel(o.id)}>«Захиалсан»-ыг цуцлах</Button></span></div>
              {formFor === 'all' ? <OrderForm defaultDay={d.defaultExpected} defaultQty={x?.plan?.suggestQty || x?.suggestQty || undefined} onSave={(q, dy, n) => save(null, q, dy, n)} onCancel={() => setFormFor(null)} /> : null}
            </div>); })() : (<><b>Захиалсан бол тэмдэглэ — сануулга зогсоно</b><OrderForm defaultDay={d.defaultExpected} defaultQty={x?.suggestQty || undefined} onSave={(q, dy, n) => save(null, q, dy, n)} /></>)) : null}
          {d.history.length ? (
            <div className="text-[12.5px]"><b>Өмнөх захиалга</b>
              {d.history.map((h) => <div key={h.id} className="flex justify-between gap-2 border-t border-line py-1"><span className="min-w-0 [overflow-wrap:anywhere]">{ubDateTime(h.orderedAt)}{h.variantId ? ` · ${labelOf(h.variantId)}` : ''} · {h.qty} ш · {h.byName}</span><span className="shrink-0 text-muted">{h.receivedAt ? `✓ ирсэн ${ubDateTime(h.receivedAt)}` : h.cancelledAt ? 'цуцалсан' : `${md(h.expectedDay)} ирнэ`}</span></div>)}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

interface PageShort { boostDays: number; rows: { productId: number; code: string; name: string; zones: number; dollar: number; adNumber: number | null; ownerName: string | null; boostDays: number; days: [string, string]; pages: { pageId: number; name: string; d2: number; d1: number; total: number; short: boolean }[] }[] }
/** Гаралтаа хангаагүй пэйж (#121): 5+ хоног бүүстэй бараа, пэйж бүрийн сүүлийн 2 өдрийн захиалга < $ */
function PageShortDialog({ onClose, post }: { onClose: () => void; post: (j: Record<string, unknown>, m?: string) => Promise<unknown> }) {
  const [d, setD] = useState<PageShort | null>(null); const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<PageShort>('/api/goods-outflow?view=pageshort').then(setD).catch((e) => setErr(msg(e))), []);
  useEffect(() => { void load(); }, [load]);
  const mcP = useContext(MetaCtx);
  const off = async (r: PageShort['rows'][number]) => { if (confirm(`«${r.name}»-ийн бүүстийг унтраах уу? (Бүүст = 0)`)) { await post({ action: 'boost', productId: r.productId, zones: 0 }, `«${r.name}» бүүст унтарлаа`); await load(); } };
  return (
    <Modal open onClose={onClose} size="xl" title="⚠ Гаралтаа хангаагүй пэйж" subtitle={`Бүүст ${d?.boostDays ?? 5}+ хоног асаалттай бараа · пэйж бүрийн сүүлийн 2 өдрийн захиалга $-оос бага бол 🔴 · пэйжийг операторын сонголтоор`} footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      {d ? (d.rows.length ? (
        <div className="flex flex-col gap-3">
          {d.rows.map((r) => { const bad = r.pages.filter((x) => x.short); const good = r.pages.length - bad.length; return (
            <div key={r.productId} data-pageshort-row className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1"><b className="[overflow-wrap:anywhere]">{r.name}</b><div className="[overflow-wrap:anywhere] text-[12px] text-muted">{r.code} · {r.zones} бүүст × ${r.dollar}{r.adNumber !== null ? ` · AD${r.adNumber}` : ''} · {r.boostDays} хоног{r.ownerName ? ` · ${r.ownerName}` : ''}</div></div>
                {mcP.managed ? <Button size="sm" onClick={() => mcP.open(r.productId, r.name)}>📣 Кампанит</Button> : <Button size="sm" variant="primary" onClick={() => void off(r)}>Бүүст унтраах</Button>}
              </div>
              <p className="[overflow-wrap:anywhere] text-[13.5px] font-semibold text-bad-ink">{good ? `${good} пэйж хангасан, ` : ''}{bad.map((x) => `${x.name} (2 хоногт ${x.total})`).join(', ')} хангахгүй байна — шалгана уу</p>
              <div className="overflow-x-auto"><table className="w-full min-w-[360px] text-[13px]">
                <thead><tr className="text-[12px] text-muted"><th className="py-1 text-left">Пэйж</th><th className="px-2 text-right">{md(r.days[0])}</th><th className="px-2 text-right">{md(r.days[1])}</th><th className="px-2 text-right">2 хоног</th><th className="px-2 text-right">Босго</th></tr></thead>
                <tbody>{r.pages.map((x) => <tr key={x.pageId} className={clsx('border-t border-line', x.short && 'bg-bad-soft text-bad-ink')}><td className="max-w-[220px] py-1 [overflow-wrap:anywhere]">{x.short ? '🔴 ' : '✅ '}{x.name}</td><td className="px-2 text-right">{x.d2}</td><td className="px-2 text-right">{x.d1}</td><td className="px-2 text-right font-bold">{x.total}</td><td className="px-2 text-right text-muted">{r.dollar}</td></tr>)}</tbody>
              </table></div>
            </div>); })}
          <p className="text-[12px] text-muted">Оператор пэйжийг андуурч сонгох тохиолдол байдаг тул тоо бага зэрэг зөрж болно. Энэ нь зөвхөн анхааруулга — унтраах эсэхээ өөрөө шийднэ.</p>
        </div>
      ) : <p className="p-4 text-center text-muted">Гаралтаа хангаагүй пэйж алга 👍</p>) : <p className="text-muted">Ачаалж байна…</p>}
    </Modal>
  );
}

function AlertChip({ r, onOpen }: { r: Row; onOpen: () => void }) {
  const a = r.alertInfo;
  if (!a) return null;
  const watched = !!a.watchedUntil;
  return (
    <button type="button" data-alert-chip onClick={onOpen} title={a.reasons.join(' / ')}
      className={clsx('inline-flex h-8 w-8 items-center justify-center rounded-full text-[13px] font-bold', watched ? 'bg-surface2 text-muted' : a.level === 'RED' ? 'animate-pulse bg-bad text-white' : 'bg-warn-soft text-warn')}>
      {watched ? '👁' : a.level === 'RED' ? '🔴' : '🟠'}
    </button>
  );
}

function AlertDialog({ row, onClose, post }: { row: Row; onClose: () => void; post: (j: Record<string, unknown>, m?: string) => Promise<unknown> }) {
  const a = row.alertInfo!;
  const mcA = useContext(MetaCtx);
  const off = async () => { if (confirm(`«${row.name}»-ийн бүүстийг унтраах уу? (Бүүст = 0)`)) { await post({ action: 'boost', productId: row.id, zones: 0 }, `«${row.name}» бүүст унтарлаа`); onClose(); } };
  const watch = async () => { await post({ action: 'watch', productId: row.id }, `«${row.name}» 1 өдөр ажиглана`); onClose(); };
  return (
    <Modal open onClose={onClose} title={`${a.level === 'RED' ? '🔴 Алдагдалтай бүүст' : '🟠 Анхааруулга'} · ${row.name}`} subtitle={`${row.code} · ${row.zones} бүүст × $${row.dollar}${row.ownerName ? ` · ${row.ownerName}` : ''}`}
      footer={<><Button onClick={onClose}>Хаах</Button>{!a.watchedUntil ? <Button onClick={() => void watch()}>1 өдөр ажиглах</Button> : null}{row.zones > 0 && !mcA.managed ? <Button variant="primary" onClick={() => void off()}>Бүүст унтраах</Button> : null}</>}>
      <div className="flex flex-col gap-2">
        {a.reasons.map((x, i) => <p key={i} className={clsx('[overflow-wrap:anywhere] text-[14px] font-semibold', a.level === 'RED' ? 'text-bad-ink' : 'text-warn')}>{x}</p>)}
        <div className="rounded-xl bg-surface2 p-3 text-[13px]">
          <b>Пэйжээр</b>
          {a.pages.length ? a.pages.map((p) => <div key={p.name} className="flex justify-between gap-2"><span className="min-w-0 [overflow-wrap:anywhere]">{p.name}</span><b className="shrink-0">{p.n}</b></div>) : <div className="text-muted">Захиалга алга</div>}
        </div>
        <p className="text-[13px] text-muted">Сүүлийн 7 хоног: {row.daily.join(' · ')} (өнөөдрөөс)</p>
        {a.watchedUntil ? <p className="text-[13px] text-muted">👁 {a.watchedBy} ажиглаж байна — {ubDateTime(a.watchedUntil)} хүртэл</p> : null}
      </div>
    </Modal>
  );
}

interface MetaRow { id: string; name: string; ad: number; account: string; reason: string | null; active: boolean; dollar: number | null; note: string | null; manual: boolean; linkedByName: string | null; seenAt: string; product: { id: number; code: string; name: string; stopped: boolean } | null; alsoIn?: number[] }
const noteText = (n: string | null) => {
  if (!n) return '';
  if (n === 'nocode') return 'Нэрийн төгсгөлд код алга';
  const [k, code, cnt] = n.split(':');
  return k === 'ambiguous' ? `${code} — ${cnt} бараа таарч байна` : `${code} кодтой бараа ERP-д алга`;
};
/** #230: Meta-гийн кампанит-ууд — танигдаагүйг гараар холбох, барааны кампанит-ууд ($ тус бүрээр) */
function MetaDialog({ init, onClose, onChanged }: { init: MetaInit; onClose: () => void; onChanged: () => void }) {
  const [tab, setTab] = useState(init.tab);
  const [account, setAccount] = useState(init.tab !== 'product' ? init.account ?? null : null);
  const [q, setQ] = useState(''); const [qd, setQd] = useState(''); const [page, setPage] = useState(1);
  const [d, setD] = useState<{ rows: MetaRow[]; total: number; page: number; pages: number; unknown: number; skipped: number } | null>(null);
  const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  const [pick, setPick] = useState<MetaRow | null>(null);
  useEffect(() => { const t = setTimeout(() => setQd(q), 300); return () => clearTimeout(t); }, [q]);
  const productId = init.tab === 'product' ? init.productId : null;
  const load = useCallback(async () => {
    try {
      const sp = new URLSearchParams({ view: 'campaigns', tab, q: qd, page: String(page), ...(productId && tab === 'product' ? { productId: String(productId) } : {}), ...(account && tab !== 'product' ? { account: account.id } : {}) });
      setD(await api<NonNullable<typeof d>>(`/api/meta-ads?${sp}`)); setErr(null);
    } catch (e) { setErr(msg(e)); }
  }, [tab, qd, page, productId, account]);
  useEffect(() => { void load(); }, [load]);
  const link = async (c: MetaRow, pid: number | null) => {
    try { await api('/api/meta-ads', { method: 'POST', json: { action: 'link', campaignId: c.id, productId: pid } }); setOk(pid ? 'Холбогдлоо — бүүст шинэчлэгдлээ' : 'Гараар холбосныг арилгалаа'); setPick(null); await load(); onChanged(); }
    catch (e) { setErr(msg(e)); }
  };
  const rows = d?.rows ?? [];
  const act = rows.filter((r) => r.active);
  const total = act.reduce((s, r) => s + (r.dollar ?? 0), 0);
  return (
    <Modal open onClose={onClose} size="xl" title={init.tab === 'product' && tab === 'product' ? `📣 Meta кампанит · ${init.name}` : `📣 Meta кампанит${account ? ` · ${account.name}` : ''}`}
      subtitle={tab === 'product' ? (act.length ? `${act.length} бүүст · ${act.map((r) => (r.dollar === null ? '$?' : `$${r.dollar}`)).join(' + ')} = $${Math.round(total * 100) / 100}/өдөр` : 'Одоо Active кампанит алга')
        : tab === 'skipped' ? 'Meta дээр асаалттай ч Ads Manager-ийн «Active» биш тул бүүстэд тоологдоогүй — шалтгаан нь доор'
        : 'Нэрийн төгсгөлийн кодоор танина (жишээ «… sushi maker 0260»). Танигдаагүйг нэг удаа холбоход дараа нь өөрөө.'}
      footer={<Button onClick={onClose}>Хаах</Button>}>
      <div data-meta-dialog className="flex min-w-0 flex-col gap-3">
        {err ? <Notice>{err}</Notice> : null}{ok ? <Notice tone="ok">{ok}</Notice> : null}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1 overflow-x-auto rounded-xl bg-surface2 p-1">
            {([...(init.tab === 'product' ? [['product', 'Энэ бараа']] : []), ['unknown', `❓ Танигдаагүй${d ? ` (${d.unknown})` : ''}`], ['active', 'Бүх Active'], ['skipped', `⏸ Тоологдоогүй${d ? ` (${d.skipped})` : ''}`]] as [typeof tab, string][]).map(([k, l]) => (
              <button key={k} type="button" onClick={() => { setTab(k); setPage(1); }} className={clsx('shrink-0 rounded-lg px-3 py-1.5 text-[13px] font-semibold', tab === k ? 'bg-surface text-ink shadow-sm' : 'text-muted')}>{l}</button>
            ))}
          </div>
          {account && tab !== 'product' ? <button type="button" data-meta-acc-clear onClick={() => { setAccount(null); setPage(1); }} className="min-w-0 rounded-full border border-line bg-surface px-3 py-1 text-[12.5px] font-semibold [overflow-wrap:anywhere]">{account.name} ✕</button> : null}
          {tab !== 'product' ? <input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Кампанит хайх" aria-label="Кампанит хайх" className={clsx(inputCls, 'w-full sm:w-[220px]')} /> : null}
        </div>
        {tab === 'product' && productId ? <ProductSpend productId={productId} /> : null}
        {!d ? <p className="text-muted">Ачаалж байна…</p> : rows.length === 0 ? <p className="text-muted">{tab === 'unknown' ? 'Танигдаагүй кампанит алга ✓' : tab === 'skipped' ? 'Тоологдоогүй кампанит алга ✓' : 'Кампанит алга'}</p> : (
          <div className="flex min-w-0 flex-col divide-y divide-line rounded-xl border border-line">
            {rows.map((c) => (
              <div key={c.id} data-meta-campaign={c.id} className="flex min-w-0 flex-col gap-1.5 p-2.5 text-[13px]">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="[overflow-wrap:anywhere] font-semibold">{c.name}</div>
                    <div className="[overflow-wrap:anywhere] text-[12px] text-muted">{c.account} · {c.active ? <b className="text-ok-ink">Active</b> : <span className="font-semibold text-warn">{c.reason ?? 'Унтарсан'}</span>}{c.active ? ` · ${c.dollar === null ? 'төсөв тодорхойгүй' : `$${c.dollar}/өдөр`}` : ''}</div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1.5">
                    <Button size="sm" data-meta-pick onClick={() => setPick(pick?.id === c.id ? null : c)}>{c.product ? 'Өөр бараа' : '🔗 Бараа сонгох'}</Button>
                    {c.manual ? <Button size="sm" variant="ghost" onClick={() => void link(c, null)}>Салгах</Button> : null}
                  </div>
                </div>
                {c.product ? <div className="[overflow-wrap:anywhere] text-[12.5px]">→ <b>{c.product.code}</b> {c.product.name}{c.manual ? <span className="text-muted"> · гараар ({c.linkedByName ?? ''})</span> : null}{c.product.stopped ? <span className="font-semibold text-bad-ink"> · ⚠ Зогсоосон бараанд бүүст асаалттай</span> : null}</div>
                  : <div className="[overflow-wrap:anywhere] text-[12.5px] font-semibold text-warn">❓ {noteText(c.note)}</div>}
                {c.alsoIn?.length ? <div data-also-in className="text-[12px] font-semibold text-warn">⚠ {c.alsoIn.map((a) => `AD${a}`).join(', ')} дээр бас бүүст бий (давхар AD)</div> : null}
                {pick?.id === c.id ? <ProductPicker onPick={(pid) => void link(c, pid)} /> : null}
              </div>
            ))}
          </div>
        )}
        {d && d.pages > 1 ? (
          <div className="flex items-center justify-center gap-2 text-[13px]">
            <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button><span>{d.page} / {d.pages} · {d.total}</span><Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
/** #231: нэг барааны сүүлийн 14 хоногийн төсөв / зарцуулсан / захиалга (удирдлага эсвэл хариуцагч) */
function ProductSpend({ productId }: { productId: number }) {
  const [d, setD] = useState<{ allowed: boolean; days: { day: string; today: boolean; spend: number; budget: number | null; orders: number; target: number; chats: number; per5: number | null; conv: number | null }[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof d>>(`/api/meta-ads?view=productSpend&productId=${productId}`).then(setD).catch(() => null); }, [productId]);
  if (!d || !d.allowed || !d.days.some((x) => x.spend > 0 || x.budget !== null)) return null;
  return (
    <div data-product-spend className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full min-w-[520px] text-[12.5px]">
        <thead><tr className="bg-surface2 text-[11.5px] text-muted"><th className="px-2 py-1 text-left">Өдөр</th><th className="px-2 text-right">Төсөв</th><th className="px-2 text-right">Зарцуулсан</th><th className="px-2 text-right">Чат</th><th className="px-2 text-right" title="$5 зарцуулахад хэдэн чат">$5-д чат</th><th className="px-2 text-right">Захиалга / зорилт</th></tr></thead>
        <tbody>{d.days.map((x) => { const g = goalOf(x.orders, x.target); return (
          <tr key={x.day} className="border-t border-line"><td className="px-2 py-1">{x.today ? 'Өнөөдөр (одоогоор)' : x.day}</td><td className="px-2 text-right">{usd(x.budget)}</td><td className="px-2 text-right font-semibold">{usd(x.spend)}{pct(x.spend, x.budget)}</td>
            <td className="px-2 text-right" title={x.conv !== null ? `чатын ${x.conv}% нь захиалга болсон` : undefined}>{x.chats}</td><td className="px-2 text-right font-semibold">{x.per5 ?? '—'}</td>
            <td className={clsx('px-2 text-right font-bold', g && STATUS[g].cls)}>{x.target ? `${g ? `${STATUS[g].icon} ` : ''}${x.orders}/${x.target}` : x.orders}</td></tr>); })}</tbody>
      </table>
    </div>
  );
}

interface SpendData {
  day: string; days: string[]; today: string; isToday: boolean; lead: boolean; total: number; page: number; pages: number; spendAt: string | null; spendError: string | null;
  rows: { productId: number; code: string; name: string; campaigns: number; spend: number; budget: number | null; orders: number; target: number; chats: number; per5: number | null; conv: number | null }[];
  totals: null | { spend: number; budget: number | null; unknownSpend: number; chats: number; per5: number | null; accounts: { id: string; ad: number; name: string; spend: number; budget: number | null; chats: number; per5: number | null }[] };
  tzWarn: { ad: number; timezone: string }[];
}
/** #231 (эзэн): өдрийн бодит зарцуулалт — нийт, ad account-аар, бараагаар (зорилт = зарцуулсан $) */
function SpendDialog({ day: day0, onClose }: { day: string; onClose: () => void }) {
  const [day, setDay] = useState(day0); const [q, setQ] = useState(''); const [qd, setQd] = useState(''); const [page, setPage] = useState(1);
  const [d, setD] = useState<SpendData | null>(null); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { const t = setTimeout(() => setQd(q), 300); return () => clearTimeout(t); }, [q]);
  useEffect(() => {
    let on = true;
    void api<SpendData>(`/api/meta-ads?${new URLSearchParams({ view: 'spend', day, q: qd, page: String(page) })}`).then((r) => { if (on) { setD(r); setErr(null); } }).catch((e) => setErr(msg(e)));
    return () => { on = false; };
  }, [day, qd, page]);
  const cur = d?.day ?? day; const idx = d ? d.days.indexOf(cur) : -1;
  const pick = (x: string) => { setDay(x); setPage(1); };
  return (
    <Modal open onClose={onClose} size="xl" title="💵 Бодит зарцуулалт (Meta)" subtitle="Зорилт = зарцуулсан $ (1 захиалга = $1) · зардал = зарцуулсан $ × ханш · 💬 чат = зараас эхэлсэн чат (Ads Manager-тай адил) · өдөр нь ad account-ын цагаар" footer={<Button onClick={onClose}>Хаах</Button>}>
      <div data-spend-dialog className="flex min-w-0 flex-col gap-3">
        {err ? <Notice>{err}</Notice> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" aria-label="Өмнөх өдөр" disabled={!d || idx >= d.days.length - 1} onClick={() => d && pick(d.days[idx + 1]!)}>‹</Button>
          <select value={cur} onChange={(e) => pick(e.target.value)} className={inputCls} aria-label="Өдөр" data-spend-day>
            {(d?.days ?? [cur]).map((x) => <option key={x} value={x}>{x === d?.today ? `${x} · өнөөдөр (одоогоор)` : x}</option>)}
          </select>
          <Button size="sm" aria-label="Дараах өдөр" disabled={!d || idx <= 0} onClick={() => d && pick(d.days[idx - 1]!)}>›</Button>
          <input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Код, нэр" aria-label="Бараа хайх" className={clsx(inputCls, 'w-full sm:w-[200px]')} />
        </div>
        {d?.isToday ? <Notice tone="warn">Өнөөдөр дуусаагүй — дүн одоогоор (15 минут тутам шинэчлэгдэнэ)</Notice> : null}
        {d?.spendError ? <Notice tone="warn">⚠ {d.spendError}</Notice> : null}
        {d?.tzWarn.length ? <Notice tone="warn">{d.tzWarn.map((t) => `AD${t.ad}`).join(', ')} — цагийн бүс {[...new Set(d.tzWarn.map((t) => t.timezone))].join(', ')} (Улаанбаатар биш) — өдөр нь хэдэн цагаар зөрнө</Notice> : null}
        {d?.totals ? (
          <div data-spend-totals className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-surface2 p-3 text-[13.5px]">
            <div className="[overflow-wrap:anywhere]">Нийт: {d.totals.budget !== null ? <>төсөв <b>{usd(d.totals.budget)}</b> · </> : <span className="text-muted">төсөв — (нөхөж уншсан өдөр) · </span>}зарцуулсан <b>{usd(d.totals.spend)}</b>{pct(d.totals.spend, d.totals.budget)} · <b>{chatTxt(d.totals.chats, d.totals.per5)}</b>{d.totals.unknownSpend > 0 ? <span className="text-warn"> · ❓ танигдаагүй кампанит {usd(d.totals.unknownSpend)}</span> : null}</div>
            <div className="flex min-w-0 flex-wrap gap-1.5">
              {d.totals.accounts.map((a) => <span key={a.id} data-spend-acc={a.ad} className="min-w-0 max-w-full rounded-full border border-line bg-surface px-2.5 py-0.5 text-[12.5px] [overflow-wrap:anywhere]">{a.name}: <b>{usd(a.spend)}</b>{a.budget !== null ? <span className="text-muted"> / {usd(a.budget)}</span> : null}<span className="text-muted"> · {chatTxt(a.chats, a.per5)}</span></span>)}
            </div>
          </div>
        ) : null}
        {!d ? <p className="text-muted">Ачаалж байна…</p> : d.rows.length === 0 ? <p className="text-muted">{d.lead ? 'Энэ өдөр зарцуулалт алга' : 'Таны хариуцсан бараанд энэ өдөр зарцуулалт алга'}</p> : (
          <div className="flex min-w-0 flex-col divide-y divide-line rounded-xl border border-line">
            {d.rows.map((r) => { const g = goalOf(r.orders, r.target); return (
              <div key={r.productId} data-spend-row={r.productId} className="flex min-w-0 flex-col gap-1 p-2.5 text-[13px] sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="min-w-0 sm:flex-1 [overflow-wrap:anywhere]"><b>{r.code}</b> {r.name} <span className="text-[12px] text-muted">· {r.campaigns} кампанит</span></div>
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums sm:shrink-0">
                  <span className="text-muted">төсөв {usd(r.budget)}</span>
                  <span>зарцуулсан <b>{usd(r.spend)}</b>{pct(r.spend, r.budget)}</span>
                  <span data-spend-chats title={r.conv !== null ? `чатын ${r.conv}% нь захиалга болсон` : undefined}>{chatTxt(r.chats, r.per5)}{r.conv !== null ? <span className="text-muted"> · {r.conv}% захиалга</span> : null}</span>
                  <span className={clsx('font-bold', g && STATUS[g].cls)} title="Захиалга / зорилт (зарцуулсан $)">{g ? `${STATUS[g].icon} ` : ''}{r.orders}/{r.target}</span>
                </div>
              </div>); })}
          </div>
        )}
        {d && d.pages > 1 ? (
          <div className="flex items-center justify-center gap-2 text-[13px]">
            <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button><span>{d.page} / {d.pages} · {d.total}</span><Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

interface MevalRow {
  key: string; userId: string | null; name: string; unmapped: boolean; created: number; survived: number; pending: number; active: number; off: number; dup: number;
  survivedPct: number | null; spend: number; orders: number; perOrder: number | null; boosts: number; goalMet: number; chats: number; per5: number | null;
  daily: { day: string; created: number; survived: number; spend: number; orders: number; chats: number; per5: number | null }[];
}
/** #232 (эзэн): маркетингийн ажилтан тус бүрийн үнэлгээ — кампанит-ын нэрний эхний үгээр (товчлол). Цалинд нөлөөлөхгүй. */
function MarketerEvalDialog({ onClose }: { onClose: () => void }) {
  const today = ubToday();
  const monthStart = `${today.slice(0, 8)}01`;
  const prevMonthEnd = shiftDay(monthStart, -1); const prevMonthStart = `${prevMonthEnd.slice(0, 8)}01`;
  const presets: [string, string, string][] = [['Өнөөдөр', today, today], ['Өчигдөр', shiftDay(today, -1), shiftDay(today, -1)], ['7 хоног', shiftDay(today, -6), today], ['Энэ сар', monthStart, today], ['Өмнөх сар', prevMonthStart, prevMonthEnd]];
  const [tab, setTab] = useState<'eval' | 'tags'>('eval');
  const [from, setFrom] = useState(shiftDay(today, -6)); const [to, setTo] = useState(today);
  const [d, setD] = useState<{ from: string; to: string; lead: boolean; rows: MevalRow[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setD(await api(`/api/meta-ads?${new URLSearchParams({ view: 'eval', from, to })}`)); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [from, to]);
  useEffect(() => { if (tab === 'eval') void load(); }, [load, tab]);
  return (
    <Modal open onClose={onClose} size="xl" title="👥 Ажилтны үнэлгээ (Meta)" subtitle="Кампанит-ын нэрний эхний үгээр (товчлол, том/жижиг үсэг ялгахгүй) · «маргааш нь тогтсон» = дараа өдөр нь мөнгө зарцуулсан · цалинд нөлөөлөхгүй" footer={<Button onClick={onClose}>Хаах</Button>}>
      <div data-meval-dialog className="flex min-w-0 flex-col gap-3">
        {err ? <Notice>{err}</Notice> : null}
        <div className="flex gap-1 self-start rounded-xl bg-surface2 p-1">
          {([['eval', 'Үнэлгээ'], ['tags', '⚙ Товчлол']] as const).map(([k, l]) => <button key={k} type="button" data-meval-tab={k} onClick={() => setTab(k)} className={clsx('rounded-lg px-3 py-1.5 text-[13px] font-semibold', tab === k ? 'bg-surface text-ink shadow-sm' : 'text-muted')}>{l}</button>)}
        </div>
        {tab === 'tags' ? <TagsEditor /> : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {presets.map(([l, f, t]) => <button key={l} type="button" onClick={() => { setFrom(f); setTo(t); }} className={clsx('rounded-full border px-3 py-1 text-[12.5px] font-semibold', from === f && to === t ? 'border-ink bg-ink text-surface' : 'border-line bg-surface')}>{l}</button>)}
              <input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} className={inputCls} aria-label="Эхлэх өдөр" />
              <input type="date" value={to} min={from} max={today} onChange={(e) => e.target.value && setTo(e.target.value)} className={inputCls} aria-label="Дуусах өдөр" />
            </div>
            {d && d.to === to && d.from > from ? <p className="text-[12px] text-muted">Хугацаа 62 хоног хүртэл — {d.from} – {d.to}</p> : null}
            {!d ? <p className="text-muted">Ачаалж байна…</p> : d.rows.length === 0 ? <p className="text-muted">Энэ хугацаанд бүүст алга</p> : (
              <div className="flex min-w-0 flex-col gap-2">
                {d.rows.map((r) => (
                  <div key={r.key} data-meval-row={r.key} className={clsx('min-w-0 rounded-xl border p-3 text-[13px]', r.unmapped ? 'border-warn/40 bg-warn-soft/40' : 'border-line')}>
                    <button type="button" onClick={() => setOpenKey(openKey === r.key ? null : r.key)} className="flex w-full min-w-0 flex-col gap-1.5 text-left">
                      <div className="flex min-w-0 items-start justify-between gap-2"><b className="min-w-0 text-[14px] [overflow-wrap:anywhere]">{r.name}</b><span className="shrink-0 text-[12px] text-accent">{openKey === r.key ? '▾ нуух' : '▸ дэлгэрэнгүй'}</span></div>
                      <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 tabular-nums">
                        <span>Хийсэн <b>{r.created}</b></span>
                        <span title="Үүссэний дараа өдөр нь мөнгө зарцуулсан">Маргааш нь тогтсон <b className="text-ok-ink">{r.survived}</b>{r.survivedPct !== null ? ` (${r.survivedPct}%)` : ''}{r.pending ? <span className="text-muted"> · {r.pending} хүлээгдэж буй</span> : null}</span>
                        <span>Одоо Active <b>{r.active}</b></span><span>Унтарсан <b>{r.off}</b></span>
                        {r.dup ? <span className="text-warn">давхар AD <b>{r.dup}</b></span> : null}
                      </div>
                      <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 tabular-nums">
                        <span>Зарцуулсан <b>{usd(r.spend)}</b></span><span data-meval-chats>Чат <b>{r.chats}</b>{r.per5 !== null ? <> · $5-д <b>{r.per5}</b></> : null}</span><span>Захиалга <b>{r.orders}</b></span><span>1 захиалга <b>{usd(r.perOrder)}</b></span>
                        <span title="Захиалга ≥ зарцуулсан $">Зорилт хангасан <b>{r.goalMet}</b>/{r.boosts} бүүст</span>
                      </div>
                    </button>
                    {openKey === r.key ? <MevalDetail row={r} from={d.from} to={d.to} /> : null}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
function MevalDetail({ row, from, to }: { row: MevalRow; from: string; to: string }) {
  const [page, setPage] = useState(1);
  const [d, setD] = useState<{ total: number; page: number; pages: number; rows: { id: string; name: string; ad: number; account: string; created: string; isNew: boolean; active: boolean; survived: boolean | null; spend: number; orders: number; target: number; chats: number; per5: number | null; alsoIn: number[]; product: { code: string; name: string } | null }[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof d>>(`/api/meta-ads?${new URLSearchParams({ view: 'evalCampaigns', key: row.key, from, to, page: String(page) })}`).then(setD).catch(() => null); }, [row.key, from, to, page]);
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2 border-t border-line pt-2">
      {row.daily.length ? (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[500px] text-[12.5px]">
            <thead><tr className="bg-surface2 text-[11.5px] text-muted"><th className="px-2 py-1 text-left">Өдөр</th><th className="px-2 text-right">Хийсэн</th><th className="px-2 text-right">Маргааш нь тогтсон</th><th className="px-2 text-right">Зарцуулсан</th><th className="px-2 text-right">Чат</th><th className="px-2 text-right">$5-д чат</th><th className="px-2 text-right">Захиалга</th></tr></thead>
            <tbody>{row.daily.map((x) => <tr key={x.day} className="border-t border-line"><td className="px-2 py-1">{x.day}</td><td className="px-2 text-right">{x.created}</td><td className="px-2 text-right">{x.created ? (x.day >= ubToday() ? 'хүлээгдэж буй' : x.survived) : '—'}</td><td className="px-2 text-right">{usd(x.spend)}</td><td className="px-2 text-right">{x.chats}</td><td className="px-2 text-right">{x.per5 ?? '—'}</td><td className="px-2 text-right">{x.orders}</td></tr>)}</tbody>
          </table>
        </div>) : null}
      {!d ? <p className="text-muted">Ачаалж байна…</p> : (
        <div className="flex min-w-0 flex-col divide-y divide-line rounded-lg border border-line">
          {d.rows.map((c) => (
            <div key={c.id} data-meval-campaign={c.id} className="flex min-w-0 flex-col gap-0.5 p-2 text-[12.5px]">
              <div className="[overflow-wrap:anywhere] font-semibold">{c.name}</div>
              <div className="[overflow-wrap:anywhere] text-muted">{c.account} · үүссэн {c.created}{c.isNew ? '' : ' (өмнө)'} · {c.active ? <b className="text-ok-ink">Active</b> : 'унтарсан'}{c.survived === null ? '' : c.survived ? ' · маргааш нь тогтсон ✓' : ' · маргааш нь зарцуулаагүй'}{c.product ? ` · ${c.product.code}` : ''}</div>
              <div className="tabular-nums">зарцуулсан <b>{usd(c.spend)}</b> · {chatTxt(c.chats, c.per5)} · захиалга {c.orders}{c.target ? `/${c.target}` : ''}</div>
              {c.alsoIn.length ? <div className="font-semibold text-warn">⚠ {c.alsoIn.map((a) => `AD${a}`).join(', ')} дээр бас бүүст бий (давхар AD)</div> : null}
            </div>
          ))}
          {d.rows.length === 0 ? <p className="p-2 text-muted">Кампанит алга</p> : null}
        </div>
      )}
      {d && d.pages > 1 ? <div className="flex items-center justify-center gap-2 text-[13px]"><Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button><span>{d.page} / {d.pages} · {d.total}</span><Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button></div> : null}
    </div>
  );
}
/** Товчлол → ажилтан (Супер админ, Ахлах маркетинг засна) */
function TagsEditor() {
  const [d, setD] = useState<{ canEdit: boolean; tags: { tag: string; userId: string }[]; users: { id: string; name: string }[]; unmapped: { tag: string; campaigns: number }[] } | null>(null);
  const [list, setList] = useState<{ tag: string; userId: string }[]>([]);
  const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  const load = useCallback(async () => { try { const r = await api<NonNullable<typeof d>>('/api/meta-ads?view=tags'); setD(r); setList(r.tags); } catch (e) { setErr(msg(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const save = async () => {
    try { const r = await api<NonNullable<typeof d>>('/api/meta-ads', { method: 'POST', json: { action: 'tags', tags: list.filter((x) => x.tag.trim()) } }); setD(r); setList(r.tags); setOk('Хадгалагдлаа'); setErr(null); }
    catch (e) { setErr(msg(e)); setOk(null); }
  };
  if (!d) return <p className="text-muted">Ачаалж байна…</p>;
  const ro = !d.canEdit;
  return (
    <div data-tags-editor className="flex min-w-0 flex-col gap-3">
      {err ? <Notice>{err}</Notice> : null}{ok ? <Notice tone="ok">{ok}</Notice> : null}
      <p className="text-[12.5px] text-muted">Кампанит-ын нэрний эхний үг: «DAV - гутлын үдээс 0124» → dav. Нэг ажилтанд хэд хэдэн товчлол байж болно.{ro ? ' Супер админ, Ахлах маркетинг засна.' : ''}</p>
      <div className="flex min-w-0 flex-col gap-2">
        {list.map((x, i) => (
          <div key={i} data-tag-row className="flex min-w-0 flex-wrap items-center gap-2">
            <input value={x.tag} disabled={ro} onChange={(e) => setList(list.map((y, j) => (j === i ? { ...y, tag: e.target.value.toLowerCase().replace(/\s/g, '').slice(0, 20) } : y)))} placeholder="товчлол" aria-label="Товчлол" className={clsx(inputCls, 'w-[120px]')} />
            <span className="text-muted">→</span>
            <select value={x.userId} disabled={ro} onChange={(e) => setList(list.map((y, j) => (j === i ? { ...y, userId: e.target.value } : y)))} aria-label="Ажилтан" className={clsx(inputCls, 'min-w-0 flex-1 sm:max-w-[260px]')}>
              <option value="">— Ажилтан —</option>{d.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            {!ro ? <Button size="sm" variant="ghost" aria-label="Устгах" onClick={() => setList(list.filter((_, j) => j !== i))}>✕</Button> : null}
          </div>
        ))}
        {!ro ? <div className="flex flex-wrap gap-2"><Button size="sm" onClick={() => setList([...list, { tag: '', userId: '' }])}>+ Товчлол нэмэх</Button><Button size="sm" variant="primary" data-tags-save onClick={() => void save()}>Хадгалах</Button></div> : null}
      </div>
      {d.unmapped.length ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-warn-soft/50 p-3">
          <b className="text-[13px]">❓ Ажилтан оноогоогүй товчлол (сүүлийн 30 хоног)</b>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {d.unmapped.map((u) => <button key={u.tag} type="button" disabled={ro || list.some((x) => x.tag === u.tag)} data-unmapped-tag={u.tag} onClick={() => setList([...list, { tag: u.tag, userId: '' }])} className="min-w-0 max-w-full rounded-full border border-line bg-surface px-2.5 py-0.5 text-[12.5px] [overflow-wrap:anywhere] disabled:opacity-60">{u.tag} · {u.campaigns}{!ro ? ' ＋' : ''}</button>)}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ProductPicker({ onPick }: { onPick: (productId: number) => void }) {
  const [q, setQ] = useState(''); const [hits, setHits] = useState<{ id: number; code: string; name: string }[]>([]);
  useEffect(() => {
    const s = q.trim(); if (s.length < 2) { setHits([]); return; }
    let on = true;
    const t = setTimeout(() => { void api<{ rows: { id: number; code: string; name: string }[] }>(`/api/goods-outflow?view=table&q=${encodeURIComponent(s)}`).then((r) => { if (on) setHits(r.rows.slice(0, 8)); }).catch(() => null); }, 250);
    return () => { on = false; clearTimeout(t); };
  }, [q]);
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl bg-surface2 p-2">
      <input data-autofocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Барааны код, нэр (2+ үсэг)" aria-label="Бараа хайх" data-meta-search className={inputCls} />
      {hits.map((h) => <button key={h.id} type="button" data-meta-hit={h.id} onClick={() => onPick(h.id)} className="min-w-0 rounded-lg px-2 py-1.5 text-left text-[13px] [overflow-wrap:anywhere] hover:bg-surface"><b>{h.code}</b> {h.name}</button>)}
    </div>
  );
}

function BoostCell({ row, field, post }: { row: Row; field: 'dollar' | 'zones' | 'adNumber'; post: (j: Record<string, unknown>, m?: string) => Promise<unknown> }) {
  const init = field === 'adNumber' ? (row.adNumber === null ? '' : String(row.adNumber)) : String(row[field]);
  const [v, setV] = useState(init);
  useEffect(() => setV(init), [init]);
  const label = field === 'dollar' ? '$' : field === 'zones' ? 'Бүүст' : 'AD';
  const mc = useContext(MetaCtx);
  if (mc.managed) {
    const shown = field === 'dollar' ? (row.zones > 0 ? `$${dayTotal(row)}` : '—') : field === 'zones' ? String(row.zones) : row.adNumber === null ? '—' : String(row.adNumber);
    return (
      <td className="bg-surface2 group-hover:bg-lane px-0.5 py-1 text-center">
        <button type="button" data-meta-cell={field} aria-label={`${row.name} ${label} (Meta)`} title="Meta-гаас автоматаар — дарж кампанит-уудыг харах" onClick={() => mc.open(row.id, row.name)}
          className={clsx('h-8 min-w-10 rounded-md border border-dashed border-line px-1 text-center text-[13px] tabular-nums hover:bg-surface', field === 'zones' && row.zones > 0 && 'border-accent font-bold text-accent')}>{shown}</button>
        {field === 'adNumber' ? <DupMark ads={mc.dup[String(row.id)]} /> : null}
      </td>
    );
  }
  return (
    <td className="bg-surface2 group-hover:bg-lane px-0.5 py-1 text-center">
      <input value={v} inputMode="numeric" aria-label={`${row.name} ${label}`} onChange={(e) => setV(digits(e.target.value))}
        onBlur={() => { if (v !== init && !(field !== 'adNumber' && v === '')) void post({ action: 'boost', productId: row.id, [field]: v === '' ? null : Number(v) }, field === 'zones' ? (Number(v) > 0 ? `«${row.name}» бүүст ${v} — ажиглалт эхэллээ` : `«${row.name}» бүүст унтарлаа`) : undefined); }}
        className={clsx('h-8 w-10 rounded-md border border-line bg-surface text-center text-[13px]', field === 'zones' && row.zones > 0 && 'border-accent font-bold text-accent')} />
    </td>
  );
}

function HoverCard({ id, x, y, variantId, label }: { id: number; x: number; y: number; variantId?: number; label?: string }) {
  const [d, setD] = useState<{ days: string[]; pages: { name: string; days: number[]; total: number }[]; stock: { total: number; available: number; driver: number } } | null>(null);
  useEffect(() => { let on = true; const t = setTimeout(() => { void api<NonNullable<typeof d>>(`/api/goods-outflow?view=pages&id=${id}${variantId ? `&variantId=${variantId}` : ''}`).then((r) => { if (on) setD(r); }).catch(() => null); }, 250); return () => { on = false; clearTimeout(t); }; }, [id, variantId]);
  if (!d) return null;
  return (
    <div className="pointer-events-none fixed z-50 w-[300px] max-w-[90vw] rounded-xl border border-line bg-surface p-3 text-[12.5px] shadow-lg" style={{ left: Math.min(x + 16, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 320), top: y + 12 }}>
      <b>{label ? <>{label} · </> : null}Пэйжээр (3 хоног: {d.days.map(md).join(' · ')})</b>
      {d.pages.slice(0, 10).map((p) => <div key={p.name} className="flex justify-between gap-2"><span className="min-w-0 [overflow-wrap:anywhere]">{p.name}</span><span className="shrink-0 font-semibold">{p.days.join(' · ')}</span></div>)}
      {d.pages.length > 10 ? <div className="text-muted">+{d.pages.length - 10} илүү</div> : null}
      {d.pages.length === 0 ? <div className="text-muted">Захиалга алга</div> : null}
      <div className="mt-1 border-t border-line pt-1 text-muted">Агуулахад {d.stock.total} · захиалгад {d.stock.total - d.stock.available} · боломжтой <b className="text-ink">{d.stock.available}</b> · жолоочид {d.stock.driver}</div>
    </div>
  );
}

function EditDialog({ row, lead, owners, onClose, post }: { row: Row; lead: boolean; owners: { id: string; name: string }[]; onClose: () => void; post: (j: Record<string, unknown>, m?: string) => Promise<unknown> }) {
  const [note, setNote] = useState(row.note); const [own, setOwn] = useState(row.ownerId ?? '');
  const save = async () => {
    if (note !== row.note) await post({ action: 'note', productId: row.id, note });
    if (lead && own !== (row.ownerId ?? '')) await post({ action: 'owner', productIds: [row.id], userId: own || null });
    onClose();
  };
  return (
    <Modal open onClose={onClose} title={`Гарцын мэдээлэл · ${row.name}`} subtitle={row.doneAt ? `✓ Хийсэн · ${row.doneByName ?? ''} · ${ubDateTime(row.doneAt)}` : row.code}
      footer={<><Button onClick={onClose}>Болих</Button><Button variant="primary" onClick={() => void save()}>Хадгалах</Button></>}>
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-[13px] font-semibold text-muted">Хариуцагч (маркетинг)
          <select value={own} disabled={!lead} onChange={(e) => setOwn(e.target.value)} className={inputCls}><option value="">— Хариуцагчгүй —</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
          {!lead ? <span className="text-[12px] font-normal text-subtle">Хариуцагчийг ахлах маркетинг ононо</span> : null}
        </label>
        <label className="flex flex-col gap-1 text-[13px] font-semibold text-muted">Тэмдэглэл<textarea data-autofocus value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="rounded-[10px] border border-line bg-surface p-2.5 text-[13.5px]" /></label>
      </div>
    </Modal>
  );
}

function BulkDialog({ ids, owners, onClose, onDone }: { ids: number[]; owners: { id: string; name: string }[]; onClose: () => void; onDone: (m: string) => void }) {
  const [own, setOwn] = useState(''); const [err, setErr] = useState<string | null>(null);
  const save = async () => { try { const r = await api<{ updated: number }>('/api/goods-outflow', { method: 'POST', json: { action: 'owner', productIds: ids, userId: own || null } }); onDone(`${r.updated} барааны хариуцагч хадгалагдлаа`); } catch (e) { setErr(msg(e)); } };
  return (
    <Modal open onClose={onClose} title={`Бөөнөөр оноох · ${ids.length} бараа`} footer={<><Button onClick={onClose}>Болих</Button><Button variant="primary" disabled={!ids.length} onClick={() => void save()}>Оноох</Button></>}>
      <div className="flex flex-col gap-3">{err ? <Notice>{err}</Notice> : null}
        <select value={own} onChange={(e) => setOwn(e.target.value)} className={inputCls} aria-label="Маркетинг"><option value="">— Хариуцагчгүй болгох —</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
      </div>
    </Modal>
  );
}

interface Profit {
  product: { id: number; code: string; name: string; price: number; costPrice: number | null; unitCost: number; costEstimated: boolean };
  cfg: { oppCost: number; deliveryCost: number; rate: number; costPct: number };
  boost: { dollar: number; zones: number; dollarTotal?: number | null; target: number; dailySpend: number; boostOnAt: string | null }; marginBeforeBoost: number; perOrder: number;
  days: { day: string; qty: number; orders: number; revenue: number; cost: number; costEstimated: boolean; oppDelivery: number; boost: number; target: number; spent?: number | null; profit: number; perUnit: number | null; status: Status | null }[];
}
/** Эзний дүрэм (#153): бүүст = захиалга бүрт 1$ (ханш); асаалттай мөртлөө 0 захиалга бол зарцуулсан бүтэн дүн. Зорилт = бүүст × $ захиалга. */
function ProfitDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const [d, setD] = useState<Profit | null>(null); const [err, setErr] = useState<string | null>(null); const [price, setPrice] = useState('');
  useEffect(() => { api<Profit>(`/api/goods-outflow?view=profit&id=${id}`).then((r) => { setD(r); setPrice(String(r.product.price)); }).catch((e) => setErr(msg(e))); }, [id]);
  const trial = useMemo(() => {
    if (!d) return null; const pr = Number(price) || 0;
    const cost = d.product.costPrice ?? Math.round((pr * d.cfg.costPct) / 100);
    const m = pr - cost - d.cfg.oppCost - d.cfg.deliveryCost;
    const q = d.days[1]?.orders ?? 0;
    const boost = !d.boost.target ? 0 : q > 0 ? q * d.cfg.rate : d.boost.dailySpend;
    return { margin: m, perOrder: d.boost.target ? m - d.cfg.rate : m, day: q * m - boost, qty: q };
  }, [d, price]);
  const t = d?.boost.target ?? 0;
  return (
    <Modal open onClose={onClose} size="xl" title={d ? `Ашгийн задаргаа · ${d.product.name}` : 'Ашгийн задаргаа'} subtitle="Зөвхөн Супер админ · үнийг «Бараа» хуудаснаас засна" footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      {d ? (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-2 text-[13.5px] sm:grid-cols-4">
            <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Үнэ</div><b>{money(d.product.price)}</b></div>
            <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Өртөг{d.product.costEstimated ? ` (тааж ${d.cfg.costPct}%)` : ''}</div><b>{money(d.product.unitCost)}</b></div>
            <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Опп + хүргэлт</div><b>{money(d.cfg.oppCost + d.cfg.deliveryCost)}</b></div>
            <div className="rounded-xl bg-surface2 p-3"><div className="text-muted">Бүүст ({d.boost.dollarTotal != null ? `${d.boost.zones} кампанит, нийт $${d.boost.dollarTotal}/өдөр · Meta` : `${d.boost.zones} × $${d.boost.dollar}`})</div><b>{t ? `Зорилт ${t} захиалга/өдөр` : 'Унтраастай'}</b></div>
          </div>
          {t ? (
            <p className={clsx('rounded-xl p-3 text-[14px] font-semibold', d.perOrder < 0 ? 'bg-bad-soft text-bad-ink' : 'bg-ok-soft text-ok-ink')}>
              Бүүсттэй захиалгын ашиг: {money(d.product.price)} − {money(d.product.unitCost)} − {money(d.cfg.oppCost + d.cfg.deliveryCost)} − $1 ({money(d.cfg.rate)}) = <b>{money(d.perOrder)}</b>.
              {d.perOrder < 0 ? ' Энэ үнээр бүүст ашиггүй — үнэ/өртгөө шалгана уу.' : ` Өдөрт ${t}+ захиалга гарвал 🟢, ${Math.ceil(t * 1.5)}+ бол 💎, ${Math.ceil(t * 0.8)}–${t - 1} бол 🟠, түүнээс доош 🔴.`}
              {d.days[1] ? ` Өчигдөр ${d.days[1].orders}/${d.days[1].target || t} захиалга.` : ''}
            </p>) : <p className="text-[13.5px]">Бүүст унтраастай. Бүүстгүй захиалгын ашиг <b>{money(d.marginBeforeBoost)}</b>.</p>}
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[720px] text-[13px]">
              <thead><tr className="bg-surface2 text-[12px] text-muted"><th className="px-2 py-1.5 text-left">Өдөр</th><th className="px-2 text-right">Ширхэг</th><th className="px-2 text-right">Захиалга</th><th className="px-2 text-right">Зорилт</th><th className="px-2 text-right">Орлого</th><th className="px-2 text-right">Өртөг</th><th className="px-2 text-right">Опп+хүргэлт</th><th className="px-2 text-right">Бүүст</th><th className="px-2 text-right">Ашиг</th><th className="px-2 text-right">Ашиг/захиалга</th></tr></thead>
              <tbody>{d.days.map((x, i) => (
                <tr key={x.day} className="border-t border-line"><td className="px-2 py-1.5">{i === 0 ? 'Өнөөдөр (одоог хүртэл)' : x.day}</td><td className="px-2 text-right">{x.qty}</td><td className="px-2 text-right">{x.orders}</td>
                  <td className={clsx('px-2 text-right font-bold', x.status && STATUS[x.status].cls)}>{x.target ? `${x.status ? `${STATUS[x.status].icon} ` : ''}${x.orders}/${x.target}` : '—'}</td>
                  <td className="px-2 text-right">{money(x.revenue)}</td><td className="px-2 text-right">{money(x.cost)}</td><td className="px-2 text-right">{money(x.oppDelivery)}</td>
                  <td className="px-2 text-right" title={x.spent != null ? `Meta-гийн бодит зарцуулалт $${x.spent} × ханш` : x.target && !x.orders ? 'Захиалга гараагүй — өдөрт зарцуулсан бүтэн дүн' : x.target ? `${x.orders} захиалга × $1` : undefined}>{money(x.boost)}{x.spent != null ? <span className="block text-[11.5px] text-muted">Meta {usd(x.spent)}</span> : x.target && !x.orders ? ' (зарцуулсан)' : ''}</td>
                  <td className={clsx('px-2 text-right font-bold', x.profit < 0 && 'text-bad-ink')}>{money(x.profit)}</td><td className={clsx('px-2 text-right font-bold', (x.perUnit ?? 0) < 0 && 'text-bad-ink')}>{money(x.perUnit)}</td></tr>
              ))}</tbody>
            </table>
          </div>
          <div className="flex flex-col gap-2 rounded-xl border border-line p-3">
            <b className="text-[14px]">Үнэ туршиж үзэх (зөвхөн тооцоо)</b>
            <label className="flex items-center gap-2 text-[13px] text-muted">Шинэ үнэ<input value={price} inputMode="numeric" onChange={(e) => setPrice(digits(e.target.value))} className={clsx(inputCls, 'w-32 text-right')} aria-label="Шинэ үнэ" /></label>
            {trial ? <p className="text-[13.5px]">Бүүстгүй ашиг <b>{money(trial.margin)}</b>/захиалга{t ? <>, бүүсттэй (−$1) <b className={clsx(trial.perOrder < 0 && 'text-bad-ink')}>{money(trial.perOrder)}</b>/захиалга</> : null}. Өчигдрийн шиг {trial.qty} захиалга гарвал өдрийн <b className={clsx(trial.day < 0 && 'text-bad-ink')}>{money(trial.day)}</b>.</p> : null}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

function PagesDialog({ onClose }: { onClose: () => void }) {
  const [d, setD] = useState<{ pages: { id: number; name: string; userId: string | null; userName: string | null }[]; users: { id: string; name: string }[]; canEdit: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setD(await api('/api/goods-outflow?view=pageboard')); } catch (e) { setErr(msg(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const set = async (pageId: number, userId: string) => { try { await api('/api/goods-outflow', { method: 'POST', json: { action: 'page-owner', pageId, userId: userId || null } }); await load(); } catch (e) { setErr(msg(e)); } };
  return (
    <Modal open onClose={onClose} title="Пэйж хувиарлах" subtitle="Нэг пэйж — нэг маркетинг (давхар тоологдохгүй)" footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      <div className="flex flex-col gap-2">
        {d?.pages.map((p) => (
          <div key={p.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
            <b className="min-w-0 [overflow-wrap:anywhere]">{p.name}</b>
            <select value={p.userId ?? ''} disabled={!d.canEdit} onChange={(e) => void set(p.id, e.target.value)} className={inputCls} aria-label={`${p.name} маркетинг`}><option value="">— Оноогоогүй —</option>{d.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function StatsDialog({ onClose }: { onClose: () => void }) {
  const t = ubToday(); const [from, setFrom] = useState(t); const [to, setTo] = useState(t);
  const [d, setD] = useState<{ rows: { userId: string; userName: string; pages: number; orders: number; perPage: number; rank: number }[]; totals: { marketers: number; pages: number; orders: number } } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<NonNullable<typeof d>>(`/api/goods-outflow?view=stats&from=${from}&to=${to}`).then(setD).catch((e) => setErr(msg(e))); }, [from, to]);
  return (
    <Modal open onClose={onClose} title="Маркетингийн статистик" subtitle="Пэйжийн захиалга — гарцын дүрмээр" footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      <div className="mb-3 flex flex-wrap items-center gap-2"><input type="date" value={from} max={t} onChange={(e) => e.target.value && setFrom(e.target.value)} className={inputCls} aria-label="Эхлэх" /><span>—</span><input type="date" value={to} max={t} onChange={(e) => e.target.value && setTo(e.target.value)} className={inputCls} aria-label="Дуусах" /></div>
      {d ? (
        <div className="flex flex-col gap-2">
          <p className="text-[13px] text-muted">{d.totals.marketers} маркетинг · {d.totals.pages} пэйж · {d.totals.orders} захиалга</p>
          {d.rows.map((r) => (
            <div key={r.userId} className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-line p-2.5">
              <div className="min-w-0"><b className="[overflow-wrap:anywhere]">#{r.rank} {r.userName}{r.rank === 1 ? ' 🏆' : ''}</b><div className="text-[12.5px] text-muted">{r.pages} пэйж · 1 пэйж ≈ {r.perPage}</div></div>
              <b className="shrink-0 text-[18px]">{r.orders}</b>
            </div>
          ))}
        </div>
      ) : null}
    </Modal>
  );
}

interface Work {
  tab: string; total: number; page: number; pages: number; target: number; expireDays: number; canManageAll: boolean; me: string;
  rows: { id: number; code: string; name: string; price: number; available: number; note: string; doneAt: string | null; claim: { id: number; userId: string; userName: string; progress: number; mine: boolean } | null }[];
  mine: { id: number; productId: number; code: string; name: string; userName: string; claimedAt: string; progress: number; expiresAt: string }[];
  all: { id: number; productId: number; code: string; name: string; userName: string; claimedAt: string; progress: number; expiresAt: string }[];
}
function WorkDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState('idle'); const [q, setQ] = useState(''); const [page, setPage] = useState(1);
  const [d, setD] = useState<Work | null>(null); const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setD(await api(`/api/goods-outflow?view=work&tab=${tab}&q=${encodeURIComponent(q)}&page=${page}`)); setErr(null); } catch (e) { setErr(msg(e)); } }, [tab, q, page]);
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => { const t = setInterval(() => void load(), 30_000); return () => clearInterval(t); }, [load]);
  const act = async (json: Record<string, unknown>) => { try { await api('/api/goods-outflow', { method: 'POST', json }); await load(); } catch (e) { setErr(msg(e)); } };
  const claimRow = (c: Work['mine'][number], cancel: boolean) => (
    <div key={c.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-line p-2.5">
      <div className="min-w-0"><b className="[overflow-wrap:anywhere]">{c.name}</b><div className="text-[12px] text-muted">{c.code} · {c.userName} · {c.progress}/{d?.target} захиалга · {ubDateTime(c.expiresAt)} хүртэл</div></div>
      <Button size="sm" onClick={() => { if (!cancel || confirm(`${c.userName}-ийн сонголтыг цуцлах уу?`)) void act({ action: 'release', id: c.id }); }}>{cancel ? 'Цуцлах' : 'Буцаах'}</Button>
    </div>
  );
  return (
    <Modal open onClose={onClose} size="xl" title="Ажлын цонх" subtitle={d ? `Бараа сонгоод ${d.target} захиалгад хүргэвэл «Хийсэн ✓» · ${d.expireDays} хоногт хийгээгүй бол чөлөөлөгдөнө` : undefined} footer={<Button onClick={onClose}>Хаах</Button>}>
      {err ? <Notice>{err}</Notice> : null}
      {d?.mine.length ? <div className="mb-3 flex flex-col gap-2"><b className="text-[14px]">Миний сонгосон бараа</b>{d.mine.map((c) => claimRow(c, false))}</div> : null}
      {d?.canManageAll && d.all.filter((c) => !d.mine.some((m) => m.id === c.id)).length ? <div className="mb-3 flex flex-col gap-2"><b className="text-[14px]">Бусдын сонгосон бараа</b>{d.all.filter((c) => !d.mine.some((m) => m.id === c.id)).map((c) => claimRow(c, true))}</div> : null}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-xl bg-surface2 p-1">{([['idle', '3 өдөр захиалгагүй'], ['all', 'Бүх бараа']] as const).map(([k, l]) => <button key={k} type="button" onClick={() => { setTab(k); setPage(1); }} className={clsx('rounded-lg px-3 py-1.5 text-[13px] font-semibold', tab === k ? 'bg-surface shadow-sm' : 'text-muted')}>{l}</button>)}</div>
        <input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Нэр, код" aria-label="Ажлын цонх хайх" className={clsx(inputCls, 'flex-1')} />
      </div>
      <div className="flex flex-col gap-1.5">
        {d?.rows.map((r) => (
          <div key={r.id} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-line py-2">
            <div className="min-w-0 flex-1"><b className="[overflow-wrap:anywhere]">{r.name}</b>{r.doneAt ? ' ✓' : ''}<div className="[overflow-wrap:anywhere] text-[12px] text-muted">{r.code}{r.price !== null && r.price !== undefined ? ` · ${money(r.price)}` : ''} · боломжтой {r.available}{r.note ? ` · ${r.note}` : ''}</div></div>
            {r.claim ? <Badge tone={r.claim.mine ? 'accent' : 'neutral'}>{r.claim.userName} · {r.claim.progress}/{d.target}</Badge> : <Button size="sm" variant="primary" onClick={() => void act({ action: 'claim', productId: r.id })}>Сонгох</Button>}
          </div>
        ))}
        {d && d.rows.length === 0 ? <p className="p-4 text-center text-muted">Бараа алга</p> : null}
      </div>
      {d && d.pages > 1 ? <div className="mt-2 flex items-center justify-center gap-2 text-[13px]"><Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button>{page}/{d.pages}<Button size="sm" disabled={page >= d.pages} onClick={() => setPage(page + 1)}>›</Button></div> : null}
    </Modal>
  );
}

function MyWorkDialog({ onClose }: { onClose: () => void }) {
  const mcW = useContext(MetaCtx);
  const [d, setD] = useState<{ today: string; pages: string[]; products: { id: number; code: string; name: string; claimed: boolean; owned: boolean; dollar: number; zones: number; adNumber: number | null; boostOnAt: string | null }[] } | null>(null);
  const [vals, setVals] = useState<Record<number, { dollar: string; zones: string; ad: string }>>({});
  const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { const r = await api<NonNullable<typeof d>>('/api/goods-outflow?view=my'); setD(r); setVals(Object.fromEntries(r.products.map((p) => [p.id, { dollar: String(p.dollar), zones: String(p.zones), ad: p.adNumber === null ? '' : String(p.adNumber) }]))); } catch (e) { setErr(msg(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const save = async () => {
    try {
      for (const p of d?.products ?? []) {
        const v = vals[p.id]; if (!v) continue;
        if (v.dollar !== String(p.dollar) || v.zones !== String(p.zones) || v.ad !== (p.adNumber === null ? '' : String(p.adNumber)))
          await api('/api/goods-outflow', { method: 'POST', json: { action: 'boost', productId: p.id, dollar: Number(v.dollar) || 5, zones: Number(v.zones) || 0, adNumber: v.ad === '' ? null : Number(v.ad) } });
      }
      setOk('Өнөөдрийн бүүст хадгалагдлаа'); setErr(null); await load();
    } catch (e) { setErr(msg(e)); }
  };
  return (
    <Modal open onClose={onClose} size="xl" title="Өөрийн ажил" subtitle={d ? `${d.today} · бүүст бичсэн цагаас ажиглалт эхэлнэ, 0 болгоход унтарна` : undefined}
      footer={<><Button onClick={onClose}>Хаах</Button>{!mcW.managed ? <Button variant="primary" onClick={() => void save()}>Хадгалах</Button> : null}</>}>
      {err ? <Notice>{err}</Notice> : null}{ok ? <Notice tone="ok">{ok}</Notice> : null}
      {d ? (
        <div className="flex flex-col gap-3">
          {mcW.managed ? <p className="rounded-xl bg-info/10 p-2.5 text-[13px]">📣 Бүүстийг Meta-гаас автоматаар бөглөж байна — Ads Manager дээр асааж, унтрааж, доллараа солино. Энд зөвхөн харна.</p> : null}
          <p className="[overflow-wrap:anywhere] text-[13.5px]"><b>Миний пэйж:</b> {d.pages.length ? d.pages.join(', ') : 'оноогоогүй'}</p>
          {d.products.length === 0 ? <p className="text-muted">Сонгосон / хариуцсан бараа алга — «Ажлын цонх»-оос сонгоно уу.</p> : null}
          {d.products.map((p) => { const v = vals[p.id] ?? { dollar: '', zones: '', ad: '' }; const set = (k: 'dollar' | 'zones' | 'ad', x: string) => setVals({ ...vals, [p.id]: { ...v, [k]: digits(x) } });
            return (
              <div key={p.id} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-line pb-2">
                <div className="min-w-0 flex-1"><b className="[overflow-wrap:anywhere]">{p.name}</b><div className="text-[12px] text-muted">{p.code} · {p.claimed ? 'сонгосон' : ''}{p.claimed && p.owned ? ' · ' : ''}{p.owned ? 'хариуцсан' : ''}{p.boostOnAt ? ` · бүүст ${ubDateTime(p.boostOnAt)}-аас` : ''}</div></div>
                <label className="flex items-center gap-1 text-[12.5px] text-muted">$<input value={v.dollar} inputMode="numeric" disabled={mcW.managed} onChange={(e) => set('dollar', e.target.value)} className="h-9 w-14 rounded-md border border-line bg-surface text-center disabled:opacity-70" aria-label={`${p.name} $`} /></label>
                <label className="flex items-center gap-1 text-[12.5px] text-muted">Бүүст<input value={v.zones} inputMode="numeric" disabled={mcW.managed} onChange={(e) => set('zones', e.target.value)} className="h-9 w-14 rounded-md border border-line bg-surface text-center disabled:opacity-70" aria-label={`${p.name} бүүст`} /></label>
                <label className="flex items-center gap-1 text-[12.5px] text-muted">AD<input value={v.ad} inputMode="numeric" disabled={mcW.managed} onChange={(e) => set('ad', e.target.value)} className="h-9 w-14 rounded-md border border-line bg-surface text-center disabled:opacity-70" aria-label={`${p.name} AD`} /></label>
              </div>
            ); })}
        </div>
      ) : null}
    </Modal>
  );
}

const CLS: Record<string, { l: string; tone: 'ok' | 'info' | 'warn' | 'bad' | 'neutral' }> = { EXCELLENT: { l: 'Маш сайн', tone: 'info' }, GOOD: { l: 'Сайн', tone: 'ok' }, AVERAGE: { l: 'Дунд', tone: 'warn' }, POOR: { l: 'Муу', tone: 'bad' }, NO_BOOST: { l: 'Бүүстгүй', tone: 'neutral' } };
function EvalDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'daily' | 'eval' | 'history'>('eval');
  const [date, setDate] = useState(shiftDay(ubToday(), -1));
  return (
    <Modal open onClose={onClose} size="xl" title="Маркетингийн үнэлгээ" footer={<Button onClick={onClose}>Хаах</Button>}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-xl bg-surface2 p-1">{([['eval', 'Нийт үнэлгээ'], ['daily', 'Өдрийн дэлгэрэнгүй'], ['history', 'Түүх']] as const).map(([k, l]) => <button key={k} type="button" onClick={() => setTab(k)} className={clsx('rounded-lg px-3 py-1.5 text-[13px] font-semibold', tab === k ? 'bg-surface shadow-sm' : 'text-muted')}>{l}</button>)}</div>
        {tab !== 'history' ? <input type="date" value={date} max={ubToday()} onChange={(e) => e.target.value && setDate(e.target.value)} className={inputCls} aria-label="Огноо" /> : null}
      </div>
      {tab === 'eval' ? <EvalTab date={date} /> : tab === 'daily' ? <DailyTab date={date} /> : <HistoryTab />}
    </Modal>
  );
}
interface EvalRow { userId: string; name: string; pages: number; boostCount: number; orderCount: number; excellent: number; good: number; poor: number; canScore: boolean;
  items: { productId: number; code: string; name: string; dollar: number | null; zones: number; expected: number; spent?: number | null; orders: number; cls: string }[];
  score: { score: number | null; salaryAmount: number | null; note: string; scoredByName: string; updatedAt: string } | null }
function EvalTab({ date }: { date: string }) {
  const [d, setD] = useState<{ rows: EvalRow[] } | null>(null); const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  const load = useCallback(async () => { try { setD(await api(`/api/goods-outflow?view=eval&date=${date}`)); setErr(null); } catch (e) { setErr(msg(e)); } }, [date]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="flex flex-col gap-3">
      {err ? <Notice>{err}</Notice> : null}{ok ? <Notice tone="ok">{ok}</Notice> : null}
      <p className="text-[12.5px] text-muted">Хүлээгдэж буй = бүүст × $ · Маш сайн ≥ 2× · Сайн ≥ 1× · Дунд ≥ 0.5× · Муу. Оноо, цалинг ахлах маркетинг / админ бичнэ; цалин «Ажилтны цалин»-д автоматаар орно.</p>
      {d?.rows.map((r) => <EvalCard key={r.userId} r={r} date={date} onSaved={async (m) => { setOk(m); await load(); }} onErr={setErr} />)}
    </div>
  );
}
function EvalCard({ r, date, onSaved, onErr }: { r: EvalRow; date: string; onSaved: (m: string) => void; onErr: (e: string) => void }) {
  const [score, setScore] = useState(r.score?.score ? String(r.score.score) : ''); const [sal, setSal] = useState(r.score ? String(r.score.salaryAmount) : ''); const [note, setNote] = useState(r.score?.note ?? '');
  const save = async () => { try { const x = await api<{ warning: string | null }>('/api/goods-outflow', { method: 'POST', json: { action: 'score', userId: r.userId, date, score, salaryAmount: Number(sal) || 0, note } }); onSaved(x.warning ?? `${r.name}: үнэлгээ хадгалагдлаа`); } catch (e) { onErr(msg(e)); } };
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><b className="[overflow-wrap:anywhere] text-[15px]">{r.name}</b><span className="text-[12.5px] text-muted">{r.pages} пэйж · {r.boostCount} бүүст · {r.orderCount} захиалга · маш сайн {r.excellent} · сайн {r.good} · муу {r.poor}</span></div>
      {r.items.map((i) => (
        <div key={i.productId} className="flex min-w-0 items-center justify-between gap-2 text-[13px]">
          <span className="min-w-0 [overflow-wrap:anywhere]">{i.name} <span className="text-muted">({i.spent != null ? `зарцуулсан ${usd(i.spent)}` : `${i.zones} × $${i.dollar ?? '—'}`} → {i.expected})</span></span>
          <span className="flex shrink-0 items-center gap-2"><b>{i.orders}</b><Badge tone={CLS[i.cls]?.tone}>{CLS[i.cls]?.l}</Badge></span>
        </div>
      ))}
      {r.canScore ? (
        <div className="flex flex-wrap items-end gap-2 border-t border-line pt-2">
          <label className="flex flex-col gap-1 text-[12px] text-muted">Оноо (1–10)<input value={score} inputMode="numeric" onChange={(e) => setScore(digits(e.target.value).slice(0, 2))} className={clsx(inputCls, 'w-20')} /></label>
          <label className="flex flex-col gap-1 text-[12px] text-muted">Цалин (₮)<input value={sal} inputMode="numeric" onChange={(e) => setSal(digits(e.target.value))} className={clsx(inputCls, 'w-32')} /></label>
          <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-[12px] text-muted">Тэмдэглэл<input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} /></label>
          <Button size="sm" variant="primary" onClick={() => void save()}>Хадгалах</Button>
        </div>
      ) : r.score ? <p className="text-[12.5px] text-muted">Оноо {r.score.score ?? '—'} · {r.score.salaryAmount !== null ? `цалин ${money(r.score.salaryAmount)} · ` : ''}{r.score.scoredByName}</p> : null}
    </div>
  );
}
function DailyTab({ date }: { date: string }) {
  const [d, setD] = useState<{ days: string[]; rows: { userId: string; name: string; rank: number; dollars: number; zones: number; ads: number; week: number; items: { productId: number; code: string; name: string; dollar: number | null; zones: number; adNumber: number | null; available: number; daily: number[]; week: number }[] }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<NonNullable<typeof d>>(`/api/goods-outflow?view=daily&date=${date}`).then(setD).catch((e) => setErr(msg(e))); }, [date]);
  return (
    <div className="flex flex-col gap-3">
      {err ? <Notice>{err}</Notice> : null}
      {d?.rows.map((r) => (
        <div key={r.userId} className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2"><b className="[overflow-wrap:anywhere]">{r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `#${r.rank}`} {r.name}</b><span className="text-[12.5px] text-muted">${r.dollars} · {r.zones} бүүст · {r.ads} AD · 7 хоногт {r.week}</span></div>
          <div className="overflow-x-auto"><table className="w-full min-w-[620px] text-[12.5px]"><thead><tr className="text-muted"><th className="text-left">Бараа</th><th>$</th><th>Бүүст</th><th>AD</th><th>Боломжтой</th>{d.days.map((x) => <th key={x}>{md(x)}</th>)}</tr></thead>
            <tbody>{r.items.map((i) => <tr key={i.productId} className="border-t border-line text-center"><td className="w-[180px] min-w-[180px] max-w-[180px] [overflow-wrap:anywhere] py-1 text-left">{i.name}</td><td>{i.dollar ?? '—'}</td><td>{i.zones}</td><td>{i.adNumber ?? '—'}</td><td>{i.available}</td>{i.daily.map((n, k) => <td key={k}>{n}</td>)}</tr>)}</tbody></table></div>
        </div>
      ))}
    </div>
  );
}
function HistoryTab() {
  const t = ubToday(); const [from, setFrom] = useState(`${t.slice(0, 7)}-01`); const [to, setTo] = useState(t);
  const [d, setD] = useState<{ rows: { userId: string; name: string; days: number; salary: number | null; boostCount: number; orderCount: number; avgScore: number | null }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<NonNullable<typeof d>>(`/api/goods-outflow?view=history&from=${from}&to=${to}`).then(setD).catch((e) => setErr(msg(e))); }, [from, to]);
  return (
    <div className="flex flex-col gap-2">
      {err ? <Notice>{err}</Notice> : null}
      <div className="flex flex-wrap items-center gap-2"><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} className={inputCls} aria-label="Эхлэх" /><span>—</span><input type="date" value={to} max={t} onChange={(e) => e.target.value && setTo(e.target.value)} className={inputCls} aria-label="Дуусах" /></div>
      {d?.rows.map((r) => <div key={r.userId} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-line p-2.5"><b className="min-w-0 [overflow-wrap:anywhere]">{r.name}</b><span className="text-[13px] text-muted">{r.days} өдөр · оноо ⌀{r.avgScore ?? '—'} · {r.boostCount} бүүст · {r.orderCount} захиалга{r.salary !== null ? <> · <b className="text-ink">{money(r.salary)}</b></> : null}</span></div>)}
      {d && d.rows.length === 0 ? <p className="p-4 text-center text-muted">Үнэлгээ алга</p> : null}
    </div>
  );
}

/** #242: «🆕 12/18 +2» — сүүлийн N хоногт шинээр хийсэн бүүст (УБ өдөр) */
function NewBoostTag({ nb }: { nb?: { at: string; n: number } | null }) {
  if (!nb) return null;
  const day = new Date(new Date(nb.at).getTime() + 8 * 3600_000).toISOString().slice(5, 10).replace('-', '/');
  return <span data-new-boost className="mt-0.5 inline-block rounded-md bg-ok-soft px-1.5 py-0.5 text-[11px] font-extrabold text-ok-ink tabular-nums" title="Шинээр хийсэн бүүст (Active кампанит)">🆕 {day} +{nb.n}</span>;
}

function ConfigDialog({ sa, onClose, onDone }: { sa: boolean; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<Record<string, string> | null>(null); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Record<string, number>>('/api/goods-outflow?view=config').then((c) => setV(Object.fromEntries(Object.entries(c).map(([k, x]) => [k, String(x)])))).catch((e) => setErr(msg(e))); }, []);
  const f = (k: string, l: string) => <label key={k} className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted">{l}<input value={v?.[k] ?? ''} inputMode="numeric" onChange={(e) => setV({ ...v!, [k]: digits(e.target.value) })} className={clsx(inputCls, 'text-right')} /></label>;
  const save = async () => {
    try {
      const keys = ['claimTarget', 'claimExpireDays', 'stockDays', 'newBoostDays', ...(sa ? ['oppCost', 'deliveryCost', 'rate', 'costPct', 'watchHours', 'defaultDollar', 'bulkMin', 'leadDays', 'urgentDays', 'coverDays', 'againDays', 'checkHour'] : [])];
      await api('/api/goods-outflow', { method: 'POST', json: { action: 'config', ...Object.fromEntries(keys.map((k) => [k, Number(v?.[k])])), ...(sa ? { hideSupplierReorder: v?.hideSupplierReorder !== 'false' } : {}) } }); onDone();
    } catch (e) { setErr(msg(e)); }
  };
  return (
    <Modal open onClose={onClose} title="Барааны гарцын тохиргоо" footer={<><Button onClick={onClose}>Болих</Button><Button variant="primary" onClick={() => void save()}>Хадгалах</Button></>}>
      {err ? <Notice>{err}</Notice> : null}
      {v ? (
        <div className="flex flex-col gap-3">
          <b className="text-[14px]">Ажлын цонх</b>
          <div className="grid grid-cols-2 gap-3">{f('claimTarget', '«Хийсэн» болох захиалга')}{f('claimExpireDays', 'Чөлөөлөх хоног')}{f('stockDays', '🟠 Бараа дуусах анхааруулга (өдрийн гарц үлдэхэд)')}{f('newBoostDays', '🆕 «Шинэ бүүст» харагдах хоног (анх 5)')}</div>
          {sa ? (<>
            <b className="text-[14px]">Бүүстийн ашиг (зөвхөн Супер админ)</b>
            <div className="grid grid-cols-2 gap-3">{f('oppCost', 'Опп цалин (₮/захиалга)')}{f('deliveryCost', 'Хүргэлтийн цалин (₮/захиалга)')}{f('rate', 'Долларын ханш (₮)')}{f('defaultDollar', 'Анхдагч $ (бүүст)')}{f('costPct', 'Өртөг оруулаагүй бол үнийн %')}{f('bulkMin', '📦 Бөөний захиалга (ширхэгээс)')}{f('watchHours', 'Ажиглах цаг (асаасан цагаас)')}{f('checkHour', '🕕 Өдрийн дундах шалгалт эхлэх цаг (0–23, анх 18)')}</div>
            <b className="text-[14px]">🚚 Бараа татах (зөвхөн Супер админ)</b>
            <div className="grid grid-cols-2 gap-3">{f('leadDays', '🟠 Бараа ирэх хоног (нөөц үүнээс бага бол «татах»)')}{f('urgentDays', '🔴 Яаралтай (нөөц үүнээс бага)')}</div>
            <div className="grid grid-cols-2 gap-3">{f('coverDays', '📦 Нэг татахад хүрэлцэх хоног (санал болгох тоо = хурд × энэ)')}{f('againDays', '🔴 «Дахин тасрах»: дараагийн татах өдөр ойртсон (хоног)')}</div>
            <label className="flex items-start gap-2 text-[13px] font-semibold"><input type="checkbox" className="mt-0.5" checked={v.hideSupplierReorder !== 'false'} onChange={(e) => setV({ ...v, hideSupplierReorder: String(e.target.checked) })} /><span className="min-w-0 [overflow-wrap:anywhere]">Нийлүүлэгчийн дэлгүүрт оноосон барааг миний «Бараа татах»-д харуулахгүй (нийлүүлэгч өөрийн хуудаснаас харна)</span></label>
          </>) : null}
        </div>
      ) : null}
    </Modal>
  );
}
