'use client';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { Badge } from '@/components/ui/Badge';
import { api, ApiError } from '@/components/ui/api';

/** #248 Тохиргоо → «🌐 Өөр газраас нэвтэрсэн» (зөвхөн Супер админ) */
interface Row { id: number; name: string; roles: string; ip: string; day: string; at: string; device: string }
interface Resp { enabled: boolean; skipRoles: string[]; roleOptions: { role: string; label: string }[]; rows: Row[]; rules: { officeMinUsers: number; ownMinDays: number; windowDays: number; showDays: number } }
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');
const ubDT = (iso: string) => new Date(iso).toLocaleString('mn-MN', { timeZone: 'Asia/Ulaanbaatar', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export function IpWatch() {
  const [d, setD] = useState<Resp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setD(await api<Resp>('/api/settings/ip-watch')); setErr(null); } catch (e) { setErr(msg(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const post = async (json: Record<string, unknown>) => {
    setBusy(true); setErr(null);
    try { await api('/api/settings/ip-watch', { method: 'POST', json }); await load(); } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  if (!d) return err ? <Notice>{err}</Notice> : <p className="text-muted">Ачаалж байна…</p>;
  const toggleRole = (r: string) => void post({ action: 'config', skipRoles: d.skipRoles.includes(r) ? d.skipRoles.filter((x) => x !== r) : [...d.skipRoles, r] });
  return (
    <div className="flex flex-col gap-3" data-ip-watch>
      {err ? <Notice>{err}</Notice> : null}
      <div className="flex flex-wrap items-center gap-2">
        {d.enabled ? <Badge tone="ok">Асаалттай</Badge> : <Badge>Унтраалттай</Badge>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void post({ action: 'config', enabled: !d.enabled })}>{d.enabled ? 'Унтраах' : 'Асаах'}</Button>
      </div>
      <p className="text-[12.5px] text-subtle [overflow-wrap:anywhere]">
        IP бүртгэх шаардлагагүй — систем өөрөө таньна: сүүлийн {d.rules.windowDays} хоногт {d.rules.officeMinUsers}+ өөр ажилтан орсон IP (ажлын интернэт),
        эсвэл тэр хүн өмнө нь {d.rules.ownMinDays}+ өдөр орсон IP, эсвэл дээрх «Зөвхөн ажлын байрнаас»-ын жагсаалтын IP. Түүнээс өөр газраас ажилласан бол энд гарна (хүн / IP / өдөрт 1 удаа, сүүлийн {d.rules.showDays} хоног).
      </p>
      <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
        <span className="font-semibold text-muted">Шалгахгүй:</span>
        {d.roleOptions.map((o) => (
          <label key={o.role} className="inline-flex items-center gap-1 rounded-lg border border-line px-2 py-1">
            <input type="checkbox" disabled={busy} checked={d.skipRoles.includes(o.role)} onChange={() => toggleRole(o.role)} /> {o.label}
          </label>
        ))}
      </div>
      {d.rows.length ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <b className="text-[14px]">🌐 Өөр газраас нэвтэрсэн ({d.rows.length})</b>
            <Button size="sm" variant="ghost" disabled={busy} data-ip-ack-all onClick={() => { if (confirm(`${d.rows.length} мөрийг бүгдийг «Мэдлээ» болгох уу?`)) void post({ action: 'ack', all: true }); }}>✓ Бүгдийг мэдлээ</Button>
          </div>
          <div className="flex flex-col gap-2">
            {d.rows.map((r) => (
              <div key={r.id} data-ip-row className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-warn/40 bg-warn-soft/40 px-3 py-2 text-[13px]">
                <div className="min-w-0 flex-1">
                  <div className="[overflow-wrap:anywhere] font-bold">{r.name} <span className="font-normal text-muted">· {r.roles}</span></div>
                  <div className="[overflow-wrap:anywhere] text-muted">{ubDT(r.at)} · IP <b className="text-ink">{r.ip}</b> · {r.device}</div>
                </div>
                <Button size="sm" variant="ghost" disabled={busy} data-ip-ack={r.id} onClick={() => void post({ action: 'ack', id: r.id })}>✓ Мэдлээ</Button>
              </div>
            ))}
          </div>
        </>
      ) : <p className="text-[13px] text-ok-ink">👍 Сүүлийн {d.rules.showDays} хоногт өөр газраас нэвтэрсэн хүн алга</p>}
    </div>
  );
}
