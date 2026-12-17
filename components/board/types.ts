/** #229: Бараа татах самбар — клиент талын төрлүүд */
export interface Rights { view: boolean; edit: boolean; price: boolean; receipt: boolean; columns: boolean }
export interface CardSummary {
  id: number; columnId: number; title: string; qty: number | null; link: string; isNew: boolean; hasNote: boolean;
  createdAt: string; createdByName: string;
  /** #229c: картын огноо (шинэчлэгддэг баганад орход өөрчлөгдөнө) */
  date: string;
  cover: { sm: string; md: string; w: number; h: number } | null;
  images: number; comments: number;
  receipt: { id: number; qty: number | null; at: string | null; by: string | null } | null;
  price?: string; cargo?: string;
  boardName?: string; columnName?: string;
  /** #229d: ERP бараа, линкүүд, нөөц (үнэ харах эрхтэнд) */
  productId?: number | null; code?: string | null; links?: string[]; stock?: StockBrief | null;
}
export type ReorderLevel = 'URGENT' | 'ORDER' | 'LATE' | 'ORDERED' | 'OK';
export interface StockBrief { available: number; pace: number; days: number | null; level: ReorderLevel; order: { qty: number; expectedDay: string } | null; suggestQty: number }
export const LEVEL: Record<ReorderLevel, { l: string; cls: string }> = {
  URGENT: { l: '🔴 Яаралтай', cls: 'bg-bad-soft text-bad-ink' },
  LATE: { l: '⏰ Хоцорсон', cls: 'bg-bad-soft text-bad-ink' },
  ORDER: { l: '🟠 Татах', cls: 'bg-warn-soft text-warn' },
  ORDERED: { l: '🚚 Захиалсан', cls: 'bg-info-soft text-info' },
  OK: { l: '🟢 Хангалттай', cls: 'bg-ok-soft text-ok-ink' },
};
/** 2026-12-20 → 12/20 */
export const md = (d: string) => d.slice(5).replace('-', '/');
export interface Column { id: number; name: string; total: number; cards: CardSummary[]; resetsDate?: boolean; marksOrdered?: boolean; viewers?: { id: string; name: string }[] }
/** «🌐 Бүх бараа»: сонгогдсон багана бүр тусдаа */
export interface AllColumn { id: number; name: string; boardName: string; company: boolean; total: number; cards: CardSummary[] }
export interface BoardData { id: number; rev: number; rights: Rights; company: boolean; reorderHidden?: boolean; columns: Column[] }
export interface BoardInfo { id: number; name: string; kind: 'company' | 'shop'; edit: boolean }

/** Клипбоардаас зургийн файлууд */
export function imagesFrom(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const out: File[] = [];
  for (const it of Array.from(dt.items ?? [])) {
    if (it.kind === 'file' && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) out.push(f); }
  }
  if (!out.length) for (const f of Array.from(dt.files ?? [])) if (f.type.startsWith('image/')) out.push(f);
  return out;
}

export async function uploadImage(cardId: number, file: File) {
  const fd = new FormData();
  fd.append('file', file, file.name || 'paste.png');
  const res = await fetch(`/api/board/cards/${cardId}/images`, { method: 'POST', body: fd, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Зураг оруулж чадсангүй');
  return data;
}

export const isHttp = (s: string) => /^https?:\/\//i.test(s.trim());

/** Улаанбаатарын цагаар он.сар.өдөр: 2026.12.16 */
export function ubDay(s: string | Date): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ulaanbaatar', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(s)).map((x) => [x.type, x.value]));
  return `${p.year}.${p.month}.${p.day}`;
}
