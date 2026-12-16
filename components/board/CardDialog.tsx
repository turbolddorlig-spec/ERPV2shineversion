'use client';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '@/components/ui/Notice';
import { Select } from '@/components/ui/Select';
import { Lightbox } from '@/components/ui/Lightbox';
import { api, ApiError } from '@/components/ui/api';
import { ItemPicker, type PickLine } from '@/components/stock/ItemPicker';
import { ubDateTime } from '@/lib/format';
import { imagesFrom, isHttp, ubDay, uploadImage, type Rights } from './types';

const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Алдаа гарлаа');

interface Detail {
  card: {
    id: number; boardId: number; columnId: number; columnName: string; date: string; title: string; qty: number | null; link: string; note: string; isNew: boolean;
    createdAt: string; createdByName: string; archivedAt: string | null; version: number;
    receipt: { id: number; qty: number | null; at: string | null; by: string | null } | null;
    price?: string; cargo?: string;
  };
  rights: Rights;
  images: { id: number; sm: string; md: string; lg: string; w: number; h: number }[];
  comments: { id: number; userName: string; text: string; createdAt: string }[];
  history: { id: number; action: string; actorName: string; at: string; details: Record<string, unknown> | null }[];
}
type Form = { title: string; qty: string; link: string; note: string; price: string; cargo: string; isNew: boolean };
const formOf = (c: Detail['card']): Form => ({ title: c.title, qty: c.qty === null ? '' : String(c.qty), link: c.link, note: c.note, price: c.price ?? '', cargo: c.cargo ?? '', isNew: c.isNew });

const ACTION: Record<string, string> = {
  'board.card_added': 'Карт нэмсэн', 'board.card_updated': 'Зассан', 'board.card_moved': 'Зөөсөн', 'board.card_archived': 'Архивласан',
  'board.card_restored': 'Сэргээсэн', 'board.image_added': 'Зураг нэмсэн', 'board.image_removed': 'Зураг хассан', 'board.image_cover': 'Нүүр зураг сольсон',
  'board.card_receipt': 'Агуулахын орлого үүсгэсэн',
};
function histText(h: Detail['history'][number]) {
  const d = h.details ?? {};
  if (h.action === 'board.card_moved') return `«${String(d.from ?? '')}» → «${String(d.to ?? '')}»`;
  if (h.action === 'board.card_updated') return Object.keys((d.changes ?? {}) as object).join(', ');
  if (h.action === 'board.card_receipt') return `№${String(d.receiptId ?? '')} · ${String(d.qty ?? '')}`;
  if (h.action === 'board.card_added') return String(d.column ?? '');
  return '';
}

