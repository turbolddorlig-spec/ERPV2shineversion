-- #229d: карт ↔ ERP бараа, олон линк, «Захиалсан» багана. Зөвхөн бүтэц нэмнэ (одоо байгаа өгөгдөл өөрчлөгдөхгүй)
ALTER TABLE "BoardCard" ADD COLUMN "productId" INTEGER;
ALTER TABLE "BoardCard" ADD COLUMN "reorderId" INTEGER;
ALTER TABLE "BoardCard" ADD COLUMN "links" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "BoardColumn" ADD COLUMN "marksOrdered" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "BoardCard_productId_idx" ON "BoardCard"("productId");
ALTER TABLE "BoardCard" ADD CONSTRAINT "BoardCard_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
