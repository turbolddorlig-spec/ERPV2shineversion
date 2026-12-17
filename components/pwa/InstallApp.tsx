'use client';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';

/**
 * #233 (эзэн): утсанд суулгадаг апп (PWA). Жолоочийн хуудсанд «📲 Утсанд апп болгож суулгах»:
 *  • Android (Chrome): «Суулгах» → браузерийн суулгах цонх.
 *  • iPhone (Safari): алхамтай заавар (⬆︎ Хуваалцах → Нүүр дэлгэцэнд нэмэх). Safari биш бол Safari-гаар нээх заавар.
 * Апп болж нээгдсэн (бүтэн дэлгэц) эсвэл «Дараа» дарсан бол 7 хоног харагдахгүй. Компьютерт харагдахгүй.
 */
interface BIP extends Event { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }
const KEY = 'pwa-later';
let deferred: BIP | null = null;
const listeners = new Set<() => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e as BIP; listeners.forEach((f) => f()); });
  window.addEventListener('appinstalled', () => { deferred = null; listeners.forEach((f) => f()); });
}

/** Service worker бүртгэх (бүх хуудсанд нэг удаа) — юуг ч хадгалахгүй, зөвхөн интернэтгүй үед «Интернэт алга» */
export function SwRegister() {
  useEffect(() => { if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined); }, []);
  return null;
}

const standalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
const later = () => { try { return Number(localStorage.getItem(KEY) ?? 0) > Date.now(); } catch { return false; } };

export function InstallApp() {
  const [mode, setMode] = useState<null | 'android' | 'ios' | 'ios-other'>(null);
  const [help, setHelp] = useState(false);
  useEffect(() => {
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const update = () => {
      if (standalone() || later()) { setMode(null); return; }
      if (ios) setMode(/CriOS|FxiOS|EdgiOS|OPiOS|GSA|Instagram|FBAN|FBAV/.test(ua) ? 'ios-other' : 'ios');
      else setMode(deferred && window.matchMedia('(pointer: coarse)').matches ? 'android' : null);
    };
    update(); listeners.add(update);
    return () => { listeners.delete(update); };
  }, []);
  if (!mode) return null;
  const install = async () => {
    if (mode !== 'android') { setHelp(true); return; }
    const d = deferred; if (!d) return;
    await d.prompt(); const r = await d.userChoice.catch(() => null);
    if (r?.outcome === 'accepted') setMode(null);
  };
  const dismiss = () => { try { localStorage.setItem(KEY, String(Date.now() + 7 * 86_400_000)); } catch { /* хувийн цонх */ } setMode(null); };
  return (
    <>
      <div data-install-app={mode} className="flex min-w-0 items-center gap-3 rounded-[14px] border border-accent/30 bg-accent-soft px-3 py-2.5">
        <img src="/app-icon/icon-192.png" alt="" className="h-10 w-10 shrink-0 rounded-[10px]" />
        <div className="min-w-0 flex-1 text-[13px] leading-snug"><b className="block text-[14px]">📲 Утсанд апп болгож суулгах</b><span className="text-muted">Нүүр дэлгэцээс шууд нээгдэнэ — браузер хэрэггүй</span></div>
        <div className="flex shrink-0 flex-col gap-1 sm:flex-row">
          <Button size="sm" variant="primary" data-install-btn onClick={() => void install()}>Суулгах</Button>
          <button type="button" onClick={dismiss} className="text-[12px] font-semibold text-muted underline">Дараа</button>
        </div>
      </div>
      {help ? (
        <Modal open onClose={() => setHelp(false)} title="📲 iPhone-д апп болгож суулгах" footer={<Button onClick={() => setHelp(false)}>Ойлголоо</Button>}>
          <div data-install-help className="flex flex-col gap-3 text-[14.5px]">
            {mode === 'ios-other' ? (
              <p className="rounded-xl bg-warn-soft p-3 font-semibold text-warn">Энэ хуудсыг <b>Safari</b>-гаар нээнэ үү (iPhone-д зөвхөн Safari-гаас суулгана). Хаягийг хуулж Safari-д буулгаад доорх алхмыг хийнэ.</p>
            ) : null}
            <ol className="flex flex-col gap-3">
              <li className="flex items-start gap-3"><span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent font-bold text-on-accent">1</span><span>Safari-ийн доод (эсвэл дээд) мөрөнд <b>Хуваалцах</b> товчийг дарна <span className="inline-block rounded-md border border-line px-1.5 text-[16px] text-info">⬆︎</span> (дөрвөлжин дотор дээш сум).</span></li>
              <li className="flex items-start gap-3"><span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent font-bold text-on-accent">2</span><span>Доош гүйлгээд <b>«Нүүр дэлгэцэнд нэмэх»</b> (Add to Home Screen) <span className="inline-block rounded-md border border-line px-1.5">⊞</span> сонгоно.</span></li>
              <li className="flex items-start gap-3"><span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent font-bold text-on-accent">3</span><span>Баруун дээд буланд <b>«Нэмэх»</b> (Add) дарна.</span></li>
              <li className="flex items-start gap-3"><span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ok font-bold text-white">✓</span><span>Нүүр дэлгэцэнд дүрс гарна. Цаашид түүнийг дарж орно — браузер хэрэггүй, нэвтэрсэн хэвээр.</span></li>
            </ol>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
