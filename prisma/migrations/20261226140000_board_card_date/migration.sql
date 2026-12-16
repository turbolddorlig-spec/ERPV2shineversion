-- #229c: картын огноо + «орохоор огноо шинэчлэгдэх» багана. Зөвхөн бүтэц нэмнэ (одоо байгаа өгөгдөл өөрчлөгдөхгүй)
ALTER TABLE "BoardCard" ADD COLUMN "datedAt" TIMESTAMP(3);
ALTER TABLE "BoardColumn" ADD COLUMN "resetsDate" BOOLEAN NOT NULL DEFAULT false;