/** Картын дэлгэрэнгүй: зураг (Ctrl+V), талбарууд, зөөх, архив, агуулахын орлого, сэтгэгдэл, түүх */
export function CardDialog({ cardId, columns, onClose, onChanged }: { cardId: number; columns?: { id: number; name: string }[]; onClose: () => void; onChanged: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [f, setF] = useState<Form | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [receipt, setReceipt] = useState(false);

  const load = useCallback(async (resetForm = false) => {
    try {
      const r = await api<Detail>(`/api/board/cards/${cardId}`);
      setD(r); if (resetForm) setF(formOf(r.card)); setErr(null);
    } catch (e) { setErr(msg(e)); }
  }, [cardId]);
  useEffect(() => { void load(true); }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, after?: string) => {
    setBusy(key); setErr(null); setOk(null);
    try { await fn(); if (after) setOk(after); await load(); onChanged(); } catch (e) { setErr(msg(e)); } finally { setBusy(null); }
  };
  const addImages = (files: File[]) => run('img', async () => { for (const file of files) await uploadImage(cardId, file); }, files.length > 1 ? `${files.length} зураг нэмэгдлээ` : 'Зураг нэмэгдлээ');

  const edit = !!d?.rights.edit && !d.card.archivedAt;
  // Цонх нээлттэй үед Ctrl+V → энэ картад зураг
  useEffect(() => {
    if (!edit) return;
    const onPaste = (e: ClipboardEvent) => { const fs = imagesFrom(e.clipboardData); if (fs.length) { e.preventDefault(); void addImages(fs); } };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, cardId]);

  const dirty = !!(d && f) && JSON.stringify(formOf(d.card)) !== JSON.stringify(f);
  const save = () => f && run('save', async () => {
    await api(`/api/board/cards/${cardId}`, { method: 'PATCH', json: { title: f.title, qty: f.qty, link: f.link, note: f.note, isNew: f.isNew, ...(d?.rights.price ? { price: f.price, cargo: f.cargo } : {}) } });
    const r = await api<Detail>(`/api/board/cards/${cardId}`); setF(formOf(r.card));
  }, 'Хадгаллаа');

  const close = () => { if (dirty && !confirm('Хадгалаагүй өөрчлөлт байна. Хаах уу?')) return; onClose(); };
  const c = d?.card;
  return (
    <Modal open onClose={close} size="xl" title={c ? (c.title.split('\n')[0]!.slice(0, 80) || `Карт #${c.id}`) : 'Карт'}
      subtitle={c ? `📅 ${ubDay(c.date)} · «${c.columnName}» · ${c.createdByName} · үүсгэсэн ${ubDateTime(c.createdAt)}${c.archivedAt ? ' · 🗄 Архивласан' : ''}` : undefined}>
      <div className="flex flex-col gap-4 p-4 md:flex-row" data-card-dialog>
        {!d || !f || !c ? <p className="py-8 text-center text-muted">{err ?? 'Ачаалж байна…'}</p> : (
          <>
            <div className="flex min-w-0 flex-1 flex-col gap-3">
              {err ? <Notice>{err}</Notice> : null}
              {ok ? <Notice tone="ok">{ok}</Notice> : null}
              {/* Зураг */}
              <section className="flex flex-col gap-2" data-card-images>
                {d.images.length ? (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {d.images.map((im, i) => (
                      <div key={im.id} className="group relative overflow-hidden rounded-xl border border-line bg-surface2">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={im.md} alt="" className="aspect-square w-full cursor-zoom-in object-cover" onClick={() => setZoom(i)} />
                        {i === 0 ? <span className="absolute left-1.5 top-1.5 rounded-md bg-ink/70 px-1.5 py-0.5 text-[11px] font-bold text-white">Нүүр</span> : null}
                        {edit ? (
                          <div className="absolute inset-x-1.5 bottom-1.5 flex gap-1">
                            {i > 0 ? <button type="button" className="rounded-md bg-surface/90 px-1.5 py-0.5 text-[11px] font-bold" onClick={() => void run('img', () => api(`/api/board/images/${im.id}`, { method: 'POST', json: { action: 'cover' } }))}>Нүүр болгох</button> : null}
                            <button type="button" aria-label="Зураг устгах" className="ml-auto rounded-md bg-surface/90 px-1.5 py-0.5 text-[11px] font-bold text-bad-ink" onClick={() => { if (confirm('Зургийг хасах уу?')) void run('img', () => api(`/api/board/images/${im.id}`, { method: 'POST', json: { action: 'delete' } })); }}>🗑</button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                {edit ? (
                  <label className="flex cursor-pointer flex-wrap items-center gap-2 rounded-xl border border-dashed border-line px-3 py-3 text-[13px] text-muted hover:bg-surface2"
                    onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const fs = imagesFrom(e.dataTransfer); if (fs.length) { e.preventDefault(); void addImages(fs); } }}>
                    {busy === 'img' ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent" /> : '🖼'}
                    <span className="min-w-0 flex-1">Зураг нэмэх — <b>Ctrl+V</b> дарах, файл чирж оруулах эсвэл энд дарж сонгох</span>
                    <input type="file" accept="image/*" multiple className="sr-only" onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ''; if (fs.length) void addImages(fs); }} />
                  </label>
                ) : null}
              </section>
              {/* Талбарууд */}
              <section className="grid gap-2.5 sm:grid-cols-2" data-card-fields>
                <label className="flex flex-col gap-1 sm:col-span-2 text-[12.5px] font-semibold text-muted">Нэр / тайлбар
                  <textarea value={f.title} disabled={!edit} onChange={(e) => setF({ ...f, title: e.target.value })} rows={3} maxLength={500} data-card-title
                    className="resize-y rounded-[10px] border border-line bg-surface px-3 py-2 text-[14px] font-normal text-ink disabled:bg-surface2" />
                </label>
                <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted">Тоо
                  <input value={f.qty} disabled={!edit} inputMode="numeric" onChange={(e) => setF({ ...f, qty: e.target.value.replace(/\D/g, '').slice(0, 8) })} data-card-qty
                    className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[14px] font-normal text-ink disabled:bg-surface2" />
                </label>
                <label className="flex items-center gap-2 self-end pb-2 text-[13.5px] font-semibold">
                  <input type="checkbox" checked={f.isNew} disabled={!edit} onChange={(e) => setF({ ...f, isNew: e.target.checked })} className="h-4 w-4" data-card-isnew /> ШИНЭ БАРАА
                </label>
                {d.rights.price ? (
                  <>
                    <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted"><span title="Үнэ, каргог маркетинг, агуулах харахгүй">💴 Үнэ (юань) 🔒</span>
                      <input value={f.price} disabled={!edit} maxLength={500} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder="ж: 200ш — 399ю" data-card-price-input
                        className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[14px] font-normal text-ink disabled:bg-surface2" />
                    </label>
                    <label className="flex flex-col gap-1 text-[12.5px] font-semibold text-muted"><span title="Үнэ, каргог маркетинг, агуулах харахгүй">🚚 Карго 🔒</span>
                      <input value={f.cargo} disabled={!edit} maxLength={300} onChange={(e) => setF({ ...f, cargo: e.target.value })} placeholder="ж: 2ш — 20,000₮"
                        className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[14px] font-normal text-ink disabled:bg-surface2" />
                    </label>
                  </>
                ) : null}
                <label className="flex flex-col gap-1 sm:col-span-2 text-[12.5px] font-semibold text-muted">🔗 Линк
                  <div className="flex gap-2">
                    <input value={f.link} disabled={!edit} maxLength={1000} onChange={(e) => setF({ ...f, link: e.target.value })} placeholder="https://…" data-card-link
                      className="h-10 min-w-0 flex-1 rounded-[10px] border border-line bg-surface px-3 text-[14px] font-normal text-ink disabled:bg-surface2" />
                    {isHttp(c.link) ? <a href={c.link} target="_blank" rel="noopener noreferrer" className="grid h-10 shrink-0 place-items-center rounded-[10px] border border-line px-3 text-[13px] font-bold text-ink hover:bg-surface2">Нээх ↗</a> : null}
                    {c.link ? <button type="button" className="h-10 shrink-0 rounded-[10px] border border-line px-3 text-[13px] font-bold hover:bg-surface2" onClick={() => { void navigator.clipboard?.writeText(c.link); setOk('Линк хууллаа'); }}>Хуулах</button> : null}
                  </div>
                </label>
                <label className="flex flex-col gap-1 sm:col-span-2 text-[12.5px] font-semibold text-muted">📝 Тэмдэглэл
                  <textarea value={f.note} disabled={!edit} onChange={(e) => setF({ ...f, note: e.target.value })} rows={3} maxLength={5000} data-card-note
                    className="resize-y rounded-[10px] border border-line bg-surface px-3 py-2 text-[14px] font-normal text-ink disabled:bg-surface2" />
                </label>
              </section>
              {edit ? <div className="flex gap-2"><Button variant="primary" disabled={!dirty} loading={busy === 'save'} onClick={() => void save()} data-card-update>Хадгалах</Button>{dirty ? <Button variant="ghost" onClick={() => setF(formOf(c))}>Буцаах</Button> : null}</div> : null}
              {/* Агуулахын орлого */}
              {c.receipt ? (
                <Notice tone="ok">✅ Агуулахын орлого №{c.receipt.id} · {c.receipt.qty ?? ''} ширхэг · {c.receipt.by} · {ubDateTime(c.receipt.at)}</Notice>
              ) : d.rights.receipt ? (
                receipt ? <ReceiptForm cardId={c.id} onDone={(t) => { setReceipt(false); void load(); onChanged(); setOk(t); }} onCancel={() => setReceipt(false)} />
                  : <div><Button onClick={() => setReceipt(true)} data-card-receipt>📥 Агуулахын орлого</Button></div>
              ) : null}
            </div>
            <aside className="flex w-full flex-col gap-3 md:w-[300px] md:shrink-0">
              {edit && columns?.length ? (
                <Select id="card-move" label="Багана руу зөөх" value={c.columnId} data-card-move
                  onChange={(e) => { const to = Number(e.target.value); if (to !== c.columnId) void run('move', () => api('/api/board/cards', { method: 'POST', json: { action: 'move', cardId: c.id, columnId: to, index: 1_000_000 } }), 'Зөөлөө'); }}>
                  {columns.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </Select>
              ) : null}
              {d.rights.edit ? (
                c.archivedAt
                  ? <Button onClick={() => void run('arch', () => api(`/api/board/cards/${c.id}`, { method: 'POST', json: { action: 'restore' } }), 'Сэргээлээ')} loading={busy === 'arch'} data-card-restore>↩ Сэргээх</Button>
                  : <Button variant="ghost" onClick={() => { if (confirm('Картыг архивлах уу? (Архиваас дахин сэргээж болно)')) void run('arch', async () => { await api(`/api/board/cards/${c.id}`, { method: 'POST', json: { action: 'archive' } }); onClose(); }); }} loading={busy === 'arch'} data-card-archive>🗄 Архивлах</Button>
              ) : null}
              {d.rights.edit || d.rights.receipt ? (
                <section className="flex flex-col gap-2" data-card-comments>
                  <h4 className="text-[13px] font-bold">💬 Сэтгэгдэл</h4>
                  {d.comments.map((m) => (
                    <div key={m.id} className="rounded-xl bg-surface2 px-3 py-2 text-[13px]">
                      <div className="text-[11.5px] font-semibold text-muted">{m.userName} · {ubDateTime(m.createdAt)}</div>
                      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</p>
                    </div>
                  ))}
                  {d.rights.edit ? (
                    <div className="flex flex-col gap-1.5">
                      <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2} maxLength={2000} placeholder="Сэтгэгдэл бичих…" aria-label="Сэтгэгдэл" data-card-comment
                        className="resize-y rounded-[10px] border border-line bg-surface px-3 py-2 text-[13px]" />
                      <Button size="sm" disabled={!comment.trim()} loading={busy === 'cm'} onClick={() => void run('cm', async () => { await api(`/api/board/cards/${c.id}`, { method: 'POST', json: { action: 'comment', text: comment } }); setComment(''); })}>Илгээх</Button>
                    </div>
                  ) : null}
                </section>
              ) : null}
              {d.history.length ? (
                <section className="flex flex-col gap-1" data-card-history>
                  <h4 className="text-[13px] font-bold">🕘 Түүх</h4>
                  {d.history.map((h) => (
                    <p key={h.id} className="text-[12px] text-muted [overflow-wrap:anywhere]">{ubDateTime(h.at)} · <b className="text-ink">{h.actorName}</b> · {ACTION[h.action] ?? h.action} {histText(h)}</p>
                  ))}
                </section>
              ) : null}
            </aside>
          </>
        )}
      </div>
      {zoom !== null && d ? <Lightbox images={d.images.map((im) => ({ src: im.lg, alt: c?.title ?? '', name: c?.title }))} start={zoom} onClose={() => setZoom(null)} /> : null}
    </Modal>
  );
}

/** «📥 Агуулахын орлого» — ERP-ийн бараа сонгож, тоог дуртайгаар (жишээ: 600 ширхэг ирсэн, 2-оор зарагддаг → 300) */
function ReceiptForm({ cardId, onDone, onCancel }: { cardId: number; onDone: (t: string) => void; onCancel: () => void }) {
  const [whs, setWhs] = useState<{ id: number; name: string; isPrimary: boolean }[]>([]);
  const [wh, setWh] = useState('');
  const [lines, setLines] = useState<PickLine[]>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<{ items: { id: number; name: string; isPrimary: boolean }[] }>('/api/stock/warehouses').then((r) => { setWhs(r.items); const p = r.items.find((w) => w.isPrimary) ?? r.items[0]; if (p) setWh(String(p.id)); }).catch((e) => setErr(msg(e)));
  }, []);
  const total = lines.reduce((s, l) => s + l.qty, 0);
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ receiptId: number; qty: number }>(`/api/board/cards/${cardId}`, { method: 'POST', json: { action: 'receipt', warehouseId: Number(wh), lines: lines.map((l) => ({ variantId: l.variantId, qty: l.qty })), note } });
      onDone(`✅ Агуулахын орлого №${r.receiptId} — ${r.qty} ширхэг үлдэгдэлд нэмэгдлээ`);
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-line p-3" data-card-receipt-form>
      <h4 className="text-[14px] font-bold">📥 Агуулахын орлого</h4>
      <p className="text-[12.5px] text-muted">ERP-ийн барааг сонгоод зарагдах нэгжээр тоог оруулна (ж: 600 ширхэг ирсэн, 2-оор зарагддаг бол 300). Нэг картаас нэг удаа.</p>
      {err ? <Notice>{err}</Notice> : null}
      <Select id="receipt-wh" label="Агуулах" value={wh} onChange={(e) => setWh(e.target.value)}>
        {whs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
      </Select>
      <ItemPicker lines={lines} onChange={setLines} stockWarehouseId={wh ? Number(wh) : null} />
      <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Тайлбар (заавал биш)" aria-label="Тайлбар" className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[13.5px]" />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!lines.length || !wh} loading={busy} onClick={() => { if (confirm(`Нийт ${total} ширхэгийг агуулахад орлогодох уу?`)) void submit(); }} data-receipt-save>Орлого үүсгэх ({total})</Button>
        <Button variant="ghost" onClick={onCancel}>Болих</Button>
      </div>
    </section>
  );
}
