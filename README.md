# wa-listener-agents

Listens to Berry's WhatsApp for messages from chosen people. When a message matches that person's filter, Claude Code drafts a reply in Berry's style (and searches the lynk.id repos first when the message is about lynk code). The result goes to **Message yourself**. The listener never replies to anyone by itself; sending to another person only happens through `npm run send` on this Mac (see below).

## How it works

1. Baileys links as a device on Berry's WhatsApp and receives messages live.
2. Only senders listed in `no-wa.json` count, matched by phone number. In groups, only their messages that @mention Berry or reply to him.
3. Bubbles from the same chat are merged after 45 seconds of quiet. If Berry replies to that chat during those 45 seconds, the draft is cancelled. A draft whose agent already started is still delivered.
   Messages that arrived while the Mac was offline are handled too, up to 12 hours old.
4. `filter` check: `"*"` responds to everything; otherwise a small model (Haiku, no tools) decides if the message matches.
5. Claude Code runs in `LYNK_DIR` with **Read, Grep, Glob only** and **no MCP servers**. The result arrives in Message yourself as three bubbles: the incoming message ending in "draft balasan:", the draft alone (ready to copy), and the technical notes (only when there are any).

## Add a person

Edit `no-wa.json` (no restart needed):

```json
{ "name": "Alex", "phone": "6281234567890", "filter": "questions about our code or deploys", "reply": "self" }
```

`name` should match a row in the `chat-with-berry` skill so the right register is used.

`profile` (optional) says who the person is to Berry and how to answer them (role, what they own, what they expect). It goes into the drafting prompt, so the agent does not have to guess, e.g. that a QA writes the test cases himself.

`reply` decides where the draft goes:

| `reply` | Where the draft goes |
|---|---|
| `"self"` (default, also when missing) | Message yourself only; Berry copies and sends it |
| `"sender"` | Sent straight back to that person (direct chat, or the group with the question quoted), up to 3 bubbles. A copy with the notes still goes to Message yourself, marked "sudah dibalas otomatis" |

A `"sender"` draft falls back to Message yourself when the notes say "perlu keputusan", when the draft has a placeholder like `[jam]`, or when it contains anything shaped like a credential. The agent also cannot read `config.py*`, `.env*`, `login-*.md`, keys or credential files in the searched folders.

## Ask from Message yourself

Send yourself a message that starts with `cc`:

```
cc shapa: di file mana OTP dikirim lewat pool number?
```

The command gets a ⏳ reaction, then ✅ (or ❌), and the answer arrives in the same chat. The word before the colon must be a name in `folders.json`; anything else is refused without running the agent:

```json
{ "lynk": "~/Sites/lynk", "shapa": "/path/to/shapa" }
```

Same rules as drafts: **Read, Grep, Glob only**, no MCP servers. Commands older than 30 minutes are ignored. Notes and links in Message yourself are not touched; only `cc ...` is a command.

## Send to a saved contact

The listener keeps the names saved in Berry's phone (`data/contacts.json`, synced from WhatsApp, refreshed on every contact change). `npm run send` hands a text to the running listener through `data/control.sock`, which only this Mac user can open:

```sh
npm run send -- --find fajar                       # list saved contacts that match
npm run send -- --dry-run "Fajar OO" "isi pesan"   # resolve only, nothing sent
npm run send -- "Fajar OO" "isi pesan"             # send one bubble
echo "isi pesan" | npm run send -- "Fajar OO"      # text from stdin
npm run send -- --resync                           # fetch the contact list again
```

- The target must be **exactly one** saved contact name (case-insensitive). `fajar` with seven Fajars is refused and the candidates are listed; a phone number of a saved contact also works.
- Push names (what people call themselves) are never a target, only names Berry saved.
- One bubble per call, up to 4000 characters. Sent to the phone-number address.
- Every bubble to another person (here and in `"reply": "sender"`) shows "typing..." first: 0.7 s plus 40 ms per character, capped at 8 s, ±20% jitter, and a short gap between bubbles. Presence goes back to unavailable afterwards so the phone keeps its notifications.

## Run

```sh
npm install
cp .env.example .env            # adjust paths if needed
cp no-wa.example.json no-wa.json
cp folders.example.json folders.json
scripts/launchd.sh install      # starts now and at every login
```

First start opens a QR (`data/qr.png`). Scan it from the phone: WhatsApp > Linked devices > Link a device.

`scripts/launchd.sh status | restart | uninstall`. Log: `~/Library/Logs/wa-listener-agents.log` (ids and sizes only, never message text).

## Safety notes

- `data/auth` is a full login to the WhatsApp account. It stays out of git and is mode 700.
- Message text is treated as untrusted. The agent cannot write files, run commands, browse, or send messages. Nothing that arrives over WhatsApp can trigger a send: only `npm run send` through the control socket can. A `cc` command can only search the folders listed in `folders.json`.
- Anyone who can send from this WhatsApp account can run `cc` commands. That is why they stay read-only.
- Message content is sent to Claude (Anthropic) for drafting. Only list people whose messages may be processed that way.
- Baileys is an unofficial client. Drafts and `cc` answers go to Berry's own chat, except for contacts set to `"reply": "sender"`, which get the reply directly. Keep that list short (people who expect it) and never add bulk sends: an unofficial client that auto-replies a lot raises ban risk.
