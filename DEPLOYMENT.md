# DEPLOYMENT — ตั้งแต่ตั้ง LINE Messaging API จนบอททำงานจริง

คู่มือนี้เริ่มจาก **ศูนย์** (ยังไม่มีบอท LINE) ไปจนถึง container ทำงานทุกชั่วโมงบน server
ทำตามลำดับได้เลย ใช้เวลาประมาณ 45–60 นาที

```
เฟส 0  สร้าง LINE OA + เปิด Messaging API        (10 นาที)
เฟส 1  เอา Channel access token + groupId        (10 นาที)
เฟส 2  ทดสอบด้วย curl (ยังไม่ต้องมี server)       (5 นาที)
เฟส 3  เตรียม server (docker + git)              (10 นาที)
เฟส 4  เอาโค้ดขึ้น server + ตั้ง .env.prod        (10 นาที)
เฟส 5  build → seed token → up  (ลำดับห้ามสลับ)  (10 นาที)
เฟส 6  ตรวจ + เปิดใช้งานจริง (DRY_RUN=0)         (10 นาที)
เฟส 7  Monitoring + Rollback
```

---

## เฟส 0 — สร้าง LINE Official Account + เปิด Messaging API

1. เข้า <https://manager.line.biz> → **Create an account** (หรือใช้ OA เดิมของบริษัท)
   - ตั้งชื่อ เช่น `Hicrew Quota Alert` · เลือกประเภทธุรกิจ · ตั้งรูป/ปก (ไม่บังคับ)
2. ในหน้า OA Manager → **Settings → Messaging API → Enable Messaging API**
   - เลือก **Provider** (สร้างใหม่ เช่น `hicrew` หรือใช้ของบริษัทที่มีอยู่)
   - ตั้งชื่อ channel เช่น `hicrew-notify`
   - กด **Agree / OK** → ระบบจะพาไปที่ LINE Developers Console
3. ใน LINE Developers Console → channel ที่เพิ่งสร้าง → แท็บ **Messaging API** → ตั้งค่า:
   | หัวข้อ | ตั้งเป็น | ทำไม |
   |---|---|---|
   | **Channel access token (long-lived)** | กด **Issue** แล้ว copy | ใช้ยิงข้อความ (เก็บเป็นความลับ) |
   | Auto-reply messages | **Disable** | ไม่งั้นบอทตอบแชทมั่วทุกครั้ง |
   | Greeting messages | **Disable** | เหตุผลเดียวกัน |
   | Webhook | ไม่ต้องตั้ง (ปิดไว้ได้) | บอทนี้ส่งอย่างเดียว ไม่รับ event |
   | Response mode | **Bot** | ต้องมีเพื่อให้ push ได้เต็มที่ |
4. **ต้องเปิด "Allow bot to join group chats"** (แท็บ Messaging API) — **ค่าเริ่มต้นคือปิด** ถ้าไม่เปิด
   บอทจะถูกปฏิเสธ/เด้งออกจากกลุ่มทันทีที่ถูกเชิญ
5. OA Manager → **Settings → Response settings → Chat** ควรเปิดไว้ (ถ้าปิดบางกรณีบอทเข้ากลุ่มไม่ได้)

> ⚠️ LINE อนุญาต **OA ได้เพียง 1 ตัวต่อกลุ่ม** — ถ้าในกลุ่มมี OA อื่นอยู่แล้ว ต้องเอาตัวเก่าออกก่อน

> ⚠️ **แผนฟรี/ถูกมีเพดานข้อความ/เดือน** (เช่น 300) — ดูตัวเลขจริงด้วย `--quota` ในเฟส 6
> 1 ครั้งที่ push ถ้าแบ่งเป็น 3 chunk = นับ 3 ข้อความ (บอทนับตาม chunk จริง)

---

## เฟส 1 — เอา `groupId` ของกลุ่มที่จะรับแจ้งเตือน

### วิธี A — มีอยู่แล้ว (กรณีใช้กลุ่มเดิม)
ถ้าเคยรันบอทนี้มาก่อน ดูค่าจาก `.env` เดิม: `LINE_GROUP_ID=C...` (ยาว ๆ ขึ้นต้นด้วย `C`) → ใช้ค่านั้นต่อ

