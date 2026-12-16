-- #232: кампанит Meta дээр үүссэн цаг (ажилтны үнэлгээ) — зөвхөн бүтэц нэмнэ
ALTER TABLE "MetaAdCampaign" ADD COLUMN "createdTime" TIMESTAMP(3);
CREATE INDEX "MetaAdCampaign_createdTime_idx" ON "MetaAdCampaign"("createdTime");
