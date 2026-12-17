'use client';
import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, TouchSensor, closestCenter, closestCorners, useDraggable, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { SortableContext, arrayMove, horizontalListSortingStrategy, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { ubDateTime } from '@/lib/format';
import { CardDialog } from './CardDialog';
import { AllCards } from './AllCards';
import { StockBadge } from './StockBadge';
import { ReorderDialog } from '@/components/outflow/OutflowClient';
import { LEVEL, imagesFrom, md, ubDay, uploadImage, type BoardData, type BoardInfo, type CardSummary, type Column, type StockBrief } from './types';

const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Алдаа гарлаа');
const cid = (id: number) => `c${id}`;
const kid = (id: number) => `k${id}`;
const num = (s: string | number) => Number(String(s).slice(1));
let lastDrag = 0;
const typing = (el: Element | null) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el as HTMLElement).isContentEditable);

/** #229: Бараа татах самбар — Trello шиг */
export function BoardClient() {
  const [boards, setBoards] = useState<BoardInfo[] | null>(null);
  const [allView, setAllView] = useState(false);
  const [sel, setSel] = useState<number | 'all' | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{ boards: BoardInfo[]; all: boolean }>('/api/board').then((r) => {
      setBoards(r.boards); setAllView(r.all);
      const q = new URLSearchParams(window.location.search).get('b');
      const want = q === 'all' ? 'all' : Number(q);
      if (want === 'all' && r.all) setSel('all');
      else if (typeof want === 'number' && r.boards.some((b) => b.id === want)) setSel(want);
      else setSel(r.boards[0]?.id ?? (r.all ? 'all' : null));
    }).catch((e) => setErr(msg(e)));
  }, []);
  const choose = (v: number | 'all') => {
    setSel(v);
    const u = new URL(window.location.href); u.searchParams.set('b', String(v)); window.history.replaceState(null, '', u.toString());
  };

  if (err) return <Notice>{err}</Notice>;
  if (!boards || sel === null) return <p className="py-10 text-center text-muted">Ачаалж байна…</p>;
  const tabs = boards.length > 1 || (allView && boards.length > 0);
  return (
    <div className="full-bleed flex min-w-0 flex-col gap-3" data-board-page>
      {tabs ? (
        <select value={String(sel)} onChange={(e) => choose(e.target.value === 'all' ? 'all' : Number(e.target.value))} aria-label="Самбар" data-board-select
          className="h-10 w-full min-w-0 rounded-[10px] border border-line bg-surface px-2 text-[13.5px] font-bold sm:hidden">
          {boards.map((b) => <option key={b.id} value={b.id}>{b.kind === 'company' ? '🏢' : '🏪'} {b.name}</option>)}
          {allView ? <option value="all">🌐 Бүх бараа</option> : null}
        </select>
      ) : null}
      {tabs ? (
        <div className="flex min-w-0 flex-wrap gap-1 rounded-[12px] bg-surface2 p-1 max-sm:hidden" data-board-tabs>
          {boards.map((b) => (
            <button key={b.id} type="button" onClick={() => choose(b.id)} data-board-tab={b.kind}
              className={clsx('min-h-9 min-w-0 max-w-full rounded-[10px] px-3 py-1.5 text-left text-[13px] font-bold [overflow-wrap:anywhere]', sel === b.id ? 'bg-surface text-ink shadow-card' : 'text-muted')}>
              {b.kind === 'company' ? '🏢' : '🏪'} {b.name}
            </button>
          ))}
          {allView ? <button type="button" onClick={() => choose('all')} data-board-tab="all" className={clsx('min-h-9 rounded-[10px] px-3 py-1.5 text-[13px] font-bold', sel === 'all' ? 'bg-surface text-ink shadow-card' : 'text-muted')}>🌐 Бүх бараа</button> : null}
        </div>
      ) : null}
      {sel === 'all' ? <AllCards /> : <BoardView key={sel} boardId={sel} />}
    </div>
  );
}