### ⚠️ groupId ผูกกับ "กลุ่ม" ไม่ใช่ "บอท"

- `groupId` (`C...`) คือรหัสของ **ห้องแชทกลุ่ม** — สร้างครั้งเดียวแล้วคงที่ตลอด
- บอทตัวใหม่ใช้ groupId เดิมได้ **ถ้าเข้าไปอยู่ในกลุ่มเดียวกันแล้ว** (ไม่ต้องขอใหม่)
- แต่ LINE อนุญาต **OA ได้เพียง 1 ตัวต่อกลุ่ม** → ถ้า OA ตัวเก่ายังอยู่ในกลุ่ม ตัวใหม่จะเข้าไม่ได้/ถูกเด้งออก
  → ต้อง **เอา OA ตัวเก่าออกจากกลุ่มก่อน** แล้วเชิญตัวใหม่ (groupId เดิมใช้ได้ทันที)
- ต้องขอ groupId ใหม่เฉพาะกรณี **สร้างกลุ่มใหม่** (คนละห้อง)

### วิธี B — ยังไม่มี groupId (ไม่ต้องมี server)

1. เปิด <https://webhook.site> → copy **Your unique URL** (เช่น `https://webhook.site/abcd-1234`)
2. LINE Developers Console → channel → **Messaging API → Webhook settings**
   - Webhook URL = URL จากข้อ 1 → กด **Verify** (ต้องขึ้น Success) → เปิด **Use webhook**
3. ในแอป LINE: สร้างกลุ่ม (เช่น `Hicrew แจ้งเตือน`) → **เชิญบอทเข้ากลุ่ม**
   - Add friend → ค้นหา OA ด้วย **Basic ID** (`@xxx`) ที่อยู่ในหน้า OA Manager
4. กลับไปดู webhook.site → จะมี event ใหม่ → เปิดดู JSON → จดค่า
   ```json
   { "type": "join", "source": { "type": "group", "groupId": "C1a2b3c4d5..." } }
   ```
   ค่า `source.groupId` = ค่าที่ต้องใส่ใน `LINE_GROUP_ID`
5. หลังได้ค่าแล้ว **ปิด webhook** ใน LINE console (ไม่ต้องใช้ต่อ) และลบ URL ใน webhook.site

> เหตุผลที่ต้องมี groupId: LINE Messaging API ต้องระบุ `to` เป็น `C...` (group) หรือ `U...` (user)
> — ส่งเข้าห้องแชทส่วนตัวของ OA ไม่ได้ตรง ๆ

---

## เฟส 2 — ทดสอบด้วย curl ก่อนแตะ server

```bash
TOKEN='<channel access token>'
GROUP='C...'    # groupId จากเฟส 1

# 1) token ใช้ได้ไหม + ชื่อบอท
curl -s https://api.line.me/v2/bot/info -H "Authorization: Bearer $TOKEN"

# 2) เพดานข้อความของแผน + ใช้ไปแล้วเท่าไร
curl -s https://api.line.me/v2/bot/message/quota -H "Authorization: Bearer $TOKEN"
curl -s https://api.line.me/v2/bot/message/quota/consumption -H "Authorization: Bearer $TOKEN"

# 3) ส่งข้อความจริง 1 ครั้ง (นับ 1 ข้อความ)
curl -s -X POST https://api.line.me/v2/bot/message/push \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"to\":\"$GROUP\",\"messages\":[{\"type\":\"text\",\"text\":\"ทดสอบบอท ✅\"}]}"
```

ผลที่ต้องได้: ข้อ 2 ได้ JSON (`{"type":"limited","value":300}` / `{"totalUsage":12}`), ข้อ 3 ได้ `{}` และมีข้อความเข้ากลุ่ม

| อาการ | สาเหตุ | แก้ |
|---|---|---|
| `401 Unauthorized` | token ผิด/ถูก revoke | Issue ใหม่ใน console |
| `403 Forbidden` | ยังไม่เปิด Messaging API / plan ไม่รองรับ push | เปิด Messaging API, ตรวจแพ็กเกจ OA |
| `400` + `to` | `to` ผิดรูปแบบ (ต้องขึ้นต้น `C` หรือ `U`) | ตรวจ groupId |
| `{}` แต่ไม่มีข้อความ | บอทไม่ได้อยู่ในกลุ่ม / ถูก блок | เชิญบอทเข้ากลุ่มใหม่ |

