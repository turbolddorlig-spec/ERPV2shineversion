#!/bin/sh
# zahialga• ERP V2 — нөөц хуулбар (аудит №2, #132)
#  - Өдөр бүр 03:00 (Улаанбаатар): database-ийн бүрэн хуулбар → /backups/daily (14), сар бүрийн → /backups/monthly (12)
#  - Хуулбар бүрийг шалгана: pg_dump алдаагүй, gzip бүтэн, хэмжээ > 10KB, төгсгөлийн тэмдэг байгаа. Эвдэрсэн бол хадгалахгүй.
#  - Хуучныг ЗӨВХӨН амжилттай хуулбарын дараа, ТООГООР нь устгана (бүтэлгүйтэл хэзээ ч сайн хуулбарыг устгахгүй).
#  - Google Drive холбогдсон бол (./setup-drive-backup.sh): daily 7, weekly 4, monthly 12 (Drive-ийн хогийн саванд хийхгүй, шууд устгана).
#  - Барааны зураг: зөвхөн серверийн /backups/media (эзний шийдвэр — Drive-д хуулахгүй).
#  - Төлөв /backups/.status/status.json → апп Супер админд анхааруулна (26 цаг хуулбаргүй, Drive алдаа, 80%+ дүүрсэн).
#  BACKUP_NOW=1 — одоо нэг удаа (daily); BACKUP_NOW=update — шинэчлэлтийн өмнөх (/backups/update; Drive-тэй бол серверт 1, үгүй бол 5)
set -eu
set -o pipefail
B=/backups
S=$B/.status
mkdir -p "$B/daily" "$B/monthly" "$B/update" "$B/media" "$S"
# #171: Тохиргооноос холбосон Drive (/drive/rclone.conf, апп бичнэ) давуу; эс бол хуучин ./setup-drive-backup.sh-ийнх.
# /drive зөвхөн уншигдах тул rclone-ийн токен шинэчлэлийг бичих боломжтой түр хуулбараар ажиллана.
choose_conf() {
  if [ -f /drive/rclone.conf ]; then
    cp /drive/rclone.conf /tmp/rclone-app.conf 2>/dev/null && chmod 600 /tmp/rclone-app.conf && export RCLONE_CONFIG=/tmp/rclone-app.conf && return 0
  fi
  export RCLONE_CONFIG="$B/.rclone/rclone.conf"
}
choose_conf
REMOTE="${DRIVE_REMOTE:-gdrive:zahialga-backup}"
RC="--drive-use-trash=false --retries 3 --low-level-retries 5"

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
put() { printf '%s' "$2" > "$S/.$1"; }
get() { cat "$S/.$1" 2>/dev/null || true; }
esc() { printf '%s' "$1" | tr -d '\r' | tr '\n"\\' '   ' | cut -c1-300; }
write_status() {
  drive=false; [ -f "$RCLONE_CONFIG" ] && drive=true
  cat > "$S/status.json.tmp" <<J
{"lastOk":"$(get lastOk)","lastFile":"$(get lastFile)","lastBytes":"$(get lastBytes)","lastErrorAt":"$(get lastErrorAt)","lastError":"$(esc "$(get lastError)")","warning":"$(esc "$(get warning)")","driveConfigured":$drive,"driveOkAt":"$(get driveOkAt)","driveErrorAt":"$(get driveErrorAt)","driveError":"$(esc "$(get driveError)")","driveUsedPct":"$(get driveUsedPct)","checkedAt":"$(ts)"}
J
  mv "$S/status.json.tmp" "$S/status.json"
}
fail() { echo "[backup] АЛДАА: $1" >&2; put lastErrorAt "$(ts)"; put lastError "$1"; write_status; return 1; }

# Хуучин бүтэц (/backups/erp-*.sql.gz) → daily/
for f in "$B"/erp-*.sql.gz; do [ -e "$f" ] && mv "$f" "$B/daily/"; done