function BoardView({ boardId }: { boardId: number }) {
  const [d, setD] = useState<BoardData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [archive, setArchive] = useState(false);
  const [viewers, setViewers] = useState<Column | null>(null);
  const [copy, setCopy] = useState<CardSummary | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [active, setActive] = useState<{ type: 'card'; card: CardSummary } | { type: 'column'; col: Column } | { type: 'reorder'; row: ReorderRow } | null>(null);
  const [addTo, setAddTo] = useState<ReorderRow | null>(null);
  const [composer, setComposer] = useState<{ columnId: number; files: File[] } | null>(null);
  const hovered = useRef<number | null>(null);
  const dragging = useRef(false);
  const busy = useRef(0);
  const revRef = useRef(-1);
  const snapshot = useRef<Column[] | null>(null);

  const load = useCallback(async () => {
    try { const r = await api<BoardData>(`/api/board/${boardId}`); revRef.current = r.rev; setD(r); setErr(null); } catch (e) { setErr(msg(e)); }
  }, [boardId]);
  useEffect(() => { void load(); }, [load]);

  // Бусдын өөрчлөлт: 5 секунд тутам (чирж байх үед биш)
  useEffect(() => {
    const t = setInterval(async () => {
      if (document.hidden || dragging.current || busy.current > 0) return;
      try { const r = await api<{ rev: number }>(`/api/board/${boardId}?rev=1`); if (r.rev !== revRef.current && !dragging.current && busy.current === 0) await load(); } catch { /* сүлжээ */ }
    }, 5000);
    return () => clearInterval(t);
  }, [boardId, load]);

  const call = useCallback(async (fn: () => Promise<unknown>) => {
    busy.current++;
    try { await fn(); setErr(null); } catch (e) { setErr(msg(e)); } finally { busy.current--; }
    await load();
  }, [load]);

  // Самбар дээр (бичих талбаргүй үед) Ctrl+V → хулганы доорх (эсвэл эхний) баганад зурагтай шинэ карт
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!d?.rights.edit || open !== null || archive || typing(document.activeElement)) return;
      const files = imagesFrom(e.clipboardData);
      if (!files.length) return;
      const col = d.columns.find((c) => c.id === hovered.current) ?? d.columns[0];
      if (!col) { setErr('Эхлээд багана нэмнэ үү'); return; }
      e.preventDefault();
      setComposer({ columnId: col.id, files });
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [d, open, archive]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const collision: CollisionDetection = useCallback((args) => {
    if (String(args.active.id).startsWith('c')) return closestCenter({ ...args, droppableContainers: args.droppableContainers.filter((c) => String(c.id).startsWith('c')) });
    return closestCorners(args);
  }, []);

  const colOfCard = (cols: Column[], cardId: number) => cols.find((c) => c.cards.some((k) => k.id === cardId));

  const onStart = (e: DragStartEvent) => {
    if (!d) return;
    dragging.current = true; snapshot.current = d.columns;
    const id = String(e.active.id);
    if (id.startsWith('r') || id.startsWith('u')) { const row = e.active.data.current?.row as ReorderRow | undefined; if (row) setActive({ type: 'reorder', row }); return; }
    if (id.startsWith('c')) { const col = d.columns.find((c) => c.id === num(id)); if (col) setActive({ type: 'column', col }); }
    else { const card = d.columns.flatMap((c) => c.cards).find((k) => k.id === num(id)); if (card) setActive({ type: 'card', card }); }
  };

  const onOver = (e: DragOverEvent) => {
    const a = String(e.active.id); const o = e.over ? String(e.over.id) : null;
    if (!o || !a.startsWith('k') || !d) return;
    setD((prev) => {
      if (!prev) return prev;
      const from = colOfCard(prev.columns, num(a));
      const to = o.startsWith('c') ? prev.columns.find((c) => c.id === num(o)) : colOfCard(prev.columns, num(o));
      if (!from || !to || from.id === to.id) return prev;
      const card = from.cards.find((k) => k.id === num(a))!;
      const idx = o.startsWith('k') ? to.cards.findIndex((k) => k.id === num(o)) : to.cards.length;
      return {
        ...prev,
        columns: prev.columns.map((c) => c.id === from.id ? { ...c, total: c.total - 1, cards: c.cards.filter((k) => k.id !== card.id) }
          : c.id === to.id ? { ...c, total: c.total + 1, cards: [...c.cards.slice(0, idx < 0 ? c.cards.length : idx), { ...card, columnId: to.id }, ...c.cards.slice(idx < 0 ? c.cards.length : idx)] } : c),
      };
    });
  };

  const onEnd = (e: DragEndEvent) => {
    dragging.current = false; setActive(null); lastDrag = Date.now();
    const a = String(e.active.id); const o = e.over ? String(e.over.id) : null;
    if (!d || !o) { if (snapshot.current && d) setD({ ...d, columns: snapshot.current }); return; }
    // «🔴 Татах» баганаас бараа чирж баганад тавихад — ERP нэр, зурагтай карт
    if (a.startsWith('r') || a.startsWith('u')) {
      const row = e.active.data.current?.row as ReorderRow | undefined;
      const col = o.startsWith('c') ? d.columns.find((c) => c.id === num(o)) : colOfCard(d.columns, num(o));
      if (row && col) void addProduct(row, col);
      return;
    }
    if (a.startsWith('c')) {
      const ids = d.columns.map((c) => cid(c.id));
      const from = ids.indexOf(a); const to = ids.indexOf(o);
      if (from < 0 || to < 0 || from === to) return;
      setD({ ...d, columns: arrayMove(d.columns, from, to) });
      void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'move', columnId: num(a), index: to } }));
      return;
    }
    const col = colOfCard(d.columns, num(a));
    if (!col) return;
    let cards = col.cards;
    const from = cards.findIndex((k) => k.id === num(a));
    const to = o.startsWith('k') ? cards.findIndex((k) => k.id === num(o)) : from;
    if (to >= 0 && from !== to) { cards = arrayMove(cards, from, to); setD({ ...d, columns: d.columns.map((c) => (c.id === col.id ? { ...c, cards } : c)) }); }
    const index = cards.findIndex((k) => k.id === num(a));
    const orig = snapshot.current ? colOfCard(snapshot.current, num(a)) : null;
    const origIdx = orig ? orig.cards.findIndex((k) => k.id === num(a)) : -1;
    if (orig?.id === col.id && origIdx === index) return;
    void call(() => api('/api/board/cards', { method: 'POST', json: { action: 'move', cardId: num(a), columnId: col.id, index } }));
  };

  const addProduct = async (row: ReorderRow, col: Column) => {
    await call(() => api('/api/board/cards', { method: 'POST', json: { action: 'add', columnId: col.id, productId: row.id, ...(row.suggestQty ? { fallbackQty: row.suggestQty } : {}) } }));
    setInfo(`＋ «${row.name}» → «${col.name}»`); setTimeout(() => setInfo(null), 4000);
  };

  const loadMore = useCallback(async (col: Column) => {
    if (col.cards.length >= col.total) return;
    try {
      const r = await api<{ cards: CardSummary[] }>(`/api/board/columns/${col.id}?offset=${col.cards.length}`);
      setD((prev) => prev && { ...prev, columns: prev.columns.map((c) => c.id === col.id ? { ...c, cards: [...c.cards, ...r.cards.filter((k) => !c.cards.some((x) => x.id === k.id))] } : c) });
    } catch (e) { setErr(msg(e)); }
  }, []);

  if (!d) return err ? <Notice>{err}</Notice> : <p className="py-10 text-center text-muted">Ачаалж байна…</p>;
  const edit = d.rights.edit;
  const colEdit = d.rights.columns;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted max-sm:-my-1.5 max-sm:justify-end">
        <span className="min-w-0 flex-1 max-sm:hidden">{edit ? '🖱 Картыг чирж зөөнө · 📋 Зураг хуулаад самбар дээр Ctrl+V → шинэ карт' : '👁 Зөвхөн харах'}{d.rights.receipt ? ' · 📥 Картыг нээгээд «Агуулахын орлого»' : ''}</span>
        {d.company && d.rights.price && d.reorderHidden && colEdit ? (
          <Button size="sm" variant="ghost" data-reorder-show onClick={() => void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'reorderHidden', boardId: d.id, on: false } }))}>🔴 Татах харуулах</Button>
        ) : null}
        <Button size="sm" variant="ghost" data-board-archive onClick={() => setArchive(true)}>🗄 Архив</Button>
      </div>
      {err ? <Notice>{err}</Notice> : null}
      {info ? <Notice tone="ok">{info}</Notice> : null}
      <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onStart} onDragOver={onOver} onDragEnd={onEnd}
        onDragCancel={() => { dragging.current = false; setActive(null); if (snapshot.current) setD({ ...d, columns: snapshot.current }); }}>
        <div className="-mx-[max(16px,env(safe-area-inset-left))] overflow-x-auto scroll-px-[max(16px,env(safe-area-inset-left))] px-[max(16px,env(safe-area-inset-left))] pb-3 max-sm:snap-x max-sm:snap-mandatory lg:-mx-7 lg:px-7" data-board>
          <div className="flex w-max items-start gap-2 sm:gap-3">
            {d.company && d.rights.price && !d.reorderHidden ? (
              <ReorderColumn onAdd={setAddTo} onHideColumn={colEdit ? () => { if (confirm('«🔴 Татах» баганыг бүх хүнээс нуух уу? Дээд талын «🔴 Татах харуулах»-аар буцаана.')) void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'reorderHidden', boardId: d.id, on: true } })); } : undefined} />
            ) : null}
            <SortableContext items={d.columns.map((c) => cid(c.id))} strategy={horizontalListSortingStrategy}>
              {d.columns.map((c) => (
                <ColumnView key={c.id} col={c} edit={edit} colEdit={colEdit} price={d.rights.price} company={d.company} onViewers={() => setViewers(c)} onCopy={edit ? setCopy : undefined}
                  onHover={() => { hovered.current = c.id; }} onOpen={setOpen} onMore={() => void loadMore(c)}
                  composer={composer?.columnId === c.id ? composer : null}
                  onComposer={(v) => setComposer(v ? { columnId: c.id, files: v.files } : null)}
                  onCreated={() => void load()} call={call} setErr={setErr} />
              ))}
            </SortableContext>
            {colEdit ? <AddColumn boardId={d.id} call={call} /> : null}
            {!d.columns.length && !colEdit ? <p className="py-6 text-muted">Танд харагдах багана алга.</p> : null}
            {/* #237 (эзэн): үргэлж хамгийн ард — бүүстгүй бүх бараа (зөөх, устгах, нуух боломжгүй) */}
            {d.company && d.rights.price ? <UnboostedColumn onAdd={setAddTo} /> : null}
          </div>
        </div>
        <DragOverlay>
          {active?.type === 'card' ? <div className="w-[272px] rotate-2 opacity-95"><CardFace card={active.card} price={d.rights.price} /></div> : null}
          {active?.type === 'reorder' ? <div className="w-[240px] rotate-2 opacity-95"><ReorderItemFace row={active.row} /></div> : null}
          {active?.type === 'column' ? <div className="w-[272px] rotate-1 rounded-[14px] bg-surface2 p-3 text-[14px] font-bold opacity-90 shadow-pop">{active.col.name}</div> : null}
        </DragOverlay>
      </DndContext>
      {open !== null ? <CardDialog cardId={open} columns={d.columns.map((c) => ({ id: c.id, name: c.name }))} onClose={() => setOpen(null)} onChanged={() => void load()} /> : null}
      {addTo ? <PickColumnDialog title={`＋ «${addTo.name}» — аль баганад?`} columns={d.columns} onClose={() => setAddTo(null)} onPick={async (c) => { const r = addTo; setAddTo(null); await addProduct(r, c); }} /> : null}
      {copy ? <CopyDialog card={copy} columns={d.columns} onClose={() => setCopy(null)} onDone={(name) => { setCopy(null); setInfo(`⧉ Хууллаа → «${name}»`); setTimeout(() => setInfo(null), 4000); void load(); }} /> : null}
      {viewers ? <ViewersDialog col={viewers} onClose={() => setViewers(null)} onSaved={() => { setViewers(null); void load(); }} /> : null}
      {archive ? <ArchiveDialog boardId={d.id} edit={edit} price={d.rights.price} onClose={() => setArchive(false)} onChanged={() => void load()} onOpen={(id) => { setArchive(false); setOpen(id); }} /> : null}
    </>
  );
}