---

## เฟส 3 — เตรียม server

```bash
ssh <user>@<server>
docker --version && docker compose version && git --version
```

ถ้ายังไม่มี Docker (Ubuntu 22.04/24.04):

```bash
sudo apt update && sudo apt install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt update && sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker "$USER"   # แล้ว logout/login ใหม่
```

> ต้องเข้าถึง API ของเราได้ (เช่น `curl -s https://<api-host>/health` → 200)
> ถ้า API อยู่หลัง VPN/วงใน ต้องเปิด tunnel ก่อน (ดูหัวข้อ "ถ้าเครื่อง Prod ต้องต่อ Tunnel" ใน README)

---

## เฟส 4 — เอาโค้ดขึ้น server + ตั้ง `.env.prod`

```bash
git clone https://github.com/nattakit2023/hicrew-notify.git ~/hicrew-notify
cd ~/hicrew-notify
git checkout dev

cp .env.prod.example .env.prod
vi .env.prod
chmod 600 .env.prod
ln -sfn .env.prod .env      # docker compose อ่านไฟล์ชื่อ .env (env_file) — deploy.sh ทำให้อัตโนมัติถ้ายังไม่มี
```

ค่าที่ต้องกรอกใน `.env.prod`

| ตัวแปร | ตัวอย่าง | หมายเหตุ |
|---|---|---|
| `API_BASE_URL` | `https://hicrew-api.<domain>` | เอามาจาก DevTools ของ Backoffice prod |
| `SUBJECT` | `mac` | `mac` = เฉพาะรหัส `MAC:xxxxxxxxxxxx` (ค่าเริ่มต้น) · `pin` = เฉพาะ PIN ปกติ |
| `REPORT_NAME` | `quota_alert.pins` | ใช้ report เดียวกันทั้งสองโหมด |
| `NEAR_PCT` | `70` | เกณฑ์แจ้งเตือนแรก |
| `MAX_MSG_PER_MONTH` | `250` | กันชนเพดานแผน (0 = ไม่จำกัด) |
| `SHOW_MSG_COUNT` | `0` หรือ `1` | แนบ "📨 เดือนนี้ส่งแล้ว N ข้อความ" ท้ายข้อความ |
| `AUTH` | `refresh` | ใช้ refresh token ของ Logto |
| `REFRESH_VIA` | `api` | ให้ backend แลก token ให้ (ไม่ต้องมี client_secret) |
| `LOGTO_ENDPOINT` | `https://logto.<domain>` | issuer |
| `LOGTO_CLIENT_ID` | `u99...` | client ของ Backoffice **environment เดียวกับ API_BASE_URL** |
| `REFRESH_TOKEN_FILE` | `/app/data/token-store.json` | ใน container |
| `STATE_FILE` | `/app/data/state.json` | ต้องแยกจาก staging |
| `LOCK_FILE` | `/app/data/.quota-alert.lock` | กันรอบทับกัน |
| `LINE_CHANNEL_TOKEN` | `eyJ...` | จากเฟส 0 |
| `LINE_GROUP_ID` | `C...` | จากเฟส 1 |
| `DRY_RUN` | `1` | **เริ่มที่ 1** ก่อน แล้วค่อยเปลี่ยนเป็น 0 ในเฟส 6 |

### ขอ refresh token (ทำบนเครื่องคุณ ไม่ใช่ server)

1. เปิด Chrome **Incognito** → login Backoffice ของ environment นั้น
2. F12 → แท็บ **Network** → ช่อง filter พิมพ์ `callback`
3. reload หน้า → คลิก request `POST /auth/callback` → แท็บ **Response**
4. copy ค่า `refresh_token`

> ⚠️ token ผูกกับ environment: **Prod token ใช้กับ staging API ไม่ได้** (`invalid_grant`)
> ⚠️ อย่าวาง token ลงแชท/issue — ใส่ผ่านคำสั่งในเฟส 5 เท่านั้น

