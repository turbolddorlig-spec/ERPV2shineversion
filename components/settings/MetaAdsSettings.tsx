'use client';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Notice } from '@/components/ui/Notice';
import { api, ApiError } from '@/components/ui/api';
import { ubDateTime } from '@/lib/format';

/** #230: Meta Ads-аас бүүст автоматаар унших (зөвхөн уншина) — Супер админ */
interface Acc { id: string; ad: number }
interface AccStatus { id: string; ad: number; ok: boolean; name?: string; currency?: string; timezone?: string; campaigns?: number; active?: number; matched?: number; unknown?: number; error?: string }
interface S {
  enabled: boolean; accounts: Acc[]; tokenSet: boolean; tokenHint: string | null; managed: boolean; unknown: number;
  status: { lastRunAt?: string; lastOkAt?: string; error?: string | null; accounts?: AccStatus[] };
}
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Алдаа гарлаа');
const inp = 'h-10 min-w-0 rounded-lg border border-line bg-surface px-2 text-[14px]';
const t = (s?: string | null) => (s ? ubDateTime(s) : '—');

export function MetaAdsSettings() {
  const [s, setS] = useState<S | null>(null);
  const [accs, setAccs] = useState<{ id: string; ad: string }[]>([]);
  const [token, setToken] = useState('');
  const [test, setTest] = useState<AccStatus[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const apply = (r: S) => { setS(r); setAccs(r.accounts.map((a) => ({ id: a.id, ad: String(a.ad) }))); };
  const load = useCallback(() => api<S>('/api/meta-ads?view=settings').then(apply).catch((e) => setErr(msg(e))), []);
  useEffect(() => { void load(); }, [load]);
  const run = async (k: string, fn: () => Promise<void>) => {
    setBusy(k); setErr(null); setOk(null);
    try { await fn(); } catch (e) { setErr(msg(e)); } finally { setBusy(null); }
  };
  const save = (extra: Record<string, unknown> = {}) => run('save', async () => {
    const r = await api<S>('/api/meta-ads', { method: 'POST', json: { action: 'settings', accounts: accs.filter((a) => a.id.trim()).map((a) => ({ id: a.id.trim(), ad: Number(a.ad) })), ...(token.trim() ? { token: token.trim() } : {}), ...extra } });
    apply(r); setToken(''); setOk('Хадгалагдлаа');
  });
  const set = (i: number, p: Partial<{ id: string; ad: string }>) => setAccs((xs) => xs.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const st = s?.status;
  return (
    <section id="meta-ads" data-meta-ads-settings className="mt-4 flex min-w-0 flex-col gap-3 rounded-[18px] border border-line bg-surface p-4 shadow-card">
      <h2 className="text-[16px] font-extrabold">📣 Meta Ads — бүүст автоматаар</h2>
      <p className="text-[13px] text-subtle">ERP нь Ads Manager-ийн кампанит-уудыг 5 минут тутам <b>зөвхөн уншиж</b> (асаах, унтраах, төсөв өөрчлөх боломжгүй) «Барааны гарц»-ын бүүстийг бөглөнө: 1 Active кампанит = 1 бүүст, өдрийн доллар кампанит бүрээр, AD дугаар. Кампанит-ын нэрийн төгсгөлд барааны кодыг бичнэ (жишээ «… sushi maker 0260»). Асаалттай үед бүүстийг гараар засахгүй.</p>
      {err ? <Notice>{err}</Notice> : null}
      {ok ? <Notice tone="ok">{ok}</Notice> : null}
      {s ? (
        <div className="flex min-w-0 flex-col gap-3">
          <div data-meta-state className={`rounded-xl p-3 text-[13.5px] [overflow-wrap:anywhere] ${s.enabled ? (s.managed ? 'bg-ok/10' : 'bg-bad/10') : 'bg-surface2'}`}>
            {!s.enabled ? 'Унтраастай — бүүстийг гараар бөглөнө.' : s.managed ? `✅ Автомат ажиллаж байна · сүүлд уншсан ${t(st?.lastOkAt)}${s.unknown ? ` · ❓ танигдаагүй кампанит ${s.unknown}` : ''}` : `⚠ Meta-г уншиж чадахгүй байна (сүүлд амжилттай ${t(st?.lastOkAt)}) — гараар засах түр нээгдсэн.`}
            {st?.error ? <div className="mt-1 text-bad">{st.error}</div> : null}
          </div>
          <label className="flex min-w-0 flex-col gap-1 text-[13.5px] font-semibold">Түлхүүр (ads_read){s.tokenSet ? <span className="text-[12.5px] font-normal text-muted">Оруулсан: {s.tokenHint} — солих бол шинээр бичнэ</span> : null}
            <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={s.tokenSet ? '••••••••' : 'System user-ийн түлхүүр'} aria-label="Түлхүүр" data-meta-token className={inp} />
          </label>
          <div className="flex min-w-0 flex-col gap-2">
            <div className="text-[13.5px] font-semibold">Ad account-ууд</div>
            {accs.map((a, i) => (
              <div key={i} data-meta-acc className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-line p-2">
                <label className="flex items-center gap-1 text-[13px] font-semibold">AD<input value={a.ad} onChange={(e) => set(i, { ad: e.target.value.replace(/\D/g, '').slice(0, 3) })} inputMode="numeric" aria-label="AD дугаар" className={`${inp} w-16 text-right`} /></label>
                <input value={a.id} onChange={(e) => set(i, { id: e.target.value.trim() })} placeholder="act_1234567890" aria-label="Ad account ID" className={`${inp} flex-[1_1_180px]`} />
                <Button size="sm" variant="ghost" onClick={() => setAccs(accs.filter((_, j) => j !== i))}>Хасах</Button>
              </div>
            ))}
            {!accs.length ? <p className="text-[13px] text-muted">Ad account нэмээгүй байна.</p> : null}
            <div><Button size="sm" data-meta-add onClick={() => setAccs([...accs, { id: '', ad: String(Math.max(0, ...accs.map((a) => Number(a.ad) || 0)) + 1) }])}>+ Ad account нэмэх</Button></div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" loading={busy === 'save'} data-meta-save onClick={() => void save()}>Хадгалах</Button>
            <Button size="sm" loading={busy === 'test'} data-meta-test onClick={() => void run('test', async () => { const r = await api<{ accounts: AccStatus[] }>('/api/meta-ads', { method: 'POST', json: { action: 'test' } }); setTest(r.accounts); })}>Шалгах</Button>
            {s.enabled
              ? <Button size="sm" variant="ghost" loading={busy === 'off'} data-meta-off onClick={() => void run('off', async () => { apply(await api<S>('/api/meta-ads', { method: 'POST', json: { action: 'settings', enabled: false } })); setOk('Автомат унтарлаа — бүүстийг гараар бөглөнө'); })}>Автомат унтраах</Button>
              : <Button size="sm" loading={busy === 'save'} data-meta-on onClick={() => void save({ enabled: true })}>Автомат асаах</Button>}
            {s.enabled ? <Button size="sm" variant="ghost" loading={busy === 'sync'} data-meta-sync onClick={() => void run('sync', async () => { const r = await api<{ ok?: boolean; changed?: number; error?: string }>('/api/meta-ads', { method: 'POST', json: { action: 'sync' } }); if (r.ok) setOk(`Уншлаа — ${r.changed ?? 0} барааны бүүст шинэчлэгдсэн`); else setErr(r.error ?? 'Уншиж чадсангүй'); await load(); })}>Одоо унших</Button> : null}
          </div>
          {test ? (
            <div data-meta-test-result className="flex min-w-0 flex-col gap-1 rounded-xl bg-surface2 p-3 text-[13px]">
              {test.map((a) => (
                <div key={a.id} className="[overflow-wrap:anywhere]">
                  <b>AD{a.ad}</b> · {a.id} · {a.ok ? `✅ ${a.name ?? ''} (${a.currency}) — Active ${a.active ?? 0}, танигдсан ${a.matched ?? 0}, танигдаагүй ${a.unknown ?? 0}${a.timezone ? ` · цаг ${a.timezone}` : ''}${a.timezone && a.timezone !== 'Asia/Ulaanbaatar' ? ' ⚠ Улаанбаатар биш — өдрийн зарцуулалт хэдэн цагаар зөрнө' : ''}` : <span className="text-bad">⚠ {a.name ? `${a.name}: ` : ''}{a.error}</span>}
                </div>
              ))}
              <div className="text-muted">Шалгах нь юуг ч өөрчлөхгүй. Зөв бол «Автомат асаах» дарна.</div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