function ColumnView({ col, edit, colEdit, price, company, onViewers, onCopy, onHover, onOpen, onMore, composer, onComposer, onCreated, call, setErr }: {
  col: Column; edit: boolean; colEdit: boolean; price: boolean; company: boolean; onViewers: () => void; onCopy?: (k: CardSummary) => void; onHover: () => void; onOpen: (id: number) => void; onMore: () => void;
  composer: { files: File[] } | null; onComposer: (v: { files: File[] } | null) => void; onCreated: () => void;
  call: (fn: () => Promise<unknown>) => Promise<void>; setErr: (s: string | null) => void;
}) {
  const s = useSortable({ id: cid(col.id), data: { type: 'column' }, disabled: !colEdit });
  const [rename, setRename] = useState<string | null>(null);
  const style = { transform: CSS.Translate.toString(s.transform), transition: s.transition };
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 300) onMore();
  };
  const saveName = async () => {
    const name = (rename ?? '').trim(); setRename(null);
    if (name && name !== col.name) await call(() => api('/api/board/columns', { method: 'POST', json: { action: 'rename', columnId: col.id, name } }));
  };
  return (
    <section ref={s.setNodeRef} style={style} onMouseEnter={onHover} data-board-column={col.id}
      className={clsx('flex max-h-[calc(100dvh-210px)] min-h-[120px] w-[calc((100vw-40px)/2)] max-sm:max-h-[calc(100dvh-175px)] shrink-0 snap-start flex-col sm:w-[272px] rounded-[14px] border border-line bg-surface2', s.isDragging && 'opacity-40')}>
      <header className={clsx('flex items-start gap-1 px-2 pb-1 pt-2 sm:px-3 sm:pt-2.5', colEdit && 'cursor-grab active:cursor-grabbing')} {...(colEdit ? { ...s.attributes, ...s.listeners } : {})}>
        {rename !== null ? (
          <input autoFocus value={rename} onChange={(e) => setRename(e.target.value)} onBlur={() => void saveName()}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setRename(null); }}
            onPointerDown={(e) => e.stopPropagation()} aria-label="Баганын нэр" data-column-rename
            className="h-8 min-w-0 flex-1 rounded-lg border border-accent bg-surface px-2 text-[13.5px] font-bold" />
        ) : (
          <h3 className="min-w-0 flex-1 whitespace-pre-wrap py-1 text-[12.5px] font-bold [overflow-wrap:anywhere] sm:text-[13.5px]" onDoubleClick={() => colEdit && setRename(col.name)}>{col.name}</h3>
        )}
        {col.resetsDate ? <span className="shrink-0 py-1 text-[12px]" title="Энэ баганад орохоор картын огноо тухайн өдрөөр шинэчлэгдэнэ" data-column-resets>📅</span> : null}
        {col.marksOrdered ? <span className="shrink-0 py-1 text-[12px]" title="ERP бараатай карт энэ баганад орохоор «Бараа татах»-д «Захиалсан» болно" data-column-ordered>🚚</span> : null}
        <span className="shrink-0 py-1 text-[12px] font-semibold text-muted tabular-nums" data-column-total>{col.total}</span>
        {colEdit ? <ColumnMenu col={col} company={company} onRename={() => setRename(col.name)} onViewers={col.viewers ? onViewers : undefined} call={call} setErr={setErr} /> : null}
      </header>
      {col.viewers ? (
        <button type="button" onClick={onViewers} data-column-viewers={col.viewers.length}
          className="mx-2 mb-1 rounded-lg px-1.5 py-1 text-left text-[11.5px] font-semibold text-muted hover:bg-surface [overflow-wrap:anywhere]">
          {col.viewers.length ? `👁 ${col.viewers.map((v) => v.name).join(', ')}` : '🔒 Зөвхөн та харна — хүн сонгох'}
        </button>
      ) : null}
      <div className="flex min-h-[8px] flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1 sm:gap-2 sm:px-2" onScroll={onScroll} data-column-cards>
        <SortableContext items={col.cards.map((k) => kid(k.id))} strategy={verticalListSortingStrategy}>
          {col.cards.map((k) => <CardItem key={k.id} card={k} edit={edit} price={price} onOpen={() => onOpen(k.id)} onCopy={onCopy ? () => onCopy(k) : undefined} />)}
        </SortableContext>
        {col.cards.length < col.total ? <button type="button" onClick={onMore} className="py-2 text-[12.5px] font-semibold text-muted">… дахиад {col.total - col.cards.length}</button> : null}
      </div>
      {edit ? <Composer columnId={col.id} company={company} price={price} state={composer} onState={onComposer} onCreated={onCreated} setErr={setErr} /> : null}
    </section>
  );
}