---

## เฟส 5 — build → seed token → up (**ลำดับห้ามสลับ**)

```bash
cd ~/hicrew-notify
docker compose build

# seed refresh token (ครั้งเดียวต่อเครื่อง)
docker compose run --rm quota-alert node quota-alert-line.js --set-refresh-token '<REFRESH_TOKEN>'

# สตาร์ท
./deploy.sh --no-pull
```

**ทำไมต้อง build → seed → up**
ถ้า `up -d` ก่อน seed: รอบแรกจะจบด้วย exit 1 (ไม่มี token) → healthcheck ขึ้น `unhealthy`
แล้วดูเหมือน "บอทพัง" ทั้งที่แค่ยังไม่เคย seed

`deploy.sh` ทำให้อัตโนมัติ: ตรวจ env → `git pull` → `node --check` + `--selftest` → `build` + `up -d` → `status` → `--check`
ตัวเลือก: `--check-only` (ตรวจอย่างเดียว) · `--no-pull` (ไม่ดึงโค้ดใหม่) · `BRANCH=main` · `ENV_FILE=.env.prod`

---

## เฟส 6 — ตรวจ + เปิดใช้งานจริง

```bash
# 1) ตรวจทุกอย่าง (env / auth / report / ข้อมูล / LINE)
docker compose run --rm quota-alert node quota-alert-line.js --check

# 2) ดูโควตาข้อความ LINE ของเดือนนี้
docker compose run --rm quota-alert node quota-alert-line.js --quota

# 3) ส่งข้อความทดสอบเข้ากลุ่ม 1 ครั้ง
docker compose run --rm quota-alert node quota-alert-line.js --test-line

# 4) ดูข้อความจริงจากข้อมูลจริง (แต่ไม่ส่ง)
docker compose run --rm -e DRY_RUN=1 quota-alert node quota-alert-line.js

# 5) เปิดใช้งานจริง
sed -i 's/^DRY_RUN=.*/DRY_RUN=0/' .env.prod
./deploy.sh --no-pull
./status.sh
```

`./status.sh` ต้องเห็น

```
healthcheck : healthy
รอบล่าสุด   : 0 นาทีที่แล้ว · exit=0
✅ ลูปทำงานปกติ
โหมด         : mac (ราย MAC)
ติดตามอยู่    : N รายการ
ส่งแล้วเดือนนี้ : N ข้อความ
```

---

## เฟส 7 — Monitoring + Rollback

| งาน | คำสั่ง |
|---|---|
| สถานะรวม | `./status.sh` |
| log สด | `docker compose logs -f --tail 50` |
| log durable | `tail -f data/quota-alert.log` |
| heartbeat | `cat data/heartbeat` → `<epoch> <exit code>` |
| โควตาข้อความคงเหลือ | `docker compose exec quota-alert node quota-alert-line.js --quota` |

**ตารางเดินตรวจรายสัปดาห์**

| อะไร | เกณฑ์ |
|---|---|
| healthcheck | `healthy` ตลอด |
| heartbeat | อายุ < 90 นาที และ exit=0 |
| ข้อความ LINE | เหลือ > 20% ของแผน (ถ้าใกล้ ให้เพิ่ม `MAX_MSG_PER_MONTH` หรือลด `NEAR_PCT` ลง/เพิ่มรอบห่างขึ้น) |
| log | ไม่มี `❌` ติดกัน 2 รอบ |

**Rollback**

```bash
git log --oneline -5           # เลือก commit ก่อนหน้า
git checkout <commit>
./deploy.sh --no-pull
```

หยุดทั้งหมด: `docker compose down` (ข้อมูลใน `./data` ยังอยู่)

---

## Checklist (ติ๊กทีละข้อ)

