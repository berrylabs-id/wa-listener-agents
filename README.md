# wa-listener-agents

Listens to Berry's WhatsApp for messages from chosen people. When a message matches that person's filter, Claude Code drafts a reply in Berry's style (and searches the lynk.id repos first when the message is about lynk code). The result goes to **Message yourself**. Nothing is ever sent to the other person.

## How it works

1. Baileys links as a device on Berry's WhatsApp and receives messages live.
2. Only senders listed in `no-wa.json` count, matched by phone number. In groups, only their messages that @mention Berry or reply to him.
3. Bubbles from the same chat are merged after 45 seconds of quiet.
4. `filter` check: `"*"` responds to everything; otherwise a small model (Haiku, no tools) decides if the message matches.
5. Claude Code runs in `LYNK_DIR` with **Read, Grep, Glob only** and **no MCP servers**, then the draft is sent to Message yourself.

## Add a person

Edit `no-wa.json` (no restart needed):

```json
{ "name": "Alex", "phone": "6281234567890", "filter": "questions about our code or deploys" }
```

`name` should match a row in the `chat-with-berry` skill so the right register is used.

## Run

```sh
npm install
cp .env.example .env            # adjust paths if needed
cp no-wa.example.json no-wa.json
scripts/launchd.sh install      # starts now and at every login
```

First start opens a QR (`data/qr.png`). Scan it from the phone: WhatsApp > Linked devices > Link a device.

`scripts/launchd.sh status | restart | uninstall`. Log: `~/Library/Logs/wa-listener-agents.log` (ids and sizes only, never message text).

## Safety notes

- `data/auth` is a full login to the WhatsApp account. It stays out of git and is mode 700.
- Message text is treated as untrusted. The agent cannot write files, run commands, browse, or send messages.
- Message content is sent to Claude (Anthropic) for drafting. Only list people whose messages may be processed that way.
- Baileys is an unofficial client. This listener only reads and writes to Berry's own chat, which keeps ban risk low; do not add auto-replies to other people.
