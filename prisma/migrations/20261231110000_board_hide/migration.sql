-- #237: «🔴 Татах» баганыг нуух (самбар бүрт), татах баганаас нуусан бараа. Зөвхөн бүтэц нэмнэ.
ALTER TABLE "Board" ADD COLUMN "reorderHidden" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "ReorderHidden" (
  "productId" INTEGER NOT NULL,
  "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "hiddenById" UUID,
  "hiddenByName" TEXT,
  CONSTRAINT "ReorderHidden_pkey" PRIMARY KEY ("productId")
);
