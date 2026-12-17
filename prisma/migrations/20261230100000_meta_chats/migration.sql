-- #235: зараас эхэлсэн чатын тоо (Meta insights, зөвхөн бүтэц)
ALTER TABLE "MetaSpendDay" ADD COLUMN "chats" INTEGER NOT NULL DEFAULT 0;
