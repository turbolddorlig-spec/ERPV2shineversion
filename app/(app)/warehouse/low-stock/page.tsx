import { requirePage } from '@/lib/current-user';
import { PageHeader } from '@/components/shell/AppShell';
import { WarehouseNav } from '@/components/stock/WarehouseNav';
import { LowStockClient } from '@/components/stock/LowStockClient';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Бага үлдэгдэл' };

export default async function LowStockPage() {
  await requirePage('warehouse');
  return (
    <>
      <PageHeader title="📉 Бага үлдэгдэл" subtitle="Босгоос (анх 50) доош орсон өнгө / хэмжээ — хамгийн түрүүнд орсон нь дээр. Агуулахын бодит тоотой тулгана." />
      <WarehouseNav />
      <LowStockClient />
    </>
  );
}