function ColumnMenu({ col, company, onRename, onViewers, call, setErr }: { col: Column; company: boolean; onRename: () => void; onViewers?: () => void; call: (fn: () => Promise<unknown>) => Promise<void>; setErr: (s: string | null) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative shrink-0" onPointerDown={(e) => e.stopPropagation()}>
      <button type="button" aria-label="Баганын цэс" data-column-menu onClick={() => setOpen((v) => !v)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-surface">⋯</button>
      {open ? (
        <div className="absolute right-0 top-9 z-20 flex w-56 flex-col rounded-xl border border-line bg-surface p-1 text-[13px] shadow-pop" onMouseLeave={() => setOpen(false)}>
          <button type="button" className="rounded-lg px-3 py-2 text-left hover:bg-surface2" onClick={() => { setOpen(false); onRename(); }}>✏️ Нэр солих</button>
          <button type="button" data-column-resets-toggle className="rounded-lg px-3 py-2 text-left hover:bg-surface2" onClick={() => {
            setOpen(false);
            void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'resetsDate', columnId: col.id, on: !col.resetsDate } }));
          }}>{col.resetsDate ? '📅 Огноо шинэчлэхээ болих' : '📅 Орохоор огноо шинэчлэгдэнэ'}</button>
          {company ? <button type="button" data-column-ordered-toggle className="rounded-lg px-3 py-2 text-left hover:bg-surface2" onClick={() => {
            setOpen(false);
            void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'marksOrdered', columnId: col.id, on: !col.marksOrdered } }));
          }}>{col.marksOrdered ? '🚚 «Захиалсан» болгохоо болих' : '🚚 Орохоор «Захиалсан» болно'}</button> : null}
          {onViewers ? <button type="button" data-column-viewers-menu className="rounded-lg px-3 py-2 text-left hover:bg-surface2" onClick={() => { setOpen(false); onViewers(); }}>👁 Хэнд харагдах</button> : null}
          <button type="button" data-column-remove className="rounded-lg px-3 py-2 text-left text-bad-ink hover:bg-bad-soft" onClick={() => {
            setOpen(false);
            if (col.total) { setErr(`«${col.name}» баганад ${col.total} карт байна — эхлээд өөр багана руу зөөнө үү`); return; }
            if (confirm(`«${col.name}» баганыг устгах уу?`)) void call(() => api('/api/board/columns', { method: 'POST', json: { action: 'remove', columnId: col.id } }));
          }}>🗑 Багана устгах</button>
        </div>
      ) : null}
    </div>
  );
}

function CardItem({ card, edit, price, onOpen, onCopy }: { card: CardSummary; edit: boolean; price: boolean; onOpen: () => void; onCopy?: () => void }) {
  const s = useSortable({ id: kid(card.id), data: { type: 'card' }, disabled: !edit });
  return (
    <div ref={s.setNodeRef} style={{ transform: CSS.Translate.toString(s.transform), transition: s.transition }} {...s.attributes} {...s.listeners}
      onClick={() => { if (Date.now() - lastDrag > 250) onOpen(); }} data-board-card={card.id} className={clsx('cursor-pointer touch-manipulation', s.isDragging && 'opacity-30')}>
      <CardFace card={card} price={price} onCopy={onCopy} />
    </div>
  );
}

/** Карт: огноо (тод), зураг (Trello шиг дунд хэмжээ, бүтэн харагдана), нэр, тэмдгүүд, «⧉ Copy» */
export function CardFace({ card, price, onCopy }: { card: CardSummary; price: boolean; onCopy?: () => void }) {
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <article className="overflow-hidden rounded-[12px] border border-line bg-surface shadow-card hover:border-accent/60">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {card.cover ? <img src={card.cover.sm} alt="" loading="lazy" draggable={false} data-card-cover className="block max-h-[64px] w-full bg-surface2 object-contain sm:max-h-[150px]" style={{ aspectRatio: `${card.cover.w} / ${card.cover.h}` }} /> : null}
      <div className="flex flex-col gap-1 px-2 py-1.5 sm:gap-1.5 sm:px-2.5 sm:py-2">
        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded-md bg-surface2 px-1.5 py-0.5 text-[11px] font-extrabold tabular-nums text-ink sm:text-[12px]" data-card-date><span className="max-sm:hidden">📅 </span>{ubDay(card.date)}</span>
          {onCopy ? (
            <button type="button" data-card-copy title="Өөр баганад хуулах" onPointerDown={stop} onTouchStart={stop} onKeyDown={stop}
              onClick={(e) => { e.stopPropagation(); onCopy(); }}
              className="ml-auto rounded-md border border-line px-1.5 py-0.5 text-[11px] font-bold text-muted hover:bg-surface2 hover:text-ink">⧉ Copy</button>
          ) : null}
        </div>
        {card.title ? <p className="whitespace-pre-wrap text-[12px] leading-snug [overflow-wrap:anywhere] max-sm:line-clamp-2 sm:text-[13px]">{card.title}</p> : null}
        {card.code ? <span className="text-[11px] font-semibold text-muted [overflow-wrap:anywhere]" data-card-code>🏷 {card.code}</span> : null}
        {card.stock ? <div><StockBadge s={card.stock} /></div> : null}
        {card.isNew || card.qty !== null || (price && (card.price || card.cargo)) || card.receipt || card.images > 1 || card.comments || card.hasNote || card.link || card.links?.length ? <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-semibold text-muted sm:text-[11.5px]">
          {card.isNew ? <span className="rounded-md bg-accent px-1.5 py-0.5 text-on-accent">ШИНЭ БАРАА</span> : null}
          {card.qty !== null ? <span className="tabular-nums">× {card.qty}</span> : null}
          {price && card.price ? <span className="min-w-0 text-ink [overflow-wrap:anywhere]" data-card-price>¥ {card.price}</span> : null}
          {price && card.cargo ? <span className="min-w-0 [overflow-wrap:anywhere]">🚚 {card.cargo}</span> : null}
          {card.receipt ? <span className="text-ok-ink" data-card-received>✅ Орлого {card.receipt.qty ?? ''}</span> : null}
          {card.images > 1 ? <span>🖼 {card.images}</span> : null}
          {card.comments ? <span>💬 {card.comments}</span> : null}
          {card.hasNote ? <span title="Тайлбартай">📝</span> : null}
          {(card.links?.length ?? (card.link ? 1 : 0)) ? <span title="Линктэй">🔗{(card.links?.length ?? 0) > 1 ? ` ${card.links!.length}` : ''}</span> : null}
        </div> : null}
      </div>
    </article>
  );
}

