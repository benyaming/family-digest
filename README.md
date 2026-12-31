# Family Brief / Семейная сводка

A personal assistant for the flood of school, kindergarten, and activity WhatsApp groups. It reads selected groups, turns Hebrew conversations into Russian digests, and sends actionable updates to both parents on Telegram. Runs as **one Docker container**, with SQLite and the WhatsApp session in a persistent volume.

This is a working first version, with automated integration tests. Connecting your real accounts and assessing your chosen model against real school messages are still required.

## What you can do

- Request `/summary 24h`, `/summary 7d`, or `/summary 48h Название группы`. A digest is named by the days it covers. First comes what is on the days before the next digest, under a heading for each (**Завтра, четверг, 31 декабря**), then what else there is to do (**Сделать**), then a line or two for each group with something else worth knowing (**В группах**), folded under the child and the group until it is tapped. Last, for each group, come the videos and photos of people that were sent, which are only mentioned, and what could not be read. In Telegram it is a [rich message](https://core.telegram.org/bots/api#sendrichmessage), which needs a recent app; if Telegram refuses it, the same digest is sent as plain text. The API and the CLI return plain text.
- Receive a scheduled Russian digest, initially at **20:00 in Asia/Hebron**. Add multiple schedules if you prefer a morning and evening digest. None is sent on Fridays and Saturdays, nor on Jewish holidays (as kept in Israel) and the days before them; the next one covers those days too. Alerts keep coming. Set `skipRestDays` to `false` in `config.json` for a digest every day, or for a schedule of Fridays only.
- Be reminded the evening before. Whatever a digest told of that has a day, such as a test, a parents' meeting or a sale at school, is kept until then and told again in the last digest before that day: Thursday's speaks of Friday to Sunday. Such a digest is sent even when nobody wrote anything new. A message that moves the thing or calls it off, or an edit of the one that announced it, changes the reminder too.
- Receive separate alerts for actionable cancellations, pickup changes, safety notices, and nearby deadlines. Routine conversation goes into summaries. Normal notifications wait through quiet hours, initially 22:00–07:00; urgent notices and replies to your commands bypass them.
- Hear about each thing once, across all groups. Follow-up talk, reminders and the same notice forwarded elsewhere stay silent; a change of time, place or date, a cancellation or a new requirement is sent as just the change. A notice already known that turns up in another child's group is sent once as «Также …». Everything one post asks for is one message. An open question is not an alert. Something parents raise among themselves is sent when it starts and once more when staff answers it; what they add in between waits for the digest, unless it becomes an emergency.
- Ask `/ask Когда экскурсия и что нужно взять?`, or type a question in Russian. The assistant creates Hebrew search terms, retrieves original messages, and answers from them. Alerts, digests and answers carry no quotes or message IDs.
- Keep parent-confirmed family facts with `/remember`, review AI suggestions with `/candidates`, and inspect saved discussion topics with `/topics`.
- Have pictures with text in them, PDF and Word documents, and voice messages read like any other message, by [models you choose](#1-create-private-configuration). What the model takes for a photo of people is not read, only mentioned.
- Look up the original Hebrew messages with `/search`. Every finding still records its source IDs, available through the API and MCP.
- Let **Nous Research Hermes Agent** use the same history, memory, and summaries through MCP.

## How it works

```mermaid
flowchart LR
  WA[Selected WhatsApp groups] --> B[Baileys linked device]
  B --> DB[(SQLite history + search)]
  DB --> AI[Configurable AI model]
  F[Family context + confirmed memory] --> AI
  AI --> D[Digests + answers]
  AI --> A[Actionable alert filter]
  A --> O[Persistent delivery queue]
  D --> O
  O --> TG[Parents on Telegram]
  H[Hermes MCP] --> API[Authenticated local API]
  API --> DB
  API --> AI
```

The WhatsApp client only ingests the group IDs you have selected. The AI receives the relevant text, timestamps, group context, and confirmed family facts. It has no tools and cannot send messages itself. The application validates its output and source IDs before using it. Model-produced memory stays unconfirmed until you save it explicitly.

### It cannot write to WhatsApp

The linked account is read-only by construction, not by convention. Baileys exposes 170 methods on its socket, 77 of which change something on WhatsApp's side — sending messages, read receipts, group administration, profile edits, blocking. The guard governs what *this app* can call; it does not sit between Baileys and the network, so the protocol traffic any linked device sends is unaffected either way. The socket is wrapped in an allow-list proxy that permits nine things, and nothing else:

| Allowed | Why |
|---|---|
| `ev` | receive events |
| `ws` | a live `isOpen` view, never the raw transport — its `send()` is unreachable |
| `authState` | is this device registered |
| `end` | close the connection locally |
| `requestPairingCode` | link this device |
| `logout` | unlink this device, on your explicit request |
| `groupFetchAllParticipating` | read group names |
| `resyncAppState` | fetch your own chat settings: archived, last activity |
| `fetchMessageHistory` | ask for older messages in a group you just followed |

`resyncAppState` deserves a note: it is framed as an `iq type="set"` because that is how WhatsApp's app-state protocol *requests* state, and it changes nothing on the account. Baileys already calls it on every connect; allowing it only lets the app ask for a fresh snapshot when archive state is missing.

`fetchMessageHistory` is the one genuine send, and it is deliberate. WhatsApp only ships chat history when a device is linked, so a group you follow later would start from empty. It relays a protocol message to your **own** account (`category: 'peer'`) asking for older messages in that one chat: it is never delivered to a conversation and no other participant can see it. It fires automatically, in the background, on the group's first incoming message — which is the earliest point there is a message to page backwards from.

Everything else throws `WhatsAppWriteBlocked` when called, and never reaches WhatsApp. A deny-list would rot as Baileys grows; this fails closed, so a future change cannot quietly acquire the ability to write. The guard also refuses assignment and deletion, so it cannot be patched around at runtime. `markOnlineOnConnect` is off, so using this app never makes the account appear online.

Two honest limits. Baileys still performs the protocol-level acknowledgements any linked device must send to stay connected — those are inseparable from being a WhatsApp Web client. And *read receipts* (blue ticks) are only ever sent by `readMessages`, which is blocked, so reading a group through this app does not mark it read for anyone.

## Deploying to a server

The image carries nothing private: no `.env`, no `config.json`, no database. GHCR publishes it private by default, so either make the package public once in the repository's settings or `docker login ghcr.io` on the server before pulling. Everything secret stays in your environment file and the data volume on the host.

```sh
# on the server: one folder with the settings; the user with UID 1000 owns it
sudo install -d -m 0750 -o 1000 -g 1000 /srv/family-brief
# fill in .env there from .env.prod.example, and chmod 600 it

# from a checkout, for the commit whose image CI has published (default: origin/main)
FRESH=1 DEPLOY_HOST=<ssh host> scripts/deploy.sh [git-ref]
```

The script sends the commit's `compose.prod.yaml`, pins the image `sha-<commit>` by digest, checks the settings with the new image, takes a verified copy of the database into `backups/`, and only then replaces the container. The data live in `data/` beside the compose file. Earlier compose files are kept in `releases/`, and `deploys.log` says what ran when.

No configuration file is needed. Children, groups and notes are managed from Telegram and stored in the database, so a fresh deployment needs only the environment; `compose.prod.yaml` deliberately leaves `CONFIG_PATH` unset. A `config.json` is still read if you mount one, which is useful for seeding a group's `name` and `context`.

The container runs as a non-root user on a read-only root filesystem with all capabilities dropped, and publishes its port on loopback only. Point your existing reverse proxy at `127.0.0.1:8080` if you want the API reachable; nothing outside the server needs to reach it for Telegram or WhatsApp to work, since both are outbound connections.

`.github/workflows/publish.yml` builds and pushes to GHCR on every push to `main` and on `v*` tags, for `linux/amd64` and `linux/arm64`. It runs `npm run check` first, so a red suite never ships. **GHCR packages start private** — make it public once in the repo's package settings if you want the image pullable without a login.

An upgrade is the same command without `FRESH=1`, which only allows starting with no database, and going back is the same command with an older ref. `data/` carries the WhatsApp session, so nothing needs re-linking. Database migrations run on start, so a version from before a migration also needs the copy taken before it: stop the service, delete `data/family.sqlite-wal` and `-shm`, and put the copy from `backups/` in place of `data/family.sqlite`.

Moving to another server means moving that one folder; from an installation that kept its data in a Docker volume, copy the contents of the volume into `data/`. Stop the old copy first and keep it stopped: two copies with one WhatsApp session push each other out, and Telegram gives updates to only one of them.

## Setup

You need Docker Compose, a WhatsApp account that belongs to the relevant groups, a dedicated Telegram bot, and a model with Hebrew/Russian support through an OpenAI-compatible Chat Completions endpoint. A local model endpoint also works if it supports the same contract. The configured model identifier is deliberately left blank.

### 1. Create private configuration

With Node.js 22.16 or newer:

```sh
npm ci
npm run cli -- init
```

This generates `.env` with a random API token and copies `config.example.json` to `config.json`. Existing files are preserved. Both personal files are ignored by Git.

Without Node installed on the VPS, build the image and initialize a host directory using Docker:

```sh
docker build -t family-brief:local .
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/setup" -w /setup family-brief:local \
  node /app/dist/cli.js init
```

The repository's example files must be present in the current directory for this command.

Edit `.env`:

```dotenv
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=your-provider-key
LLM_MODEL=your-exact-model-id
WHATSAPP_ENABLED=true
```

`LLM_BASE_URL` should end at the API version prefix, such as `/v1`; the application adds `/chat/completions`. `LLM_JSON_MODE=false` omits `response_format` for providers that don't implement it, but the returned JSON still must pass validation. The model is called once for every new message, and for requested/scheduled digests and questions. Broad historical summaries make one request per text chunk, so start with a short period and check quality and usage.

`LLM_REASONING_EFFORT` says how long the model thinks before it answers, such as `none` or `high`; left empty, it is not sent and the provider's default holds.

Digests and answers to questions may use another model of the same provider: set `DIGEST_MODEL`, and `DIGEST_REASONING_EFFORT` for how long that one thinks. A digest written with much reasoning takes a few minutes, and new alerts wait until it is ready. The notice about an outage is about `LLM_MODEL` only; a digest its own model could not write is reported as skipped. Without `DIGEST_MODEL`, `DIGEST_REASONING_EFFORT` alone makes `LLM_MODEL` think longer for them.

**Reading pictures, documents and voice messages** is off until you name the models: one for pictures and documents, one for voice. Schools post invitations, timetables and lists as pictures and PDF files, often with no caption, and the answer everyone waits for may come as a voice message. Videos are not read:

```dotenv
VISION_BASE_URL=https://your-own-server:11434/v1
VISION_API_KEY=
VISION_MODEL=gemma4:31b

SPEECH_BASE_URL=https://your-own-server:4200/v1
SPEECH_API_KEY=
SPEECH_MODEL=whisper-large-v3-turbo
SPEECH_LANGUAGE=he
```

There is no default, and the text provider above is never used instead: these are also photos and voices of children, and a model you run yourself is the right place for them. Plain `http` is for the same machine or a network you trust, since the files and the key travel in it as they are. What a picture, a document or a voice message says becomes part of its message, and so goes to the text model like any other message, and to `DIGEST_MODEL` when there is one. The pages of a PDF are sent to the picture model as pictures, and when one is read, the words the file holds for it go along; a Word document needs no model to be opened. The picture model's endpoint has to accept images as data URLs, `response_format` and `reasoning_effort: "none"`; Ollama does. The speech model's is `/audio/transcriptions` and gets a WAV file; the server of whisper.cpp will do when started with `--inference-path /v1/audio/transcriptions`. `SPEECH_LANGUAGE` is sent as it is, and left out when empty. `npm run cli -- status` shows under `attachments` whether each model answers, and `pendingAttachments` how many wait; the notice about an outage is only about the text model.

Before a picture or a page of a PDF is read, the same model is asked one thing about it: whether it is a photograph of real people, children or adults. Only a clear "no" has it read. At "yes" or "unsure" nothing is taken from it, neither words nor a description, and only the fact that it is a photo of people is kept and passed on; a caption is the sender's own message and is read as ever. The words a PDF holds for such a page are left out too. That answer is stored with a hash of the picture and holds from then on, so that no later try judges it otherwise. While the model gives no answer that can be used, the picture waits, and in the end stays unread. Notices, schedules, forms and screenshots are read, also with a drawing or a small photo in them.

This is a model's judgement and not a guarantee: it can miss somebody, and it can hold back a notice with a large photo on it. The check itself shows it every picture, so the model has to be one you trust with them. What it keeps from the text model is whatever would be read off a photo of people; the pictures themselves never go there. Voice messages have no such check: whatever is said in them, by children too, goes to the text model as words.

### 2. Set up Telegram for both parents

1. Create a dedicated bot with [@BotFather](https://t.me/BotFather) and put its token in `TELEGRAM_BOT_TOKEN`.
2. Each parent opens the bot and sends `/start`. For a shared private family group, add the bot to that group and send a command there too.
3. While the service is stopped, run `npm run cli -- telegram-ids`. With Docker, use:

   ```sh
   docker run --rm --env-file .env family-brief:local node dist/cli.js telegram-ids
   ```

4. Set `TELEGRAM_USER_IDS` to both parents' numeric user IDs. Set `TELEGRAM_CHAT_IDS` to both private chat IDs, or the single private family group ID. Comma-separate multiple IDs.

```dotenv
TELEGRAM_USER_IDS=123456789,987654321
TELEGRAM_CHAT_IDS=123456789,987654321
```

These are example IDs. Both a permitted **user** and a permitted **chat** are required for commands. Alerts are delivered to every configured chat. The helper displays IDs and names, not message text or the bot token. Use a dedicated bot because the service uses Telegram long polling; another poller or an existing webhook would conflict with it.

### 3. Pair WhatsApp and choose groups, from Telegram

Start the service, then do the rest in the chat with your bot. Nothing here needs a terminal, a file edit, or a restart.

```sh
docker compose up -d --build
```

Send `/link` with your phone number in international format. The bot replies with an eight-character code:

```
/link +972501234567
→ Код: ABCD-1234
```

On your phone: **WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead**, and type the code. It is valid for about a minute; repeat `/link` for a new one. If you would rather scan, `/link qr` sends the QR as a picture to the same chat.

Everything else happens in a **private chat with your bot**. Open a direct chat with it, send `/start`, and use the buttons — there is no syntax to learn.

The two kinds of chat do different jobs. Your direct chat is where setup and management live: linking WhatsApp, children, groups, notes. The family group is where the bot *delivers* — scheduled digests and urgent alerts — and where either of you can ask it something (`/summary 24h`, `/ask вопрос`, or a plain question). Configuration commands are refused in the group and point you to the direct chat, so a settings menu can never surface in front of everyone.

Your direct chat needs no extra configuration: a private chat's ID is your own user ID, so anyone in `TELEGRAM_USER_IDS` can reach the bot directly. `TELEGRAM_CHAT_IDS` stays the list of places digests and alerts are *sent*.

```
Семейный помощник
Детей: 0 · Групп: 0

[ 🧒 Дети ]          [ 💬 Группы ]
[ 📋 Сводка за сутки ] [ ⚙️ Состояние ]
```

**Link WhatsApp.** *Состояние → Подключить WhatsApp → По номеру телефона*, then send your number. The bot replies with an eight-character code; in WhatsApp go to **Settings → Linked devices → Link a device → Link with phone number instead** and type it. *Показать QR-код* sends a QR picture instead if you prefer to scan.

**Add a child.** *Дети → ➕ Добавить ребёнка*, then send the name. Tap the child to add a description — class, teacher, activities — which makes the digests noticeably better.

**Attach groups.** *Группы* lists what WhatsApp reports, re-read each time you open it. Tap a group and the bot asks whose messages these are; tap the child and it starts analysing. Tapping a group you already follow offers a comment, a different child, or turning it off. Once a group is off, its messages and the alerts they led to are no longer sent to the model, so the same notice from another group alerts once more. Facts you confirmed stay until `/forget`.

**Tell it about a group.** Tap *📝 Комментарий* and reply in plain words — "важное пишет учительница Рина, физкультура по вторникам". The note is yours, so it is trusted and goes to the model with every analysis of that group, and it outranks the general alert rules both ways: what you call irrelevant is not alerted, and in a group you call always important, anything asked of parents or children is. The bot also shows what it understood from the note and offers *✅ Сохранить факты*; those are the *model's* reading of your words, so they stay out of the prompt until you tap. This is the same rule that governs facts picked out of ordinary messages, which you review with `/candidates`.

Typing still works for everything — `/kids`, `/watch 2 Даниэль`, `/note 2 текст` — and any plain sentence is treated as a question. The buttons exist so you never need to know that.

Selected groups live in the database, so `config.json` is only a seed plus optional per-group detail. Adding `context` there for a group ID measurably improves digests, and it survives re-selecting the group from chat. `children` in the file seeds the first run, before anything has been selected from the chat. Once a group is managed from Telegram the stored selection governs it, and the file no longer supplies children — otherwise removing a child would be undone by the file on the next read. No message history is stored for groups you have not selected. This example uses invented names and a placeholder group ID:

```json
{
  "timezone": "Asia/Hebron",
  "language": "Russian",
  "family": [
    { "name": "Даниэль / דניאל", "context": "Класс ב2. Учительница — Рина / רינה." }
  ],
  "groups": [
    {
      "id": "REPLACE_WITH_REAL_GROUP_ID@g.us",
      "name": "Школа — класс Даниэля",
      "context": "Группа родителей класса ב2. Сообщения учителя часто пересылает представитель родителей.",
      "alerts": true
    }
  ],
  "digests": [{ "name": "evening", "cron": "0 20 * * *" }],
  "skipRestDays": true,
  "quietHours": { "start": 22, "end": 7 },
  "retentionDays": 0
}
```

Other settings receive their defaults. Keep the custom Russian `alertRules` from the example file or write your own. Names in both Hebrew and Russian improve the context available to the model. Restart after changing configuration or environment variables:

```sh
docker compose up -d --force-recreate
docker compose exec -T family-brief node dist/cli.js status
```

The session persists through restarts. New selected-group messages will be retained. WhatsApp may supply some earlier history during sync, but full history is **not guaranteed**, and initial history received before a group was selected is discarded. Use exports to fill gaps.

### 4. Try it in Russian

```text
/remember Даниэль.класс = Даниэль учится в ב2, учительница Рина
/summary 24h
/ask Что нужно принести на экскурсию?
/search טיול
/memory
/candidates
/topics
/status
```

The bot also accepts ordinary Russian questions. Commands stay short and Latin; responses are Russian. `/remember key = value` saves a fact or confirms a suggested fact under its exact key. `/forget key` removes it. Children and group assignments are edited from the chat and stored in the database; `config.json` only seeds the first run and supplies optional per-group context.

## Historical imports

Export a WhatsApp chat **without media** as a `.txt` file. The parser accepts common iOS bracketed and Android dashed numeric date formats, multiline text, Hebrew direction marks, and 12/24-hour times. It defaults to day/month/year and the configured timezone. Pass `--month-first` for US dates. Unsupported formats fail explicitly.

With a local running service:

```sh
npm run cli -- import /path/to/chat.txt 'REAL_GROUP_ID@g.us'
```

With Docker, copy the file into the container's temporary directory:

```sh
docker compose cp /path/to/chat.txt family-brief:/tmp/chat.txt
docker compose exec -T family-brief node dist/cli.js import /tmp/chat.txt 'REAL_GROUP_ID@g.us'
```

JSON imports are also supported as an array of `{ "chatId", "externalId", "sender", "timestamp", "text" }`, with timestamps in **Unix milliseconds**. `/import` and the CLI always treat imports as historical: they are searchable and included in digests, but do not trigger a burst of old alerts.

Identical export messages use stable IDs so re-importing the same export is idempotent. Export IDs differ from live WhatsApp IDs; overlapping an export with live capture can leave duplicate text. Two identical exported messages from the same sender at the exact same timestamp are merged.

## Hermes Agent

Family Brief supplies a standard **stdio MCP server**. Hermes launches the adapter; it calls the running application's authenticated API. It exposes eight tools for status, groups, keyword search, questions, summaries, memory, topics, and source lookup. There are no tools for sending messages or editing family data.

When Hermes and Docker run on the same VPS, add this to `~/.hermes/config.yaml`, replacing the project path:

```yaml
mcp_servers:
  family-brief:
    command: docker
    timeout: 600
    args:
      - compose
      - --project-directory
      - /opt/family-brief
      - exec
      - -T
      - family-brief
      - node
      - dist/mcp.js
```

Hermes must be able to run Docker under its OS account. The MCP adapter inherits the container's API token, so you don't need to copy it into Hermes configuration. Reload MCP or restart Hermes, then ask:

> Посмотри в семейных чатах, что нам нужно подготовить детям на завтра.

If Hermes runs elsewhere, use an SSH connection to the VPS to launch that same command, or run the adapter locally against an SSH-tunneled API. The project does not expose a public HTTP MCP endpoint. The Hermes [MCP guide](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp/) explains stdio configuration and tool filtering.

## API and development

The API binds to localhost by default; Compose publishes only `127.0.0.1:8080`. Every route except `/healthz` requires `Authorization: Bearer API_TOKEN`. For remote access, use an SSH tunnel or private network with appropriate transport protection.

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Liveness only; no private data |
| `GET /status` | Connectivity, pending work, failures, schedule state |
| `GET /groups` | Selected and discovered groups |
| `GET /whatsapp/pairing` | Current short-lived pairing QR payload |
| `POST /summary` | `{ "period": "24h", "group": "optional name" }`, or explicit ISO `from`/`to` |
| `POST /ask` | `{ "question": "Когда экскурсия?" }` |
| `GET /search?q=…` | Keyword search, optional `limit` up to 100 |
| `GET /sources/:id` | Original source message |
| `GET /memory` | Confirmed and proposed facts |
| `PUT /memory` | Confirm `{ "key": "…", "value": "…" }` |
| `DELETE /memory/:key` | Remove a fact |
| `GET /topics?q=…` | Saved discussion snapshots |
| `POST /import` | Import up to 1,000 historical messages per request |

```sh
npm ci
npm run check
npm run dev
```

Tests use fake model and Telegram transports, an in-memory or temporary SQLite database, and a real MCP stdio client/server handshake. They make no live model calls and send no Telegram messages. The container can be built with `docker build -t family-brief:local .`.

`scripts/replay.ts` runs stored history through the alert pipeline with your model and prints what the parents would have been told had nothing been told before, or the digest with `--digest`. It opens a copy of the database read-only, writes to a new one and has no WhatsApp or Telegram client; usage is at the top of the file.

After building, `node scripts/smoke-docker.mjs` verifies an isolated container's authenticated API, Hebrew import/search, non-root execution, read-only filesystem, CLI, and persistence through restart. It creates and removes only its own temporary container and volume.

The implementation uses the [Baileys session and socket APIs](https://baileys.wiki/authentication/session-management), [Telegram Bot API](https://core.telegram.org/bots/api), [Chat Completions API contract](https://developers.openai.com/api/reference/typescript/resources/chat/subresources/completions/methods/create), and [official MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk).

## Persistence and operations

- **One running replica per volume.** The scheduler and Telegram poller are designed for one process. SQLite holds history, full-text search, facts, discussion snapshots, auth credentials/keys, scheduling boundaries, update offsets, and a durable delivery queue.
- **Retries.** Model failures leave live messages pending; one the model cannot read is tried ever more rarely, up to once an hour. Failed digests retain their original start boundary and retry in five minutes, and wait as long as it takes when the model is away; a missed schedule produces one catch-up digest on return. Telegram delivery retries independently for each recipient, respects `retry_after`, and preserves failed multipart ordering. An ambiguous network failure after Telegram accepted a message can still produce a duplicate: delivery is at least once, not exactly once.
- **Outages.** What was said while the service was off, WhatsApp was disconnected or the model was away is read afterwards in the order it was said, up to `alertMaxAgeHours` (two weeks, about as long as WhatsApp keeps a silent linked device) back. An alert about an earlier day says when it was written, and what WhatsApp had not delivered by the time of a digest goes into the next one. After three hours without WhatsApp or the model, or as soon as WhatsApp unlinks the device, the parents get one notice, and another when it is over.
- **Deduplication.** Ingestion is idempotent by group/message ID. What the parents have been told is kept as events, with the exact text told for each child, which the model is shown when it reads new messages; it says whether a finding is one of them and what changed. Silence needs a positive match with no change, so anything unclear is sent: a repeat is an annoyance, a lost cancellation is worse. Messages are read one at a time in the order they were said, across all groups, each against what the ones before it have told; only a chat that waits for an attachment is passed over. A change from one child's group leaves what was told for another child as it was; a group with nobody assigned speaks for every child. A change to a known event is sent even when the model is unsure of it or sees nothing to do. If the earlier message is still queued when a change arrives, it is replaced by one that stands on its own. The model can still miss a match or a change; tune your group notes and alert rules against real chats.
- **What a digest may leave out.** Everything the model found that asks something of the family is printed by the code as it was found. The model that finishes the digest says which of these are the same thing told twice, with one text for them all, and which earlier one was changed or called off by which later one. The code checks that text against theirs: one that names a number, a day, a link or a "not" that none of them has is not used, and a sentence of theirs with a word missing from it is told after it. Without such a text the same thing is told in the fullest one there is, with whatever the others add to it; a change is told together with what was said before it, for the form and the money are still to be brought. An earlier one is taken away only when it is certain that the change was said later and for everybody it was for; otherwise both are told, and the earlier one says from then on that newer messages may have changed it. What the model does not mention, or joins across different days or children, is told separately. So a thing can be told twice, or be missed when the messages are first read, but not be dropped while the digest is shortened. When there has been no digest for an hour because the model is away, or one was given up after its attempts, what is due is sent without it, with a note that newer messages are still unread.
- **Storage.** `retentionDays: 0` keeps history indefinitely. A positive value prunes older source messages, snapshots, sent deliveries, old events, and unconfirmed facts. Confirmed facts and unsent deliveries remain. Existing Telegram messages and your backups are not affected. Database pages and backups are not securely erased by retention cleanup.
- **Backup.** One file holds everything, the linked-device session included. Copying it while the service runs would miss what is still in the WAL; this makes a verified copy of a running service:

  ```sh
  docker compose exec family-brief node dist/backup.js /app/data/family.sqlite /app/data/copy.sqlite
  ```

  Keep that copy private and encrypted, and off the server. Restore only into a stopped service, without the old `-wal` and `-shm` files, and preserve ownership for the container's `node` user (UID 1000).
- **Connection problems.** `/status` and the CLI report `scan_qr`, `connected`, `reconnecting`, or `needs_attention:<code>`. Only a logged-out (401) or replaced (440) session needs attention; re-link it from Telegram (Состояние → Подключить заново), which starts from a clean session. Everything else, network drops and server-side errors such as `500 Stream Errored` included, reconnects with backoff and keeps the session, as WhatsApp Web does. Use `/status` to inspect processing/delivery failures as well; container health is only liveness.

## Current boundaries

- **One linked WhatsApp account.** It must belong to the groups you want to follow. Groups available only on the other parent's account need an additional account integration in a future version.
- **Unofficial access.** Baileys is an unofficial WhatsApp client; account restrictions and upstream compatibility changes are possible. The application does not send WhatsApp messages. The pinned Baileys version is a release candidate and still needs a live pairing check with your account.
- **What is read.** Text, captions, document filenames, and poll questions are ingested, and the words in pictures, PDF and Word (`.docx`) documents and voice messages when a model for them is configured, except in what the model takes for photos of people. Other files, video, and poll vote results are not interpreted. Unread media are labelled.
- **How attachments are read.** Only new ones in followed groups, and never those sent to be seen once. The file is held in memory and never written to disk; what is needed to fetch it is deleted once it is read, or once it has waited for `alertMaxAgeHours`, though older backups keep it. Nothing is fetched unless WhatsApp is connected, and turning a group off drops what still waits there. The words from a disappearing message are kept like the text of one. A photo with no words in it is recorded as just that, and one of people as that and no more: see [how pictures are checked](#1-create-private-configuration). A message waits about five minutes for its attachment, and what follows in the same chat waits with it. After that both are handled without it; when its words come, they are handled too, in the light of what has been said since. Small print and dates in Hebrew letters can be misread, and a time misheard: an alert that comes from a voice message says so, and it is worth checking the original before relying on a time or a date. Recordings longer than 15 minutes are not read, nor are files over 20 MB. Of a PDF the first ten pages are read, and of a Word document the first 40,000 characters without its pictures, notes, headers and footers; the text says when anything but a header or a footer is missing. Nothing is marked as read or played in WhatsApp.
- **AI limitations.** Source IDs are checked for existence; that cannot prove a model interpreted the evidence correctly. Confidence is the model's own estimate. A digest can contain mistakes, and an important event can be missed. Review real outputs before relying on alerts. Very long discussions are processed in chronological chunks; a correction outside a chunk's context may not be reconciled with an earlier finding.
- **Search.** SQLite provides keyword retrieval with AI Hebrew/Russian query expansion, not embedding-based semantic search. Answers use a bounded subset of matches and may miss differently worded or later updates. Saved topics are dated snapshots, not guaranteed current facts. A later edit updates the stored source; already-generated summaries and delivered alerts are not retroactively rewritten.
- **Data flow.** Selected messages, the words read from their attachments, and confirmed family context go to your configured model provider. The files themselves go only to the models you configure for them. Digests, alerts, answers, and `/search` results go to the Telegram chats you explicitly configure. Local data are not encrypted by this app; use your server's storage security and protect `.env`, `data/`, backups, and API token.

Useful next additions after validating the first week of real messages: marking an action as done, and a second WhatsApp account.
