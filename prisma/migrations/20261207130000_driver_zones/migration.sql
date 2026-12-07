-- #228: жолоочийн бүс, «Бүс идэвхтэй» (зөвхөн бүтэц нэмнэ — одоо байгаа өгөгдөлд хүрэхгүй)
ALTER TABLE "DriverSetting" ADD COLUMN IF NOT EXISTS "zoneActive" BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS "DriverZone" (
  "id" SERIAL PRIMARY KEY,
  "driverId" UUID NOT NULL,
  "province" TEXT NOT NULL,
  "district" TEXT,
  "khoroo" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdByName" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "DriverZone_driverId_idx" ON "DriverZone"("driverId");
CREATE INDEX IF NOT EXISTS "DriverZone_province_district_khoroo_idx" ON "DriverZone"("province", "district", "khoroo");
