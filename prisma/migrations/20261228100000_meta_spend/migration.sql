-- #231: Meta-гийн өдөр бүрийн бодит зарцуулалт (зөвхөн бүтэц нэмнэ; хуучин өгөгдөлд хүрэхгүй)
CREATE TABLE "MetaSpendDay" (
  "campaignId" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "accountId" TEXT NOT NULL,
  "spendCents" INTEGER NOT NULL DEFAULT 0,
  "budgetCents" INTEGER,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MetaSpendDay_pkey" PRIMARY KEY ("campaignId", "day")
);
CREATE INDEX "MetaSpendDay_day_idx" ON "MetaSpendDay"("day");
