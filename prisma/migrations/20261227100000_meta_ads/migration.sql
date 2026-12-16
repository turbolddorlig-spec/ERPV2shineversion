-- #230: Meta Ads-аас бүүст автоматаар унших (зөвхөн бүтэц нэмнэ; хуучин өгөгдөлд хүрэхгүй)
ALTER TABLE "ProductMarketing" ADD COLUMN "dollarTotal" INTEGER;
ALTER TABLE "BoostEvent" ADD COLUMN "dollarTotal" INTEGER;

CREATE TABLE "MetaAdCampaign" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "adNumber" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT false,
  "dailyCents" INTEGER,
  "productId" INTEGER,
  "manualProductId" INTEGER,
  "matchNote" TEXT,
  "linkedByName" TEXT,
  "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MetaAdCampaign_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MetaAdCampaign_productId_idx" ON "MetaAdCampaign"("productId");
CREATE INDEX "MetaAdCampaign_manualProductId_idx" ON "MetaAdCampaign"("manualProductId");
CREATE INDEX "MetaAdCampaign_active_idx" ON "MetaAdCampaign"("active");