# Хамгийн шинэ N-ээс бусдыг устгана (нэрээр эрэмбэлсэн — нэрэнд огноо бий)
prune_local() { { ls -1 "$1"/erp-*.sql.gz 2>/dev/null || true; } | sort -r | tail -n +"$(($2 + 1))" | xargs -r rm -f; }
prune_remote() {
  rclone lsf $RC --files-only "$REMOTE/$1" 2>/dev/null | grep '^erp-.*\.sql\.gz$' | sort -r | tail -n +"$(($2 + 1))" | while read -r x; do
    rclone deletefile $RC "$REMOTE/$1/$x"
  done
}

dump() { # $1 = эцсийн файл
  f="$1"; tmp="$f.tmp"
  rm -f "$tmp"
  if ! pg_dump -h db -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner | gzip > "$tmp"; then rm -f "$tmp"; fail "pg_dump амжилтгүй (database холбогдсонгүй?)"; return 1; fi
  if ! gzip -t "$tmp" 2>/dev/null; then rm -f "$tmp"; fail "gzip файл эвдэрсэн"; return 1; fi
  size=$(wc -c < "$tmp")
  if [ "$size" -lt 10240 ]; then rm -f "$tmp"; fail "хуулбар хэт жижиг ($size байт)"; return 1; fi
  if ! gunzip -c "$tmp" | tail -c 400 | grep -q "PostgreSQL database dump complete"; then rm -f "$tmp"; fail "хуулбар дутуу (төгсгөл алга)"; return 1; fi
  prev=$(get lastBytes)
  if [ -n "$prev" ] && [ "$size" -lt $((prev / 2)) ]; then put warning "Хуулбарын хэмжээ огцом багассан: $prev → $size байт ($(ts))"; else put warning ""; fi
  mv "$tmp" "$f"
  put lastOk "$(ts)"; put lastFile "$(basename "$f")"; put lastBytes "$size"
  echo "[backup] OK $(basename "$f") $size байт"
}

drive_ops() { # $1 = файл, $2 = төрөл — алхам бүр алдаа гарвал зогсоно
  f="$1"; n=$(basename "$f")
  rclone copyto $RC "$f" "$REMOTE/$2/$n" || return 1
  if [ "$2" = daily ]; then
    wk="erp-$(date +%G-W%V).sql.gz"
    if ! rclone lsf $RC --files-only "$REMOTE/weekly" 2>/dev/null | grep -qx "$wk"; then rclone copyto $RC "$f" "$REMOTE/weekly/$wk" || return 1; fi
    mo="erp-$(date +%Y%m).sql.gz"
    if ! rclone lsf $RC --files-only "$REMOTE/monthly" 2>/dev/null | grep -qx "$mo"; then rclone copyto $RC "$f" "$REMOTE/monthly/$mo" || return 1; fi
    prune_remote daily 7; prune_remote weekly 4; prune_remote monthly 12
  else
    prune_remote update 3
  fi
}
to_drive() { # $1 = файл, $2 = төрөл (daily|update)
  [ -f "$RCLONE_CONFIG" ] || { write_status; return 0; }
  if ! out=$(drive_ops "$1" "$2" 2>&1); then
    put driveErrorAt "$(ts)"; put driveError "$(echo "$out" | tail -n 3)"; echo "[backup] Drive АЛДАА: $out" >&2; write_status; return 0
  fi
  put driveOkAt "$(ts)"; put driveError ""
  # Дүүргэлт: 80%+ бол анхааруулга; 90%+ бол хамгийн хуучин сарын хуулбарыг устгана
  about=$(rclone about $RC --json "$REMOTE" 2>/dev/null || true)
  pct=$(echo "$about" | tr -d ' \n' | sed -n 's/.*"total":\([0-9]*\).*"used":\([0-9]*\).*/\1 \2/p' | awk '$1>0{printf "%d", $2*100/$1}')
  if [ -z "$pct" ]; then pct=$(echo "$about" | tr -d ' \n' | sed -n 's/.*"used":\([0-9]*\).*"total":\([0-9]*\).*/\2 \1/p' | awk '$1>0{printf "%d", $2*100/$1}'); fi
  put driveUsedPct "${pct:-}"
  if [ -n "${pct:-}" ] && [ "$pct" -ge 90 ]; then
    old=$(rclone lsf $RC --files-only "$REMOTE/monthly" 2>/dev/null | sort | head -n 1)
    [ -n "$old" ] && rclone deletefile $RC "$REMOTE/monthly/$old" && echo "[backup] Drive 90%+ — хамгийн хуучин сарын хуулбар устгав: $old"
  fi
  write_status
}

