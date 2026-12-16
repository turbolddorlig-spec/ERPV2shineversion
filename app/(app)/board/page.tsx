import { requirePage } from '@/lib/current-user';
import { PageHeader } from '@/components/shell/AppShell';
import { BoardClient } from '@/components/board/BoardClient';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Бараа татах самбар' };

export default async function BoardPage() {
  await requirePage('board');
  return (
    <>
      {/* Гар утсанд: дээд мөрөнд нэр нь байгаа тул баннергүй — самбар дэлгэцийг дүүргэнэ (2 багана, 4-5 карт) */}
      <div className="max-sm:hidden"><PageHeader title="🗂 Бараа татах самбар" subtitle="Багана, карт — хулганаар чирж зөөнө. Зураг хуулаад Ctrl+V." /></div>
      <BoardClient />
    </>
  );
}
