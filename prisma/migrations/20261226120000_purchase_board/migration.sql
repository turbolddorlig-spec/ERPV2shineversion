-- #229: Бараа татах самбар (Trello шиг) — зөвхөн шинэ хүснэгтүүд, одоо байгаа өгөгдөлд хүрэхгүй
CREATE TABLE IF NOT EXISTS "Board" (
  "id" SERIAL PRIMARY KEY,
  "key" TEXT NOT NULL,
  "shopId" INTEGER,
  "rev" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "Board_key_key" ON "Board"("key");
CREATE UNIQUE INDEX IF NOT EXISTS "Board_shopId_key" ON "Board"("shopId");

CREATE TABLE IF NOT EXISTS "BoardColumn" (
  "id" SERIAL PRIMARY KEY,
  "boardId" INTEGER NOT NULL REFERENCES "Board"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "name" TEXT NOT NULL,
  "position" DOUBLE PRECISION NOT NULL,
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "BoardColumn_boardId_archivedAt_position_idx" ON "BoardColumn"("boardId", "archivedAt", "position");

CREATE TABLE IF NOT EXISTS "BoardCard" (
  "id" SERIAL PRIMARY KEY,
  "boardId" INTEGER NOT NULL REFERENCES "Board"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "columnId" INTEGER NOT NULL REFERENCES "BoardColumn"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "position" DOUBLE PRECISION NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "qty" INTEGER,
  "link" TEXT NOT NULL DEFAULT '',
  "note" TEXT NOT NULL DEFAULT '',
  "price" TEXT NOT NULL DEFAULT '',
  "cargo" TEXT NOT NULL DEFAULT '',
  "isNew" BOOLEAN NOT NULL DEFAULT false,
  "createdById" TEXT,
  "createdByName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMP(3),
  "archivedByName" TEXT,
  "receiptId" INTEGER,
  "receiptQty" INTEGER,
  "receiptAt" TIMESTAMP(3),
  "receiptByName" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS "BoardCard_receiptId_key" ON "BoardCard"("receiptId");
CREATE INDEX IF NOT EXISTS "BoardCard_columnId_archivedAt_position_idx" ON "BoardCard"("columnId", "archivedAt", "position");
CREATE INDEX IF NOT EXISTS "BoardCard_boardId_archivedAt_createdAt_idx" ON "BoardCard"("boardId", "archivedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "BoardCardImage" (
  "id" SERIAL PRIMARY KEY,
  "cardId" INTEGER NOT NULL REFERENCES "BoardCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "fileKey" TEXT NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "BoardCardImage_cardId_deletedAt_position_idx" ON "BoardCardImage"("cardId", "deletedAt", "position");

CREATE TABLE IF NOT EXISTS "BoardCardComment" (
  "id" SERIAL PRIMARY KEY,
  "cardId" INTEGER NOT NULL REFERENCES "BoardCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "userId" TEXT,
  "userName" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "BoardCardComment_cardId_id_idx" ON "BoardCardComment"("cardId", "id");
