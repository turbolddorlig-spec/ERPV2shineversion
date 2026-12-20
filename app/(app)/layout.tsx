import { requireUser } from '@/lib/current-user';
import { accessTo, visiblePages } from '@/lib/permissions';
import { ROLE_LABEL } from '@/lib/roles';
import { AppShell, type NavItem } from '@/components/shell/AppShell';
import { getBrand, logoUrl } from '@/lib/services/brand';
import { unreviewedCount } from '@/lib/services/product-history';
import { reconcileAlert, warehouseBadge } from '@/lib/services/stock/views';
import { pendingIssueCount } from '@/lib/services/delivery/driver';
import { canView } from '@/lib/permissions';
import { unreviewedDiscounts } from '@/lib/services/orders/queries';
import { canReviewDiscounts } from '@/lib/permissions';
import { alertBanner, reorderBanner, stockOutBanner } from '@/lib/services/outflow';
import { supplierReorderBanner } from '@/lib/services/supplier-outflow';
import { unassignedAlert } from '@/lib/services/delivery/assign';
import { staleHandoverAlert } from '@/lib/services/delivery/handover';
import { paidCancelledAlert, unmatchedBankAlert } from '@/lib/services/accounting/bank';
import { refundRequestAlert } from '@/lib/services/accounting/refunds';
import { borderAlert } from '@/lib/services/border';
import { myNotices } from '@/lib/services/supplier-notice';
import { idleOperatorsAlert } from '@/lib/services/orders/idle';
import { smsFailAlert } from '@/lib/services/orders/sms';
import { staleGoodsAlert } from '@/lib/services/accounting/debts';
import { jobsAlert } from '@/lib/jobs';
import { backupAlert } from '@/lib/services/backup-status';
import { shortageSkipAlert } from '@/lib/services/accounting/debts';
import { ipAlertBanner } from '@/lib/services/ip-watch';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  // Шалгаагүй барааны засварын тоо — шалгах эрхтэй хүнд цэс дээр харагдана
  const actor = { id: user.id, name: user.name, roles: user.roles };
  // Агуулахын «Өнөөдрийн ажил»-ын тоо (дүүргэх, ирэх шилжүүлэг, зээлийн хүсэлт, батлах тооллого)
  const [pending, whWork, discounts, recAlert, issues, boost, reorder, unassigned, jobs, skip, backup, staleHo, paidCancel, staleGoods, smsFail, stockOut, unmatchedBank, idleOps, refundReq, border, supNotes, ipAlert] = await Promise.all([
    unreviewedCount(actor).catch(() => 0),
    warehouseBadge(actor).catch(() => 0),
    // Супер админд: шалгаагүй үнийн хөнгөлөлт / хүргэлтийн өөрчлөлт (#43 2)
    canReviewDiscounts(user.roles) ? unreviewedDiscounts().catch(() => 0) : Promise.resolve(0),
    // Супер админд: автомат тулгалтын зөрүү (B2/R2)
    reconcileAlert(user.roles).catch(() => null),
    // Модуль 5: шийдээгүй «Опп-руу явуулах»
    canView(user.roles, 'issues') ? pendingIssueCount().catch(() => 0) : Promise.resolve(0),
    // Модуль 7г: алдагдалтай / ашиг багассан бүүст (СА, Админ, маркетинг)
    alertBanner(user.roles).catch(() => null),
    // #119: бараа татах (нөөц ≤ ирэх хоног) — зөвхөн Супер админд
    user.roles.includes('SUPPLIER') ? supplierReorderBanner(actor).catch(() => null) : reorderBanner(user.roles).catch(() => null),
    // #124-4: хуваарилагдаагүй «Шинэ» захиалга (хоносон / тохиргооны цагаас хойш)
    unassignedAlert(user.roles).catch(() => null),
    // Аудит №1: арын ажил 10+ мин ажиллаагүй (СА); шөнийн өр хоцорч алгасагдсан (СА, нягтлан)
    jobsAlert(user.roles).catch(() => null),
    shortageSkipAlert(user.roles).catch(() => null),
    // #132: нөөц хуулбар (26+ цаг, алдаа, Drive) — СА
    backupAlert(user.roles).catch(() => null),
    // Аудит #147: агуулах өгсөн, жолооч 2 цагаас удаан хүлээн аваагүй падаан (агуулах, ахлах жолооч, СА, Админ)
    staleHandoverAlert(user.roles).catch(() => null),
    // Аудит #155: төлсөн ч жолооч / асуудлаар цуцлагдсан захиалга (СА)
    paidCancelledAlert(user.roles).catch(() => null),
    // Аудит #160: 7+ хоног бараагаа буцаагаагүй жолооч (СА)
    staleGoodsAlert(user.roles).then((x) => (x ? { drivers: x.drivers, qty: x.qty, amount: x.amount, days: x.days, names: [...x.list.slice(0, 5).map((r) => `${r.driverName} ${r.qty}ш`), ...(x.list.length > 5 ? [`+${x.list.length - 5} жолооч`] : [])] } : null)).catch(() => null),
    // #166: явж чадаагүй SMS (СА)
    user.roles.includes('SUPER_ADMIN') ? smsFailAlert().catch(() => null) : null,
    // #198: бүүсттэй барааны үлдэгдэл өнөөдөр / маргааш дуусах (СА, ахлах маркетинг, хариуцагч)
    stockOutBanner({ id: user.id, roles: user.roles }).catch(() => null),
    // #201: таараагүй банкны гүйлгээ (СА, Админ, Ахлах оператор, Оператор)
    unmatchedBankAlert(user.roles).catch(() => null),
    // #202: идэвхгүй оператор (СА, Ахлах оператор)
    idleOperatorsAlert(user.roles).catch(() => null),
    // #211: хүлээгдэж буй мөнгө буцаах хүсэлт (СА, Нягтлан)
    refundRequestAlert(user.roles).catch(() => null),
    // #214: Замын-Үүдийн хил хаалт (СА, Бараа захиалгын ажилтан)
    borderAlert(user.roles).catch(() => null),
    // #215: нийлүүлэгчид бичсэн мэдэгдэл
    myNotices({ id: user.id, roles: user.roles }).catch(() => null),
    // #248: өөр газраас нэвтэрсэн ажилтан (СА)
    ipAlertBanner(user.roles).catch(() => null),
  ]);
  const brand = await getBrand();
  const nav: NavItem[] = visiblePages(user.roles).map((p) => ({
    key: p.key, label: p.label, short: p.short, href: p.href, group: p.group, icon: p.icon,
    readOnly: accessTo(user.roles, p.key) === 'view',
    badge: p.key === 'product-history' && pending > 0 ? pending : p.key === 'warehouse' && whWork > 0 ? whWork : p.key === 'orders' && discounts > 0 ? discounts : p.key === 'issues' && issues > 0 ? issues : undefined,
  }));
  return (
    <AppShell user={{ name: user.name, roleLabels: user.roles.map((r) => ROLE_LABEL[r]) }} nav={nav} brand={{ name: brand.name, dot: brand.dot, logo: logoUrl(brand) }}
      jobsAlert={jobs} shortageSkip={skip} backupAlert={backup} boostAlert={boost} stockOutAlert={stockOut} unmatchedBankAlert={unmatchedBank} refundAlert={refundReq} borderAlert={border} supplierNotices={supNotes?.map((x) => ({ id: x.id, text: x.text, read: x.read, createdAt: x.createdAt.toISOString() })) ?? null} idleAlert={idleOps?.map((x) => ({ name: x.name, inWindow: x.inWindow, windowMin: x.windowMin })) ?? null} reorderAlert={reorder} assignAlert={unassigned} handoverAlert={staleHo} paidCancelAlert={paidCancel} staleGoodsAlert={staleGoods} smsAlert={smsFail} ipAlert={ipAlert} reorderHref={user.roles.includes('SUPPLIER') ? '/supplier' : user.roles.includes('PURCHASER') && !user.roles.includes('SUPER_ADMIN') ? '/board' : '/goods-outflow?tab=reorder'}
      alert={recAlert ? { kind: recAlert.kind, count: recAlert.status?.count ?? 0, at: recAlert.status?.at ?? null, since: recAlert.status?.since ?? null } : null}>
      {children}
    </AppShell>
  );
}