```
[ ] เฟส 0  เปิด Messaging API + ปิด auto-reply/greeting + issue token
[ ] เฟส 0  เปิด "Allow bot to join group chats" = Allow (ค่าเริ่มต้นของ LINE คือปิด)
[ ] เฟส 1  ได้ groupId (ขึ้นต้นด้วย C) และบอทอยู่ในกลุ่มแล้ว (ตรวจด้วย members/count)
[ ] เฟส 2  curl: /v2/bot/info → 200 · quota → limited/300 · push → {}
[ ] เฟส 3  docker + docker compose + git พร้อม · curl API ได้ 200
[ ] เฟส 4  .env.prod ครบ 5 ค่าหลัก (API_BASE_URL, LINE_CHANNEL_TOKEN, LINE_GROUP_ID, LOGTO_*, AUTH=refresh) + chmod 600 + symlink .env
[ ] เฟส 5  build → --set-refresh-token → ./deploy.sh --no-pull
[ ] เฟส 6  --check ✅ ทั้งหมด · --quota เห็นเพดาน · --test-line มีข้อความเข้ากลุ่ม
[ ] เฟส 6  DRY_RUN=1 เห็นข้อความถูกต้อง → DRY_RUN=0 → ./deploy.sh --no-pull
[ ] เฟส 7  ./status.sh = healthy + heartbeat ใหม่ทุกชั่วโมง
[ ] เก็บ token/ไฟล์ .env.prod เป็นความลับ (chmod 600, ไม่ commit)
```

---

## ปัญหาที่เจอบ่อย

| อาการ | สาเหตุ | แก้ |
|---|---|---|
| `❌ รายงาน 'quota_alert.pins' ยังไม่มี... (404)` | ยังไม่ลงทะเบียน report ใน DB ของ API นั้น | `psql "$DATABASE_URL" -f register-report.sql` |
| `invalid_grant` | refresh token ของคนละ environment / ถูกใช้ไปแล้ว | ขอ token ใหม่จาก Backoffice ของ environment เดียวกับ `API_BASE_URL` |
| `env file .../.env not found` | compose อ่าน `.env` (ไม่ใช่ `--env-file`) | `ln -sfn .env.prod .env` แล้ว `./deploy.sh --no-pull` |
| `docker compose logs` ว่าง | เวอร์ชันเก่ายังไม่ tee log | อัปเดตเป็น commit ที่มี `ef98fc5` ขึ้นไป |
| healthcheck `unhealthy` | seed token ไม่สำเร็จ / รอบแรก exit≠0 | ดู `docker compose logs` แล้ว seed ใหม่ |
| ข้อความไม่เข้า | บอทไม่ได้อยู่ในกลุ่ม / `to` ผิด / เพดานหมด | `--quota` + เชิญบอทใหม่ |
| **บอทเด้งออกจากกลุ่มทันทีที่เชิญ** | ยังไม่เปิด **Allow bot to join group chats** (LINE ปิดเป็นค่าเริ่มต้น) | Developers Console → Messaging API → Allow bot to join group chats → **Allow** → เชิญใหม่ |
| บอทเข้าค้างสถานะรอ | กลุ่มเปิด approval flow | ให้แอดมินกลุ่มอนุมัติ |
| เชิญแล้วเด้งออกอีก ทั้งที่เปิด Allow แล้ว | ในกลุ่มมี OA อื่นอยู่แล้ว (LINE ให้ OA ได้ 1 ตัว/กลุ่ม) | สร้างกลุ่มใหม่ หรือเอา OA ตัวเก่าออก |
| ตรวจว่าบอทอยู่จริงไหม | — | `curl -s "https://api.line.me/v2/bot/group/$GROUP/members/count" -H "Authorization: Bearer $TOKEN"` → `{"count":N}` |
| **เปลี่ยนบอทใหม่แล้วส่งไม่เข้า (`400 Failed to send messages`)** | groupId ยังใช้ได้ แต่ **บอทตัวใหม่อยู่ในกลุ่มหรือยัง** | ตรวจ `members/count` (403 = ยังไม่อยู่) → เอา OA ตัวเก่าออกจากกลุ่ม → เชิญตัวใหม่ → groupId เดิมใช้ได้เลย |
| ตัวเลขซ้ำกันหลายบรรทัด | MAC หลายตัวอยู่ใต้เจ้าของเดียวกัน (one-node-per-owner) | เป็นพฤติกรรมของระบบ — ใช้ `SUBJECT=pin` ถ้าต้องการราย PIN |