/** «⧉ Copy»: багана сонгоход тэр баганын доод талд шинэ карт (нэр, тоо, линк, тайлбар, үнэ, зураг), огноо өнөөдөр */
function CopyDialog({ card, columns, onClose, onDone }: { card: CardSummary; columns: Column[]; onClose: () => void; onDone: (name: string) => void }) {
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const go = async (c: Column) => {
    setBusy(c.id); setErr(null);
    try { await api('/api/board/cards', { method: 'POST', json: { action: 'copy', cardId: card.id, columnId: c.id } }); onDone(c.name); } catch (e) { setErr(msg(e)); setBusy(null); }
  };
  return (
    <Modal open onClose={onClose} title="⧉ Хаана хуулах вэ?" subtitle={card.title ? `«${card.title.length > 80 ? card.title.slice(0, 80) + '…' : card.title}»` : 'Зурагтай карт'}>
      <div className="flex flex-col gap-1.5 p-4" data-copy-dialog>
        {err ? <Notice>{err}</Notice> : null}
        {columns.map((c) => (
          <button key={c.id} type="button" disabled={busy !== null} onClick={() => void go(c)} data-copy-to={c.id}
            className="flex min-h-11 items-center gap-2 rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-[13.5px] font-bold hover:border-accent hover:bg-surface2 disabled:opacity-60">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c.name}</span>
            {c.id === card.columnId ? <span className="shrink-0 text-[11.5px] font-semibold text-muted">одоо энд</span> : null}
            {busy === c.id ? <span className="shrink-0 text-[12px] text-muted">…</span> : null}
          </button>
        ))}
      </div>
    </Modal>
  );
}

/** «+ Карт нэмэх»: бичээд Enter; Ctrl+V-ээр зураг; файл чирж оруулна */
interface ProductHit { id: number; code: string; name: string; thumb: string | null; prev?: boolean; stock?: StockBrief | null }

/** «+ Карт нэмэх»: бичээд Enter (шинэ бараа); компанийн самбарт код/нэр бичихэд ERP-ийн бараа зурагтай гарна → сонгоход ERP нэрээр */
function Composer({ columnId, company, price, state, onState, onCreated, setErr }: { columnId: number; company: boolean; price: boolean; state: { files: File[] } | null; onState: (v: { files: File[] } | null) => void; onCreated: () => void; setErr: (s: string | null) => void }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [hits, setHits] = useState<ProductHit[]>([]);
  const reqId = useRef(0);
  const files = useMemo(() => state?.files ?? [], [state]);
  useEffect(() => {
    const t = title.trim();
    if (!company || t.length < 2 || t.includes('\n') || t.length > 60) { setHits([]); return; }
    const id = ++reqId.current;
    const h = setTimeout(() => {
      api<{ items: ProductHit[] }>(`/api/board/products?${new URLSearchParams({ columnId: String(columnId), q: t })}`)
        .then((r) => { if (id === reqId.current) setHits(r.items); }).catch(() => undefined);
    }, 250);
    return () => clearTimeout(h);
  }, [title, company, columnId]);
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  useEffect(() => { if (state) setTimeout(() => ref.current?.focus(), 0); }, [state]);
  if (!state) return <button type="button" data-card-add onClick={() => onState({ files: [] })} className="m-2 mt-1 flex h-9 items-center gap-1.5 rounded-lg px-2 text-[13px] font-semibold text-muted hover:bg-surface">＋ Карт нэмэх</button>;
  const submit = async (productId?: number, isNew = false) => {
    const t = title.trim();
    if (!t && !files.length && !productId) { onState(null); return; }
    if (isNew && !t && !files.length) { setErr('Шинэ барааны нэрийг бичнэ үү (эсвэл зураг Ctrl+V)'); return; }
    setBusy(true);
    try {
      const r = await api<{ id: number }>('/api/board/cards', { method: 'POST', json: productId ? { action: 'add', columnId, productId, withImage: files.length > 0 } : { action: 'add', columnId, title: t, withImage: files.length > 0, ...(isNew ? { isNew: true } : {}) } });
      for (const f of files) await uploadImage(r.id, f);
      setTitle(''); setHits([]); onState({ files: [] }); setErr(null); onCreated();
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const addFiles = (fs: File[]) => { if (fs.length) onState({ files: [...files, ...fs].slice(0, 10) }); };
  return (
    <div className="flex flex-col gap-2 p-2 pt-1" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const fs = imagesFrom(e.dataTransfer); if (fs.length) { e.preventDefault(); addFiles(fs); } }} data-card-composer>
      {urls.length ? (
        <div className="flex flex-wrap gap-1.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {urls.map((u, i) => <img key={u} src={u} alt="" className="h-16 w-16 rounded-lg object-cover" onClick={() => onState({ files: files.filter((_, j) => j !== i) })} title="Хасах" />)}
        </div>
      ) : null}
      <textarea ref={ref} value={title} onChange={(e) => setTitle(e.target.value)} rows={3} maxLength={500} disabled={busy}
        onPaste={(e) => { const fs = imagesFrom(e.clipboardData); if (fs.length) { e.preventDefault(); addFiles(fs); } }}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(); } if (e.key === 'Escape') onState(null); }}
        placeholder={company ? 'Барааны код, нэр… (Ctrl+V — зураг)' : 'Барааны нэр, тайлбар… (Ctrl+V — зураг)'} aria-label="Картын нэр" data-card-title-input
        className="w-full resize-none rounded-[10px] border border-line bg-surface px-2.5 py-2 text-[13px] shadow-card focus:border-accent focus:outline-none" />
      {hits.length ? (
        <ul className="flex flex-col gap-1 rounded-[10px] border border-line bg-surface p-1 shadow-pop" data-product-hits>
          <li className="px-1.5 pt-0.5 text-[11px] font-semibold text-muted">ERP-ийн бараа — дарахад ERP нэрээр:</li>
          {hits.map((h) => (
            <li key={h.id}>
              <button type="button" disabled={busy} onClick={() => void submit(h.id)} data-product-hit={h.id}
                className="flex w-full items-start gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-surface2 disabled:opacity-60">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {h.thumb ? <img src={h.thumb} alt="" className="h-10 w-10 shrink-0 rounded-md object-cover" /> : <span className="h-10 w-10 shrink-0 rounded-md bg-surface2" />}
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[12.5px] font-semibold leading-snug [overflow-wrap:anywhere]">{h.name}</span>
                  <span className="text-[11px] text-muted [overflow-wrap:anywhere]">🏷 {h.code}{h.prev ? <b className="text-info" data-hit-prev> · ↻ өмнөх картаас</b> : null}</span>
                  {price && h.stock ? <span><StockBadge s={h.stock} /></span> : null}
                </span>
              </button>
            </li>
          ))}
          <li className="px-1.5 pb-0.5 text-[11px] text-muted">ERP-д огт байхгүй бол «🆕 Шинэ бараа»</li>
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="primary" loading={busy} onClick={() => void submit()} data-card-save>Карт нэмэх</Button>
        {company ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => void submit(undefined, true)} data-card-new title="ERP-д огт байхгүй цоо шинэ бараа — «ШИНЭ БАРАА» тэмдэгтэй">🆕 Шинэ бараа</Button> : null}
        <label className="cursor-pointer rounded-lg px-2 py-1.5 text-[12.5px] font-semibold text-muted hover:bg-surface">🖼 Зураг
          <input type="file" accept="image/*" multiple className="sr-only" onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        </label>
        <button type="button" aria-label="Болих" onClick={() => onState(null)} className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-surface">✕</button>
      </div>
    </div>
  );
}

