-- #236: жолоочийн «Миний бүс биш» тэмдэглэл (зөвхөн бүтэц; захиалгын төлөв, мөнгө, үлдэгдэлд хамаагүй)
CREATE TABLE "ZoneFlag" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "driverId" UUID NOT NULL,
    "driverName" TEXT NOT NULL,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByName" TEXT,
    CONSTRAINT "ZoneFlag_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ZoneFlag_orderId_driverId_key" ON "ZoneFlag"("orderId", "driverId");
CREATE INDEX "ZoneFlag_status_createdAt_idx" ON "ZoneFlag"("status", "createdAt");
