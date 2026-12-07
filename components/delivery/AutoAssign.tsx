'use client';
import clsx from 'clsx';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { ubDateTime } from '@/lib/format';

/** #228 (эзэн): жолоочийн бүс + «🤖 Автоматаар хуваарилах» (жолоочид бүрэн гарсны дараа, 00:00 хүртэл) */
interface Zone { id?: number; province: string; district: string | null; khoroo: number | null }
interface Drv { id: string; name: string; phone: string; zoneActive: boolean; zones: Zone[] }
interface View { canEdit: boolean; ub: string; districts: { name: string; khoroos: number }[]; rural: string[]; auto: { until: string; byName: string; startedAt: string; active: boolean } | null; drivers: Drv[]; notOut: string[] }
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');
const zl = (z: Zone, ub: string) => (z.province === ub ? `${z.district}${z.khoroo ? ` ${z.khoroo}` : ' (бүх)'}` : z.province);

function useZones() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setV(await api<View>('/api/driver-lead/zones')); setErr(null); } catch (e) { setErr(msg(e)); } }, []);
  useEffect(() => { void load(); const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 60_000); return () => clearInterval(t); }, [load]);
  return { v, err, load, setErr };
}

/** «Бүх захиалга» табын дээд талд: автомат горимын төлөв ба товч */
export function AutoAssignBar({ onDone }: { onDone?: () => void }) {
  const { v, err, load, setErr } = useZones();
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState<string | null>(null);
  if (!v?.canEdit) return null;
  const act = async (action: 'start' | 'stop' | 'reassign') => {
    if (action === 'reassign' && !confirm('Автоматаар оноогдсон (падаан нь өгөгдөөгүй) захиалгыг одоогийн бүсээр дахин хуваарилах уу?\n\nХороо сонгоогүй захиалга «Хуваарилаагүй» рүү буцна.\nАхлахын гараар оноосон, жолоочийн өөрөө авсан захиалгад хүрэхгүй.')) return;
    setBusy(true); setErr(null); setOk(null);
    try {
      const r = await api<{ assigned?: number; left?: number; byZone?: number; byHistory?: number; checked?: number; moved?: number; released?: number }>('/api/driver-lead/zones', { method: 'POST', json: { action } });
      if (action === 'reassign') setOk(`🔁 Автоматаар оноогдсон ${r.checked ?? 0} захиалгаас ${r.moved ?? 0} нь шинэ бүсээр өөр жолоочид шилжлээ${r.released ? `, хороогүй ${r.released} нь «Хуваарилаагүй» рүү буцлаа — гараар онооно уу` : ''}.`);
      if (action === 'start') setOk(`🤖 ${r.assigned ?? 0} захиалга автоматаар оноогдлоо (бүсээр ${r.byZone ?? 0}, түүхээр ${r.byHistory ?? 0})${r.left ? ` · ${r.left} нь тохирох жолоочгүй — гараар` : ''}. 00:00 хүртэл шинээр орж ирснийг ч онооно.`);
      await load(); onDone?.();
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const active = !!v.auto?.active;
  return (
    <div data-auto-assign className={clsx('flex flex-col gap-2 rounded-xl border px-3 py-2.5', active ? 'border-ok/40 bg-ok-soft' : 'border-line bg-surface')}>
      <div className="flex flex-wrap items-center gap-2">
        {active
          ? <span className="min-w-0 flex-1 text-[13.5px] font-bold text-ok-ink [overflow-wrap:anywhere]">🤖 Автомат хуваарилалт идэвхтэй — 00:00 хүртэл ({v.auto!.byName}, {ubDateTime(v.auto!.startedAt)}-аас)</span>
          : <span className="min-w-0 flex-1 text-[13px] text-muted [overflow-wrap:anywhere]">🤖 Жолоочид бүрэн гарсны дараа дарвал хуваарилаагүй захиалгыг бүсээр онооно, 00:00 хүртэл шинээр орж ирснийг ч. Хороо сонгоогүй УБ захиалга оноогдохгүй — гараар.</span>}
        {active
          ? <Button size="sm" loading={busy} onClick={() => void act('stop')}>Зогсоох</Button>
          : <Button size="sm" variant="primary" data-auto-start loading={busy} disabled={v.notOut.length > 0} onClick={() => void act('start')}>🤖 Автоматаар хуваарилах</Button>}
        <Button size="sm" data-auto-reassign loading={busy} onClick={() => void act('reassign')}>🔁 Шинэ бүсээр дахин хуваарилах</Button>
      </div>
      {!active && v.notOut.length ? <p data-auto-notout className="text-[12.5px] font-semibold text-warn [overflow-wrap:anywhere]">⚠ Жолоочид бүрэн гарч дуусаагүй — падаанаа хүлээн аваагүй: {v.notOut.slice(0, 12).join(', ')}{v.notOut.length > 12 ? ` +${v.notOut.length - 12}` : ''}</p> : null}
      {ok ? <Notice tone="ok">{ok}</Notice> : null}
      {err ? <Notice>{err}</Notice> : null}
    </div>
  );
}

/** «🗺 Жолоочийн бүс» таб */
export function ZonesTab() {
  const { v, err, load, setErr } = useZones();
  const [edit, setEdit] = useState<Drv | null>(null);
  const [q, setQ] = useState('');
  if (!v) return err ? <Notice>{err}</Notice> : <p className="py-8 text-center text-muted">Ачаалж байна…</p>;
  const list = v.drivers.filter((d) => !q.trim() || d.name.toLowerCase().includes(q.trim().toLowerCase()) || d.zones.some((z) => zl(z, v.ub).toLowerCase().includes(q.trim().toLowerCase())));
  const toggle = async (d: Drv) => { try { await api('/api/driver-lead/zones', { method: 'POST', json: { action: 'active', driverId: d.id, active: !d.zoneActive } }); await load(); } catch (e) { setErr(msg(e)); } };
  return (
    <div className="flex flex-col gap-3" data-zones>
      <p className="text-[13px] text-muted">Жолооч бүрд явдаг дүүрэг, хороо (орон нутаг — аймаг) зооно. «🤖 Автоматаар хуваарилах» үед захиалга хаягаар нь зоосон жолоочид очно (олон бол хамгийн бага ачаалалтай). Зоогоогүй бол сүүлийн 30 хоногийн түүхээр. Амралттай / өвчтэй жолоочийн «Бүс идэвхтэй»-г унтраана.</p>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Жолооч, дүүрэг, аймаг…" aria-label="Хайх" className="h-10 rounded-[10px] border border-line bg-surface px-3 text-[14px]" />
      {err ? <Notice>{err}</Notice> : null}
      <ul className="flex flex-col gap-2">
        {list.map((d) => (
          <li key={d.id} data-zone-driver className={clsx('flex flex-wrap items-start gap-2 rounded-xl border p-3', d.zoneActive ? 'border-line bg-surface' : 'border-line bg-surface2 opacity-70')}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2"><b className="[overflow-wrap:anywhere]">{d.name}</b><span className="text-[12px] text-subtle">{d.phone}</span>{!d.zoneActive ? <span className="rounded bg-warn-soft px-1.5 text-[11.5px] font-bold text-warn">Амарч байна</span> : null}</div>
              <div className="mt-1 flex flex-wrap gap-1">{d.zones.length ? d.zones.map((z) => <span key={`${z.province}${z.district}${z.khoroo}`} className="rounded-md bg-info-soft px-1.5 py-0.5 text-[12px] font-semibold text-info">{zl(z, v.ub)}</span>) : <span className="text-[12.5px] text-subtle">Бүс зоогоогүй</span>}</div>
            </div>
            {v.canEdit ? <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <label className="flex items-center gap-1.5 text-[12.5px] font-semibold"><input type="checkbox" data-zone-active className="h-4 w-4" checked={d.zoneActive} onChange={() => void toggle(d)} />Бүс идэвхтэй</label>
              <Button size="sm" data-zone-edit onClick={() => setEdit(d)}>Бүс зоох</Button>
            </div> : null}
          </li>
        ))}
      </ul>
      {edit ? <ZoneDialog v={v} d={edit} onClose={() => setEdit(null)} onDone={async () => { setEdit(null); await load(); }} /> : null}
    </div>
  );
}

function ZoneDialog({ v, d, onClose, onDone }: { v: View; d: Drv; onClose: () => void; onDone: () => void }) {
  const [zones, setZones] = useState<Zone[]>(d.zones.map((z) => ({ province: z.province, district: z.district, khoroo: z.khoroo })));
  const [dist, setDist] = useState(v.districts[0]?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const has = (p: string, ds: string | null, k: number | null) => zones.some((z) => z.province === p && z.district === ds && z.khoroo === k);
  const flip = (p: string, ds: string | null, k: number | null) => setZones((zs) => has(p, ds, k) ? zs.filter((z) => !(z.province === p && z.district === ds && z.khoroo === k)) : [...zs, { province: p, district: ds, khoroo: k }]);
  const n = v.districts.find((x) => x.name === dist)?.khoroos ?? 0;
  const save = async () => {
    setBusy(true); setErr(null);
    try { await api('/api/driver-lead/zones', { method: 'POST', json: { action: 'zones', driverId: d.id, zones } }); onDone(); } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const chip = (on: boolean) => clsx('h-9 min-w-[40px] rounded-lg border px-2 text-[13px] font-bold', on ? 'border-info bg-info text-on-accent' : 'border-line bg-surface text-ink hover:bg-surface2');
  return (
    <Modal open onClose={onClose} size="xl" title={`Бүс зоох · ${d.name}`} subtitle="Дүүрэг сонгоод хороонуудаа дарна; «Бүх хороо» — дүүрэг бүхэлдээ. Орон нутаг — аймгаар."
      footer={<><Button onClick={onClose}>Болих</Button><Button variant="primary" loading={busy} data-zone-save onClick={() => void save()}>Хадгалах ({zones.length})</Button></>}>
      <div className="flex flex-col gap-3">
        {err ? <Notice>{err}</Notice> : null}
        <div className="flex flex-wrap gap-1.5">{v.districts.map((x) => {
          const cnt = zones.filter((z) => z.province === v.ub && z.district === x.name).length;
          return <button key={x.name} type="button" onClick={() => setDist(x.name)} className={clsx('h-9 rounded-full border px-3 text-[13px] font-bold', dist === x.name ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-muted')}>{x.name}{cnt ? ` (${cnt})` : ''}</button>;
        })}</div>
        <div className="flex flex-wrap gap-1.5" data-zone-khoroos>
          <button type="button" className={chip(has(v.ub, dist, null))} onClick={() => flip(v.ub, dist, null)}>Бүх хороо</button>
          {Array.from({ length: n }, (_, i) => i + 1).map((k) => <button key={k} type="button" className={chip(has(v.ub, dist, k))} onClick={() => flip(v.ub, dist, k)}>{k}</button>)}
        </div>
        <div className="border-t border-line pt-3"><div className="mb-1.5 text-[13px] font-bold">Орон нутаг (аймаг)</div>
          <div className="flex flex-wrap gap-1.5">{v.rural.map((p) => <button key={p} type="button" className={chip(has(p, null, null))} onClick={() => flip(p, null, null)}>{p}</button>)}</div></div>
        <div className="rounded-xl bg-surface2 px-3 py-2 text-[12.5px] [overflow-wrap:anywhere]"><b>Сонгосон:</b> {zones.length ? zones.map((z) => zl(z, v.ub)).join(', ') : '—'}</div>
      </div>
    </Modal>
  );
}