function AddColumn({ boardId, call }: { boardId: number; call: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [name, setName] = useState<string | null>(null);
  const add = async () => {
    const n = (name ?? '').trim();
    if (!n) { setName(null); return; }
    await call(() => api('/api/board/columns', { method: 'POST', json: { action: 'add', boardId, name: n } }));
    setName('');
  };
  if (name === null) return <button type="button" data-column-add onClick={() => setName('')} className="flex h-11 w-[calc((100vw-40px)/2)] shrink-0 snap-start items-center sm:w-[272px] gap-2 rounded-[14px] border border-dashed border-line bg-surface2/60 px-3 text-[13.5px] font-bold text-muted hover:bg-surface2">＋ Багана нэмэх</button>;
  return (
    <div className="flex w-[calc((100vw-40px)/2)] shrink-0 snap-start flex-col gap-2 rounded-[14px] border border-line bg-surface2 p-2 sm:w-[272px]" data-column-add-form>
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Баганын нэр…" aria-label="Баганын нэр"
        onKeyDown={(e) => { if (e.key === 'Enter') void add(); if (e.key === 'Escape') setName(null); }}
        className="h-10 rounded-[10px] border border-accent bg-surface px-2.5 text-[13.5px]" />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" onClick={() => void add()} data-column-save>Багана нэмэх</Button>
        <button type="button" aria-label="Болих" onClick={() => setName(null)} className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-surface">✕</button>
      </div>
    </div>
  );
}

function ArchiveDialog({ boardId, edit, price, onClose, onChanged, onOpen }: { boardId: number; edit: boolean; price: boolean; onClose: () => void; onChanged: () => void; onOpen: (id: number) => void }) {
  const [page, setPage] = useState(1);
  const [d, setD] = useState<{ total: number; pageSize: number; items: (CardSummary & { archivedAt: string; archivedByName: string | null })[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<NonNullable<typeof d>>(`/api/board/${boardId}?archived=${page}`).then(setD).catch((e) => setErr(msg(e))), [boardId, page]);
  useEffect(() => { void load(); }, [load]);
  const restore = async (id: number) => {
    try { await api(`/api/board/cards/${id}`, { method: 'POST', json: { action: 'restore' } }); await load(); onChanged(); } catch (e) { setErr(msg(e)); }
  };
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;
  return (
    <Modal open onClose={onClose} title="🗄 Архивласан картууд" subtitle={d ? `${d.total} карт` : undefined}>
      <div className="flex flex-col gap-2 p-4" data-board-archive-list>
        {err ? <Notice>{err}</Notice> : null}
        {d && !d.items.length ? <p className="py-6 text-center text-muted">Архив хоосон.</p> : null}
        {d?.items.map((k) => (
          <div key={k.id} className="flex items-start gap-2">
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onOpen(k.id)}><CardFace card={k} price={price} /></button>
            <div className="flex w-[104px] shrink-0 flex-col gap-1 text-[11.5px] text-muted">
              <span className="[overflow-wrap:anywhere]">{ubDateTime(k.archivedAt)} · {k.archivedByName}</span>
              {edit ? <Button size="sm" onClick={() => void restore(k.id)} data-card-restore>↩ Сэргээх</Button> : null}
            </div>
          </div>
        ))}
        {pages > 1 ? (
          <div className="flex items-center justify-center gap-2 pt-2">
            <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</Button>
            <span className="text-[13px] text-muted">{page} / {pages}</span>
            <Button size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>›</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

const ROLE_LABEL: Record<string, string> = { PURCHASER: 'Бараа захиалга', MARKETING: 'Маркетинг', MARKETING_LEAD: 'Ахлах маркетинг', WAREHOUSE: 'Агуулах', ADMIN: 'Админ' };

/** #229b: «👁 Хэнд харагдах» — Супер админ багана бүрт хүмүүсийг сонгоно (Супер админ үргэлж харна) */
function ViewersDialog({ col, onClose, onSaved }: { col: Column; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState<{ users: { id: string; name: string; roles: string[] }[]; selected: string[] } | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<NonNullable<typeof d>>('/api/board/columns', { method: 'POST', json: { action: 'viewers', columnId: col.id } })
      .then((r) => { setD(r); setSel(new Set(r.selected)); }).catch((e) => setErr(msg(e)));
  }, [col.id]);
  const save = async () => {
    setBusy(true); setErr(null);
    try { await api('/api/board/columns', { method: 'POST', json: { action: 'setViewers', columnId: col.id, userIds: [...sel] } }); onSaved(); } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const list = (d?.users ?? []).filter((u) => !q.trim() || u.name.toLowerCase().includes(q.trim().toLowerCase()));
  const toggle = (id: string) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <Modal open onClose={onClose} title={`👁 «${col.name}» хэнд харагдах`} subtitle="Сонгосон хүмүүст энэ багана харагдана (компанийн самбарт карт нэмж, засна). Маркетингийнхан «🌐 Бүх бараа»-д багана тус бүрээр харна. Та (Супер админ) үргэлж харна."
      footer={<div className="flex gap-2"><Button variant="primary" loading={busy} disabled={!d} onClick={() => void save()} data-viewers-save>Хадгалах ({sel.size})</Button><Button variant="ghost" onClick={onClose}>Болих</Button></div>}>
      <div className="flex flex-col gap-2 p-4" data-viewers-dialog>
        {err ? <Notice>{err}</Notice> : null}
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Нэрээр хайх…" aria-label="Хайх" className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[13.5px]" />
        {!d ? <p className="py-6 text-center text-muted">Ачаалж байна…</p> : null}
        {d && !d.users.length ? <p className="py-4 text-[13px] text-muted">Сонгох хүн алга. Хэрэглэгч хуудсанд «Бараа захиалгын ажилтан», «Маркетинг», «Агуулах» гэх мэт роль өгнө.</p> : null}
        <div className="flex max-h-[50vh] flex-col overflow-y-auto">
          {list.map((u) => (
            <label key={u.id} className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 hover:bg-surface2" data-viewer-user>
              <input type="checkbox" checked={sel.has(u.id)} onChange={() => toggle(u.id)} className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 text-[13.5px] [overflow-wrap:anywhere]"><b>{u.name}</b> <span className="text-[12px] text-muted">· {u.roles.map((r) => ROLE_LABEL[r]).filter(Boolean).join(', ')}</span></span>
            </label>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/* ───────────── #229d «🔴 Татах» багана (хуучин «Бараа татах» хуудас) ───────────── */

interface ReorderRow {
  id: number; code: string; name: string; thumb: string | null; level: keyof typeof LEVEL; available: number; pace: number; days: number | null;
  order: { qty: number; expectedDay: string } | null; suggestQty?: number; nextOrderDay?: string | null; worstLabel: string | null;
}

function ReorderItemFace({ row, again, padTop }: { row: ReorderRow; again?: boolean; padTop?: boolean }) {
  const lv = LEVEL[row.level];
  return (
    <article className="overflow-hidden rounded-[12px] border border-line bg-surface shadow-card hover:border-accent/60">
      <div className="flex gap-2 p-1.5 sm:p-2">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {row.thumb ? <img src={row.thumb} alt="" draggable={false} className="h-11 w-11 shrink-0 rounded-lg bg-surface2 object-cover sm:h-12 sm:w-12" /> : <span className="h-11 w-11 shrink-0 rounded-lg bg-surface2 sm:h-12 sm:w-12" />}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className={clsx('text-[12px] font-semibold leading-snug [overflow-wrap:anywhere] max-sm:line-clamp-2 sm:text-[12.5px]', padTop && 'pr-6')}>{row.name}</p>
          <span className="text-[11px] text-muted [overflow-wrap:anywhere]">🏷 {row.code}{row.worstLabel ? ` · ${row.worstLabel}` : ''}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1.5 sm:px-2 sm:pb-2">
        <span className={clsx('rounded-md px-1.5 py-0.5 text-[11px] font-bold tabular-nums', lv.cls)}>📦 {row.available}ш{row.days !== null ? ` · ${row.days} хоног` : ''}</span>
        <span className={clsx('rounded-md px-1.5 py-0.5 text-[11px] font-bold', lv.cls)}>{row.order ? `🚚 ${row.order.qty}ш · ${md(row.order.expectedDay)}` : lv.l}</span>
        {again && row.nextOrderDay ? <span className="rounded-md bg-bad px-1.5 py-0.5 text-[11px] font-extrabold text-white">🔴 {md(row.nextOrderDay)} тат{row.suggestQty ? ` ~${row.suggestQty}ш` : ''}</span> : null}
      </div>
    </article>
  );
}

const stop = { onPointerDown: (e: React.SyntheticEvent) => e.stopPropagation(), onTouchStart: (e: React.SyntheticEvent) => e.stopPropagation(), onKeyDown: (e: React.SyntheticEvent) => e.stopPropagation() };

function ReorderItem({ row, again, onOpen, onAdd, onHide, onUnhide, prefix = 'r' }: {
  row: ReorderRow; again: boolean; onOpen: () => void; onAdd: () => void; onHide?: () => void; onUnhide?: () => void; prefix?: 'r' | 'u';
}) {
  const dr = useDraggable({ id: `${prefix}${row.id}`, data: { type: 'reorder', row } });
  return (
    <div ref={dr.setNodeRef} {...dr.attributes} {...dr.listeners} data-reorder-item={row.id}
      onClick={() => { if (Date.now() - lastDrag > 250) onOpen(); }} className={clsx('relative cursor-pointer touch-manipulation', dr.isDragging && 'opacity-30')}>
      <ReorderItemFace row={row} again={again} padTop={!!onHide} />
      {onHide ? (
        <button type="button" title="Татах баганаас нуух (бүх хүнд)" aria-label={`${row.name} — нуух`} data-reorder-hide {...stop}
          onClick={(e) => { e.stopPropagation(); onHide(); }}
          className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-md bg-surface2 text-[12px] hover:bg-bad-soft">🙈</button>
      ) : null}
      {onUnhide ? (
        <button type="button" aria-label={`${row.name} — буцаах`} data-reorder-unhide {...stop}
          onClick={(e) => { e.stopPropagation(); onUnhide(); }}
          className="absolute bottom-1.5 right-10 h-7 rounded-lg border border-line bg-surface px-2 text-[11.5px] font-bold shadow-card">↩ Буцаах</button>
      ) : null}
      <button type="button" title="Баганад карт болгох" aria-label={`${row.name} — баганад нэмэх`} data-reorder-add
        onPointerDown={(e) => e.stopPropagation()} onTouchStart={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onAdd(); }}
        className="absolute bottom-1.5 right-1.5 grid h-7 w-7 place-items-center rounded-lg bg-accent text-[16px] font-bold text-on-accent shadow-card">＋</button>
    </div>
  );
}

/** Самбарын хамгийн зүүн талд: татах шаардлагатай бараа (Татах / Дахин тасрах / Захиалсан). Чирж эсвэл ＋-ээр баганад карт болгоно */
function ReorderColumn({ onAdd, onHideColumn }: { onAdd: (r: ReorderRow) => void; onHideColumn?: () => void }) {
  const [tab, setTab] = useState<'need' | 'again' | 'ordered' | 'hidden'>('need');
  const [q, setQ] = useState(''); const [qd, setQd] = useState('');
  const [d, setD] = useState<{ total: number; page: number; pages: number; counts: { need: number; ordered: number; again?: number; hidden?: number }; rows: ReorderRow[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<ReorderRow | null>(null);
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 300); return () => clearTimeout(t); }, [q]);
  const load = useCallback(async (page = 1) => {
    try {
      const r = await api<NonNullable<typeof d>>(`/api/reorder?${new URLSearchParams({ tab, page: String(page), board: '1', ...(qd ? { q: qd } : {}) })}`);
      setD((prev) => (page > 1 && prev ? { ...r, rows: [...prev.rows, ...r.rows.filter((x) => !prev.rows.some((y) => y.id === x.id))] } : r)); setErr(null);
    } catch (e) { setErr(msg(e)); }
  }, [tab, qd]);
  useEffect(() => { void load(1); }, [load]);
  const post = async (json: Record<string, unknown>) => {
    try { const r = await api('/api/reorder', { method: 'POST', json }); await load(1); return r; } catch (e) { setErr(msg(e)); return null; }
  };
  const tabs: [typeof tab, string][] = [['need', `Татах${d ? ` ${d.counts.need}` : ''}`], ['again', `Дахин тасрах${d?.counts.again !== undefined ? ` ${d.counts.again}` : ''}`], ['ordered', `Захиалсан${d ? ` ${d.counts.ordered}` : ''}`]];
  // #237: «Нуусан» — нуусан бараа байвал (эсвэл сонгогдсон бол) л харагдана
  if (tab === 'hidden' || (d?.counts.hidden ?? 0) > 0) tabs.push(['hidden', `🙈 Нуусан${d?.counts.hidden !== undefined ? ` ${d.counts.hidden}` : ''}`]);
  const hide = async (r: ReorderRow, on: boolean) => {
    try { await api('/api/reorder', { method: 'POST', json: { action: on ? 'hide' : 'unhide', id: r.id } }); await load(1); } catch (e) { setErr(msg(e)); }
  };
  return (
    <section data-reorder-column className="flex max-h-[calc(100dvh-210px)] min-h-[120px] w-[calc((100vw-40px)/2)] shrink-0 snap-start flex-col rounded-[14px] border border-bad/40 bg-bad-soft/40 max-sm:max-h-[calc(100dvh-175px)] sm:w-[272px]">
      <header className="flex flex-col gap-1.5 px-2 pb-1.5 pt-2 sm:px-3 sm:pt-2.5">
        <div className="flex items-start gap-1">
          <h3 className="min-w-0 flex-1 py-1 text-[12.5px] font-bold sm:text-[13.5px]">🔴 Татах</h3>
          <span className="shrink-0 py-1 text-[12px] font-semibold text-muted tabular-nums">{d?.total ?? ''}</span>
          {onHideColumn ? <button type="button" onClick={onHideColumn} data-reorder-hide-column title="Баганыг бүх хүнээс нуух" className="shrink-0 rounded-md px-1.5 py-1 text-[11.5px] font-bold text-muted hover:bg-surface2 hover:text-ink">✕ Нуух</button> : null}
        </div>
        <div className="flex flex-wrap gap-1">
          {tabs.map(([k, l]) => (
            <button key={k} type="button" data-reorder-tab={k} onClick={() => setTab(k)}
              className={clsx('rounded-full border px-2 py-0.5 text-[11px] font-bold', tab === k ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-muted')}>{l}</button>
          ))}
        </div>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Код, нэр…" aria-label="Татах бараа хайх"
          className="h-8 min-w-0 rounded-lg border border-line bg-surface px-2 text-[12.5px]" />
      </header>
      <div className="flex min-h-[8px] flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-2 sm:gap-2 sm:px-2"
        onScroll={(e) => { const el = e.currentTarget; if (d && d.page < d.pages && el.scrollTop + el.clientHeight > el.scrollHeight - 300) void load(d.page + 1); }}>
        {err ? <p className="text-[12px] text-bad-ink">{err}</p> : null}
        {d?.rows.map((r) => <ReorderItem key={r.id} row={r} again={tab === 'again'} onOpen={() => setOpen(r)} onAdd={() => onAdd(r)}
          onHide={tab !== 'hidden' ? () => void hide(r, true) : undefined} onUnhide={tab === 'hidden' ? () => void hide(r, false) : undefined} />)}
        {d && d.page < d.pages ? <button type="button" onClick={() => void load(d.page + 1)} className="py-2 text-[12.5px] font-semibold text-muted">… дахиад</button> : null}
        {d && !d.rows.length ? <p className="py-4 text-center text-[12px] text-muted">{tab === 'need' ? 'Татах бараа алга ✓' : tab === 'again' ? 'Дахин тасрах бараа алга ✓' : tab === 'hidden' ? 'Нуусан бараа алга' : 'Хоосон'}</p> : null}
      </div>
      {open ? <ReorderDialog row={{ id: open.id, name: open.name, code: open.code }} sub="бараа татах" detailUrl={`/api/reorder?view=detail&id=${open.id}`} onClose={() => { setOpen(null); void load(1); }} post={post} /> : null}
    </section>
  );
}

/** #237 (эзэн): самбарын хамгийн ард — одоо бүүстгүй (Барааны гарцад бүүст 0) идэвхтэй бүх бараа, үлдэгдэл ихээс бага. Чирж эсвэл ＋-ээр карт болгоно */
function UnboostedColumn({ onAdd }: { onAdd: (r: ReorderRow) => void }) {
  const [q, setQ] = useState(''); const [qd, setQd] = useState('');
  const [d, setD] = useState<{ total: number; page: number; pages: number; rows: ReorderRow[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<ReorderRow | null>(null);
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 300); return () => clearTimeout(t); }, [q]);
  const load = useCallback(async (page = 1) => {
    try {
      const r = await api<NonNullable<typeof d>>(`/api/reorder?${new URLSearchParams({ view: 'unboosted', page: String(page), ...(qd ? { q: qd } : {}) })}`);
      setD((prev) => (page > 1 && prev ? { ...r, rows: [...prev.rows, ...r.rows.filter((x) => !prev.rows.some((y) => y.id === x.id))] } : r)); setErr(null);
    } catch (e) { setErr(msg(e)); }
  }, [qd]);
  useEffect(() => { void load(1); }, [load]);
  const post = async (json: Record<string, unknown>) => {
    try { return await api('/api/reorder', { method: 'POST', json }); } catch (e) { setErr(msg(e)); return null; }
  };
  return (
    <section data-unboosted-column className="flex max-h-[calc(100dvh-210px)] min-h-[120px] w-[calc((100vw-40px)/2)] shrink-0 snap-start flex-col rounded-[14px] border border-line bg-surface2 max-sm:max-h-[calc(100dvh-175px)] sm:w-[272px]">
      <header className="flex flex-col gap-1.5 px-2 pb-1.5 pt-2 sm:px-3 sm:pt-2.5">
        <div className="flex items-start gap-1">
          <h3 className="min-w-0 flex-1 py-1 text-[12.5px] font-bold sm:text-[13.5px]" title="Барааны гарцад одоо бүүст 0 бараа — үлдэгдэл ихээс бага">💤 Бүүстгүй бараа</h3>
          <span className="shrink-0 py-1 text-[12px] font-semibold text-muted tabular-nums">{d?.total ?? ''}</span>
        </div>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Код, нэр…" aria-label="Бүүстгүй бараа хайх"
          className="h-8 min-w-0 rounded-lg border border-line bg-surface px-2 text-[12.5px]" />
      </header>
      <div className="flex min-h-[8px] flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-2 sm:gap-2 sm:px-2"
        onScroll={(e) => { const el = e.currentTarget; if (d && d.page < d.pages && el.scrollTop + el.clientHeight > el.scrollHeight - 300) void load(d.page + 1); }}>
        {err ? <p className="text-[12px] text-bad-ink">{err}</p> : null}
        {d?.rows.map((r) => <ReorderItem key={r.id} prefix="u" row={r} again={false} onOpen={() => setOpen(r)} onAdd={() => onAdd(r)} />)}
        {d && d.page < d.pages ? <button type="button" onClick={() => void load(d.page + 1)} className="py-2 text-[12.5px] font-semibold text-muted">… дахиад</button> : null}
        {d && !d.rows.length ? <p className="py-4 text-center text-[12px] text-muted">Бүүстгүй бараа алга</p> : null}
      </div>
      {open ? <ReorderDialog row={{ id: open.id, name: open.name, code: open.code }} sub="бүүстгүй бараа" detailUrl={`/api/reorder?view=detail&id=${open.id}`} onClose={() => { setOpen(null); void load(1); }} post={post} /> : null}
    </section>
  );
}

function PickColumnDialog({ title, columns, onClose, onPick }: { title: string; columns: Column[]; onClose: () => void; onPick: (c: Column) => void | Promise<void> }) {
  return (
    <Modal open onClose={onClose} title={title}>
      <div className="flex flex-col gap-1.5 p-4" data-pick-column>
        {!columns.length ? <p className="text-muted">Багана алга.</p> : null}
        {columns.map((c) => (
          <button key={c.id} type="button" onClick={() => void onPick(c)} data-pick-to={c.id}
            className="flex min-h-11 items-center gap-2 rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-[13.5px] font-bold hover:border-accent hover:bg-surface2">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c.name}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
