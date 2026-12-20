'use client';
import { useState } from 'react';
import { Icon } from '../icons';

/**
 * Өнгө, хэмжээ оруулах: бичээд Enter (эсвэл таслал) → чип.
 * #246: `onRename` өгвөл чипийн нэр дээр дарж засна (Enter / гарахад хадгална, Esc цуцална).
 */
export function ChipsInput({ id, label, values, onChange, placeholder, disabled, onRename }: {
  id: string; label: string; values: string[]; onChange: (v: string[]) => void; placeholder?: string; disabled?: boolean;
  onRename?: (from: string, to: string) => void;
}) {
  const [text, setText] = useState('');
  const [edit, setEdit] = useState<{ from: string; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const add = (raw: string) => {
    const parts = raw.split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const next = [...values];
    for (const p of parts) if (!next.some((v) => v.toLowerCase() === p.toLowerCase())) next.push(p.slice(0, 30));
    onChange(next.slice(0, 30));
    setText('');
  };
  const commit = () => {
    if (!edit || !onRename) return;
    const to = edit.text.replace(/,/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 30);
    if (!to || to === edit.from) { setEdit(null); setErr(null); return; }
    if (values.some((v) => v !== edit.from && v.toLowerCase() === to.toLowerCase())) { setErr(`«${to}» аль хэдийн байна — өөр нэр бичнэ үү`); return; }
    onRename(edit.from, to);
    setEdit(null); setErr(null);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] font-semibold text-muted">{label}</label>
      <div className="flex min-h-[48px] flex-wrap items-center gap-1.5 rounded-xl border border-line bg-surface px-2 py-1.5 focus-within:border-accent">
        {values.map((v) => (
          edit?.from === v ? (
            <input key={v} autoFocus value={edit.text} aria-label={`${v} нэр засах`} data-chip-edit maxLength={30}
              onChange={(e) => { setEdit({ from: v, text: e.target.value }); setErr(null); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); commit(); }
                if (e.key === 'Escape') { e.preventDefault(); setEdit(null); setErr(null); }
              }}
              onBlur={commit}
              className="h-8 w-[160px] max-w-full rounded-lg border border-accent bg-surface px-2 text-[13.5px] font-semibold text-ink outline-none" />
          ) : (
            <span key={v} className="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-lg bg-surface2 pl-2.5 pr-1 text-[13.5px] font-semibold">
              {onRename && !disabled ? (
                <button type="button" data-chip-rename={v} title="Нэрийг засах" onClick={() => { setEdit({ from: v, text: v }); setErr(null); }}
                  className="min-w-0 truncate text-left hover:underline">{v}</button>
              ) : <span className="min-w-0 truncate">{v}</span>}
              {!disabled ? (
                <button type="button" aria-label={`${v} хасах`} onClick={() => onChange(values.filter((x) => x !== v))}
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted hover:bg-line"><Icon name="close" size={14} /></button>
              ) : null}
            </span>
          )
        ))}
        {!disabled ? (
          <input id={id} value={text} placeholder={values.length ? '' : placeholder}
            onChange={(e) => { const v = e.target.value; if (v.includes(',')) add(v); else setText(v); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); if (text.trim()) add(text); }
              if (e.key === 'Backspace' && !text && values.length) onChange(values.slice(0, -1));
            }}
            onBlur={() => { if (text.trim()) add(text); }}
            className="h-9 min-w-[120px] flex-1 bg-transparent px-1 text-ink outline-none placeholder:text-subtle" />
        ) : null}
      </div>
      {err ? <p className="text-[12px] font-semibold text-bad-ink">{err}</p> : null}
      {!disabled ? <p className="text-[12px] text-subtle">Бичээд Enter дарна. Жишээ: Хар, Цагаан{onRename ? ' · Нэрийг засах бол дээр нь дарна' : ''}</p> : null}
    </div>
  );
}
