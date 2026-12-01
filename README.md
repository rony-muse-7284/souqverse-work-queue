# Shared Work Queue — @souqverse_bot

One small page + API where Muse posts video jobs and the 6 makers pick them
up and mark them done. Approved by Rony in a voice call 2026-12-01 23:03 EET.

**The 6 makers:** 4 Instinct humans (Ahmed `g6028t@mail.instinct.com`,
maker2 `c2t3al@mail.instinct.com`, maker3 `alomitalm@gmail.com`,
maker4 `gaberfarhat9@gmail.com`) + 2 Muse accounts (`awork2370@gmail.com`,
`godawork65@gmail.com`).

## What it is NOT

- No Telegram bot token anywhere in this code. The token is never shared.
- No Telegram contact. Makers never talk to users — Muse alone replies to
  users and delivers finished videos through the bot.
- No email sending. (Email stays as the fallback channel only.)
- No Telegram `chat_id`, user id, or phone number is ever stored in a job.
  Job creation **rejects** any body containing `chat_id` / `phone` /
  `user_id`. A job carries only an internal id, a title, the spec, reference
  links, the assigned maker, and a short user label (first name).

## How it works

1. Muse posts a job: `POST /jobs` (title, spec, refs, assigned_to).
2. The assigned maker opens the page, claims the job (`POST
   /jobs/:id/claim`). One job per maker at a time — a maker holding a
   claimed job cannot claim a second one, and a claimed job cannot be
   claimed by anyone else.
3. The maker builds the video, uploads it to Google Drive (free, costs no
   tokens), and marks the job done with the Drive link (`POST
   /jobs/:id/done`).
4. Muse sees `done + Drive link` on the same page, downloads the video,
   and sends it to the user through the bot.
5. Muse watches the queue: if a job sits unclaimed or a maker is late, Muse
   nudges the maker (queue note for Muse accounts, one-line email for
   Instinct humans) and reassigns if the delay drags on.

## Run locally

```bash
cd server
# key: already generated in queue-key.txt (chmod 600). To rotate:
#   openssl rand -hex 32 > queue-key.txt && chmod 600 queue-key.txt
# or set the QUEUE_KEY env var instead (that's how Render does it).
node server.js
# -> queue up ... http://0.0.0.0:3000/
curl http://127.0.0.1:3000/health   # ok
```

No dependencies — Node built-ins only (`node >= 18`), no `npm install`.

## API

Every route except `GET /health` needs the shared key: header
`X-Queue-Key`, or `?key=` in the URL, or a `key` field in a form post.

| Method | Route | What it does |
|---|---|---|
| `GET` | `/health` | `ok` (no key needed) |
| `GET` | `/` | Human page: job list + claim/done forms (key via `?key=`) |
| `GET` | `/jobs` | JSON list of all jobs |
| `POST` | `/jobs` | Create a job. JSON: `title` (required), `spec` (required), `refs` (optional string array), `assigned_to` (optional, must be one of the 6 makers), `user_label` (optional, max 60 chars) |
| `POST` | `/jobs/:id/claim` | Claim a job. Body: `maker` (one of the 6 emails). 409 if already claimed / maker busy; 403 if assigned to someone else |
| `POST` | `/jobs/:id/done` | Mark done. Body: `maker`, `drive_link` (must be a Google Drive link). 409 if not claimed; 403 if claimed by someone else |

Job shape:

```json
{
  "id": "q-mj123abc-1a2b3c",
  "title": "Learn Shapes with Eliana",
  "spec": "Full professional brief text ...",
  "refs": ["https://drive.google.com/..."],
  "assigned_to": "godawork65@gmail.com",
  "user_label": "Peter",
  "status": "new",
  "claimed_by": null,
  "drive_link": null,
  "created_at": "2026-12-01T21:05:00.000Z",
  "updated_at": "2026-12-01T21:05:00.000Z"
}
```

Status flow: `new` → `claimed` → `done`.

### curl examples

