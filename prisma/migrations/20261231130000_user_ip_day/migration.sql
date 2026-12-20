-- #248: «🌐 Өөр газраас нэвтэрсэн» — хэн ямар IP-аас аль өдөр (УБ) ажилласан. Зөвхөн шинэ хүснэгт.
CREATE TABLE "UserIpDay" (
    "id" SERIAL NOT NULL,
    "userId" UUID NOT NULL,
    "ip" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "firstAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userAgent" TEXT,
    "ackAt" TIMESTAMP(3),
    "ackById" UUID,
    CONSTRAINT "UserIpDay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UserIpDay_userId_ip_day_key" ON "UserIpDay"("userId", "ip", "day");
CREATE INDEX "UserIpDay_day_idx" ON "UserIpDay"("day");
CREATE INDEX "UserIpDay_ip_day_idx" ON "UserIpDay"("ip", "day");
