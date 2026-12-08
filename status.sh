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
echo "── โหมด + จำนวนข้อความเดือนนี้ ───────────────"
MODE=$(grep -E '^SUBJECT=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d ' \r')
MODE=${MODE:-mac}
STATE="${STATE:-data/state.json}"
if [ -f "$STATE" ]; then
  MODE="$MODE" STATE="$STATE" node -e '
    const fs = require("fs");
    const state = JSON.parse(fs.readFileSync(process.env.STATE, "utf8"));
    const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit" })
      .format(new Date()).slice(0, 7);
    const sameMonth = state.month === month;
    const sent = sameMonth ? Number((state.msg && state.msg.sent) || 0) : 0;
    const items = Object.keys(state.items || state.pins || {}).length;
    console.log(`โหมด         : ${process.env.MODE} (${process.env.MODE === "pin" ? "ราย PIN" : "ราย MAC"})`);
    console.log(`เดือน        : ${month}${sameMonth ? "" : " (state ยังไม่รีเซ็ต — จะเริ่มใหม่รอบถัดไป)"}`);
    console.log(`ติดตามอยู่    : ${items} รายการ`);
    console.log(`ส่งแล้วเดือนนี้ : ${sent} ข้อความ (ดูเพดานจริง: node quota-alert-line.js --quota)`);
  ' 2>/dev/null || echo "โหมด         : $MODE (อ่าน state ไม่ได้)"
else
  echo "โหมด         : $MODE"
  echo "ยังไม่มี state (ยังไม่เคยส่งข้อความ หรือ DRY_RUN เปิดอยู่)"
fi

echo
echo "── 15 บรรทัดล่าสุดของ log ───────────────────"
if [ -f "$LOG" ]; then
  tail -15 "$LOG"
else
  echo "(ไม่พบ $LOG — ถ้าใช้ docker logs ให้ดู: docker compose logs --tail 30)"
fi