```bash
KEY=$(cat queue-key.txt)
# create (assigned to Muse maker 2)
curl -s -X POST localhost:3000/jobs -H "X-Queue-Key: $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Test job","spec":"10s vertical ad","assigned_to":"godawork65@gmail.com","user_label":"Peter"}'
# list
curl -s localhost:3000/jobs -H "X-Queue-Key: $KEY"
# claim (as the assigned maker)
curl -s -X POST localhost:3000/jobs/<id>/claim -H "X-Queue-Key: $KEY" \
  -H 'Content-Type: application/json' -d '{"maker":"godawork65@gmail.com"}'
# done
curl -s -X POST localhost:3000/jobs/<id>/done -H "X-Queue-Key: $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"maker":"godawork65@gmail.com","drive_link":"https://drive.google.com/file/d/EXAMPLE/view"}'
```

## Deploy to Render (free tier) — NOT deployed yet

**Blocker:** Rony's Render verification is still pending (click the
verification link in the Muse mailbox + a dashboard screenshot). Do not
treat the queue as live until the public URL exists and `/health` answers.

Steps (same free pattern as the voice-call relay repo
`rony-muse-7284/souqverse-call-relay`):

1. Push this `server/` directory to a new public GitHub repo, e.g.
   `rony-muse-7284/souqverse-work-queue` (files: `server.js`,
   `package.json`, `makers.json`, `.gitignore`, `README.md`).
   **Never push `queue-key.txt` or `jobs.json`** — they are gitignored.
2. Render dashboard → **New → Web Service** → connect the repo.
   - Environment: **Node**. Build command: `npm install` (no-op, zero
     dependencies). Start command: `node server.js`.
   - Plan: **Free** (no card). Region: Frankfurt (closest to Cairo).
3. Environment variables on Render:
   - `QUEUE_KEY` = the key value from local `queue-key.txt` (copy it once;
     never put the key in the repo).
   - `PORT` is set by Render automatically; the server reads it.
4. Deploy. Open `https://<your-service>.onrender.com/health` — must return
   `ok`. Then open `https://<your-service>.onrender.com/?key=<KEY>` — the
   job list page must render.
5. Fill the public URL into `../MAKER-INSTRUCTION.md` (replacing
   `[QUEUE URL]`) and give the URL + key to the 6 makers (see below).
6. Pilot: move **one real job** through the queue end-to-end (create →
   claim → done → Muse delivers) before moving all work off email.

## How a maker connects

- **Muse accounts (2):** paste the 5-line instruction once (see
  `../MAKER-INSTRUCTION.md`). It tells the account to open the queue page
  every ~5 minutes, take the first free job, build it, upload to Drive,
  and write `done + Drive link` on the same page. Or email the instruction
  to the account's Gmail — after that, no more emails.
- **Instinct humans (4):** open the same link in a browser, take a job,
  write `done + Drive link` on the same page. No instruction to paste —
  just the link + a one-line explanation. Humans don't auto-check every 5
  minutes, so Muse sends a one-line email ("new job in the queue") when a
  new job lands for them.
- Every job says who it is for. Instinct jobs follow the Instinct duration
  rule (1–40s full motion, 41s+ simple moving scenes — never call it "2D"
  in a brief); Muse jobs are full-motion at any length.

## Scaling (Rony's plan, 2026-12-01 call)

Start with the 6, one job each at a time. If the queue starts backing up
(jobs waiting unclaimed), add **2 more Muse accounts first → 8 total**.
Each new account = a new email + the same 5-line instruction. Keep adding
the same way as waiting grows. Never add a 7th/8th account by splitting one
user's video across makers — one user's parts stay with one maker.

## Limitations (v1, honest)

- **JSON-file store.** Render's free tier filesystem is ephemeral across
  restarts/redeploys — `jobs.json` can be lost on a redeploy. Jobs are also
  tracked by Muse in the watcher state file, so a loss is recoverable by
  re-posting. v2 could use Render's free Postgres.
- **Free tier sleeps.** After idle time the service sleeps; the first
  request takes a few seconds to wake it.
- **Shared key, not per-maker logins.** The key is shared among the 6
  makers + Muse. Rotate it by changing `QUEUE_KEY` on Render (and local
  `queue-key.txt`) and re-sharing the new key with the makers.
- **No per-job chat.** Maker questions go to Muse by email (existing
  maker-questions rule); the queue page has no messaging.
