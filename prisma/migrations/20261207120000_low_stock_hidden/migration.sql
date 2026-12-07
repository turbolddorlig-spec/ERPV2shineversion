-- #227: «50-аас доош» жагсаалтаас нуусан хувилбар (зөвхөн шинэ хүснэгт — одоо байгаа өгөгдөлд хүрэхгүй)
CREATE TABLE IF NOT EXISTS "LowStockHidden" (
  "variantId" INTEGER PRIMARY KEY,
  "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "hiddenByName" TEXT NOT NULL
);
