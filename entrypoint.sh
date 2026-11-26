#!/bin/sh
# loop เอง: รัน -> นอนจนถึงต้นชั่วโมงถัดไป (ไม่ต้องพึ่ง cron ใน container)
# - เขียน heartbeat ให้ HEALTHCHECK ตรวจ (รอบล่าสุดภายใน 90 นาที + exit 0)
# - แสดง log ทั้งทาง docker logs (stdout) และไฟล์ /app/data/quota-alert.log
set -u

HEARTBEAT=/app/data/heartbeat
LOG=/app/data/quota-alert.log
TMP=/app/data/.last-run.log

while true; do
  # รันแล้วเก็บผลลงไฟล์ชั่วคราว -> ได้ exit code จริง แล้วค่อย tee ขึ้น stdout
  node /app/quota-alert-line.js > "$TMP" 2>&1
  code=$?

  cat "$TMP" | tee -a "$LOG"
  rm -f "$TMP"

  printf '%s %s\n' "$(date +%s)" "$code" > "$HEARTBEAT"

  # หมุน log กันโตเกิน ~5 MB
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 5242880 ]; then
    mv -f "$LOG" "$LOG.1"
  fi

  now=$(date +%s)
  wait_s=$(( 3600 - now % 3600 ))
  [ "$wait_s" -lt 60 ] && wait_s=$(( wait_s + 3600 ))
  echo "$(date -Iseconds) exit=$code รอ ${wait_s}s จนถึงรอบถัดไป" | tee -a "$LOG"
  sleep "$wait_s"
done
