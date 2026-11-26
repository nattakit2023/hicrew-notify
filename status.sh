#!/usr/bin/env bash
# status.sh — สรุปสถานะสั้น ๆ: container / heartbeat / รอบถัดไป / log ล่าสุด
set -uo pipefail
cd "$(dirname "$0")"

CONTAINER="${CONTAINER:-hicrew-notify}"
HB="${HB:-data/heartbeat}"
LOG="${LOG:-data/quota-alert.log}"

echo "── container ────────────────────────────────"
if docker ps --filter "name=$CONTAINER" --format '{{.Names}}\t{{.Status}}' | grep -q "$CONTAINER"; then
  docker ps --filter "name=$CONTAINER" --format '{{.Names}}\t{{.Status}}'
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "$CONTAINER" 2>/dev/null || echo n/a)
  echo "healthcheck : $health"
else
  echo "ไม่ได้ทำงาน (หรือชื่ออื่น) — ลอง: docker ps -a | grep -i notify"
fi

echo
echo "── heartbeat ────────────────────────────────"
if [ -f "$HB" ]; then
  read -r ts code < "$HB"
  now=$(date +%s)
  age=$(( (now - ts) / 60 ))
  echo "รอบล่าสุด   : $age นาทีที่แล้ว · exit=$code"
  if [ "$code" != "0" ]; then
    echo "⚠️  รอบล่าสุดล้มเหลว — ดู '❌' ใน log ด้านล่าง"
  elif [ "$age" -gt 90 ]; then
    echo "⚠️  ไม่มีรอบใหม่เกิน 90 นาที — ลูปอาจค้าง"
  else
    echo "✅ ลูปทำงานปกติ"
  fi
  echo "รอบถัดไป    : ประมาณ $(( 60 - (age % 60) )) นาที"
else
  echo "ยังไม่มีไฟล์ heartbeat (ยังไม่เคยรันเสร็จ)"
fi

echo
echo "── 15 บรรทัดล่าสุดของ log ───────────────────"
if [ -f "$LOG" ]; then
  tail -15 "$LOG"
else
  echo "(ไม่พบ $LOG — ถ้าใช้ docker logs ให้ดู: docker compose logs --tail 30)"
fi
