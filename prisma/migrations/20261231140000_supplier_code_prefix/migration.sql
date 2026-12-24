-- #253: нийлүүлэгчийн барааны кодын эхлэл (TUS, ERD …) — зөвхөн бүтэц нэмнэ
ALTER TABLE "SupplierShop" ADD COLUMN "codePrefix" TEXT;
CREATE UNIQUE INDEX "SupplierShop_codePrefix_key" ON "SupplierShop"("codePrefix");
