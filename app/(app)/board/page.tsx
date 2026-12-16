import { requirePage } from '@/lib/current-user';
import { PageHeader } from '@/components/shell/AppShell';
import { BoardClient } from '@/components/board/BoardClient';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Бараа татах самбар' };

export default async function BoardPage() {
  await requirePage('board');
  return (
    <>
      <PageHeader title="🗂 Бараа татах самбар" subtitle="Багана, карт — хулганаар чирж зөөнө. Зураг хуулаад Ctrl+V." />
      <BoardClient />
    </>
  );
}
