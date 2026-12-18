-- #241: барааны линк (5 хүртэл) — Бараа хуудас ба Trello-гийн картын ганц эх сурвалж. Зөвхөн бүтэц нэмнэ (хоосон).
ALTER TABLE "Product" ADD COLUMN "links" TEXT[] DEFAULT ARRAY[]::TEXT[];