media() {
  # Зөвхөн шинэ файлыг хуулна (зураг өөрчлөгддөггүй — UUID нэр)
  # #229: самбарын (board) зураг ч мөн адил
  if [ -d /uploads/products ] || [ -d /uploads/board ]; then
    (cd /uploads && find products board -type f 2>/dev/null) | while read -r f; do
      if [ ! -e "$B/media/$f" ]; then mkdir -p "$B/media/$(dirname "$f")" && cp -p "/uploads/$f" "$B/media/$f"; fi
    done
  fi
  echo "[backup] зураг: $(find "$B/media" -type f | wc -l) файл"
}

# Аудит #161 (эзний шийдвэр): Google Drive холбогдсон бол хуучин хуулбарууд ЗӨВХӨН Drive-д (7 өдөр, 4 долоо хоног, 12 сар) —
# серверт сүүлийн 2 өдөр + шинэчлэлтийн өмнөх 1 л үлдэнэ (2 жилийн дараа ~1GB/хуулбар — серверийн диск дүүрэхгүй).
# Drive холбогдоогүй бол серверт хуучнаараа (14 өдөр, 12 сар, 5 шинэчлэлт) — хуулбаргүй үлдэхгүй.
drive_on() { [ -f "$RCLONE_CONFIG" ]; }
run_daily() {
  choose_conf
  f="$B/daily/erp-$(date +%Y%m%d-%H%M).sql.gz"
  dump "$f" || return 1
  media || true
  write_status
  to_drive "$f" daily
  if drive_on; then
    prune_local "$B/daily" 2
    prune_local "$B/monthly" 0
  else
    prune_local "$B/daily" 14
    mo="$B/monthly/erp-$(date +%Y%m).sql.gz"
    [ -e "$mo" ] || cp -p "$f" "$mo"
    prune_local "$B/monthly" 12
  fi
  write_status
}
run_update() {
  choose_conf
  f="$B/update/erp-$(date +%Y%m%d-%H%M%S)-update.sql.gz"
  dump "$f" || return 1
  write_status
  to_drive "$f" update
  if drive_on; then prune_local "$B/update" 1; else prune_local "$B/update" 5; fi
  write_status
  echo "$f"
}

case "${BACKUP_NOW:-}" in
  update) run_update; exit $? ;;
  ?*) run_daily; exit $? ;;
esac
write_status
while true; do
  if [ "$(date +%H%M)" = "0300" ]; then run_daily || true; sleep 61; fi
  # #171: Тохиргооны «Одоо хуулбар авах» (апп /drive/backup-now-д цаг бичнэ) — шинэ хүсэлт бүрт нэг удаа
  if [ -f /drive/backup-now ]; then
    req=$(cat /drive/backup-now 2>/dev/null || true)
    if [ -n "$req" ] && [ "$req" != "$(get nowDone)" ]; then put nowDone "$req"; echo "[backup] Тохиргооноос «Одоо хуулбар авах»"; run_daily || true; fi
  fi
  # Холбох / салгахад «Drive холбогдсон эсэх» төлөв шууд шинэчлэгдэнэ (зөвхөн өөрчлөгдвөл — checkedAt-ийг дэмий шинэчлэхгүй)
  choose_conf
  now_drive=false; [ -f "$RCLONE_CONFIG" ] && now_drive=true
  if [ "$now_drive" != "${last_drive:-}" ]; then [ -n "${last_drive:-}" ] && write_status; last_drive=$now_drive; fi
  sleep 30
done
