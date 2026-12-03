-- #225: цалингийн ангилал (зөвхөн хоосон багана нэмнэ — одоо байгаа өгөгдөлд хүрэхгүй)
ALTER TABLE "StaffSalaryConfig" ADD COLUMN IF NOT EXISTS "salaryGroup" TEXT;
