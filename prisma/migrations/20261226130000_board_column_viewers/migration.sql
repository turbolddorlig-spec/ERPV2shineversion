-- #229b: компанийн самбарын багана бүрийг сонгосон хүмүүст л харуулна (зөвхөн шинэ хүснэгт)
CREATE TABLE IF NOT EXISTS "BoardColumnViewer" (
  "columnId" INTEGER NOT NULL REFERENCES "BoardColumn"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "userId" TEXT NOT NULL,
  "addedByName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("columnId", "userId")
);
CREATE INDEX IF NOT EXISTS "BoardColumnViewer_userId_idx" ON "BoardColumnViewer"("userId");
