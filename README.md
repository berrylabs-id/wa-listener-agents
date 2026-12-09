# wa-listener-agents

Listens to Berry's WhatsApp for messages from chosen people and groups, all listed in `no-wa.json`. Per person, ordered rules decide what happens to a message: a reply drafted in Berry's style goes to **Message yourself** or straight back to the sender, Berry is only notified, or nothing. A fixed reply can skip the model ("done ber" -> "makasih mas"), and PR links from chosen developers start a code review plus security audit posted to GitHub.

## How it works

1. Baileys links as a device on Berry's WhatsApp and receives messages live.
2. Only senders listed in `no-wa.json` count, matched by phone number. In groups, only their messages that @mention Berry or reply to him, plus PR links in a group with `prReview`.
3. Bubbles from the same person in the same chat are merged after 10 seconds of quiet. If Berry replies to that chat during those 10 seconds, the draft is cancelled. A draft whose agent already started is still delivered.
   Messages that arrived while the Mac was offline are handled too, up to 12 hours old.
4. A matching `quick` entry answers at once without a model. Otherwise a small model with no tools picks the first `rules` entry that fits (a single `"*"` rule skips it); no fit means skip.
5. For `self` and `sender`, Claude Code runs in `LYNK_DIR` with **Read, Grep, Glob only** and **no MCP servers**. Message yourself gets three bubbles: the incoming message ending in "draft balasan:", the draft alone (ready to copy), and the technical notes (only when there are any).

## Add a person or group

Edit `no-wa.json` (no restart needed). Shape in `no-wa.example.json`:

- `groups[]`: `name` is the exact group subject. `send: true` lets replies, reviews and `npm run send --group` post there; groups not listed still bring mentions to Berry as drafts, but nothing is ever sent into them. `prReview`: `"block-first"` or `"reply"` (see PR reviews). `reactOnly: true`: model answers there are a 👍 react only (`sender` drafts go to Message yourself); a contact's `quick` reply is still sent as text; `npm run send --group` still posts text.
- `contacts[].phones`: the identity (a display name is never trusted). `name` should match a row in the `chat-with-berry` skill so the right register is used.
- `profile`: who the person is to Berry and how to answer them. It goes into every prompt, so the agent does not have to guess (e.g. that the QA writes the test cases himself).
- `rules[]`: ordered `{ "when": "<kind of message>", "action": ... }`, first fit wins:

| `action` | What happens |
|---|---|
| `"self"` | Draft to Message yourself only; Berry copies and sends it |
| `"sender"` | Sent straight back (direct chat, or the group with the question quoted), up to 3 bubbles, plus a copy with notes to Message yourself marked "sudah dibalas otomatis". Falls back to `self` when the notes say "perlu keputusan", the draft has a `[placeholder]`, the text looks like a secret, or the group has no `send: true` |
| `"notify"` | No draft: Message yourself gets the message with "perlu kamu lihat sendiri" (e.g. a meeting Berry must join) |
| `"skip"` | Nothing |

- `quick[]`: `{ "match", "quoted"?, "groups"?, "send" }`; regexes, case-insensitive. Answers in the chat, quoting the message, with no model.
- The old one-object format (`phone`, `filter`, `reply`) still loads as a single rule.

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

## Send to a person or group

The listener keeps the names saved in Berry's phone (`data/contacts.json`, synced from WhatsApp, refreshed on every contact change). `npm run send` hands a text to the running listener through `data/control.sock`, which only this Mac user can open:

```sh
npm run send -- --find fajar                       # list saved contacts that match
npm run send -- --dry-run "Fajar OO" "isi pesan"   # resolve only, nothing sent
npm run send -- "Fajar OO" "isi pesan"             # send one bubble
echo "isi pesan" | npm run send -- "Fajar OO"      # text from stdin
npm run send -- --resync                           # fetch the contact list again
npm run send -- --groups                           # groups, listed ones first
npm run send -- --group "PR Review" --mention "Ali Lynkid" "pagi mas @Ali Lynkid request PR ke dev https://github.com/..."
npm run send -- --pr-request <pr url> [<pr url> ...] [--dry-run]   # merge request to Ali, see below
```

- The target must be **exactly one** saved contact name (case-insensitive). `fajar` with seven Fajars is refused and the candidates are listed; a phone number of a saved contact also works.
- Only people and groups in `no-wa.json` can be sent to (groups need `"send": true`). Anyone else is refused, even when saved in the phone.
- `--mention "<saved name>"`: the text must contain `@<saved name>`; it is turned into a real mention of that group member.
- Push names (what people call themselves) are never a target, only names Berry saved.
- One bubble per call, up to 4000 characters. Sent to the phone-number address.
- Every bubble to another person (here and in `"reply": "sender"`) shows "typing..." first: 0.7 s plus 40 ms per character, capped at 8 s, ±20% jitter, and a short gap between bubbles. Presence goes back to unavailable afterwards so the phone keeps its notifications.

## PR reviews

A PR link (`github.com/<REVIEW_ORG>/...`) from a contact with `"prReview": true`, in a direct chat or a group with `prReview`, starts a review. Reviews run apart from ordinary replies, up to 3 at once (`REVIEW_PARALLEL`); more wait for a free slot. Own PRs (`GH_USER`) and closed PRs are skipped.

1. `block-first` groups (PR Review): request changes at once with `reviewDone.hold`, so the PR is not merged mid-review.
2. `claude -p` runs `/code-review xhigh --comment` and then `agent-security`, both posting inline comments. It ends with `@@RESULT comments=<n>`.
3. The listener decides: 0 comments -> approve (`reviewDone.clean`); otherwise request changes (`reviewDone.comments`). No `@@RESULT` (timeout, crash, ignored format) -> nothing is approved, Berry is told.
4. Chat: `block-first` -> a 👍 on the request, and with findings the group's `notifyGroup` gets `reviewDone.notify` + the PR link, mentioning the author (`@{mention}`); `reply` groups and direct chats -> the `reviewDone` text, quoting the request. Message yourself always gets the result and a one-line summary.

### Re-review (Berry, 2026-12-08)

Berry's account posted the threads, so the agent also closes them and approves.

- Trigger: the PR link again, or a message from a `prReview` contact like "sudah di fix", "udah dicommit", "dah push", "cek lagi" (no link needed: the PRs that person sent in the last 3 days are used).
- It runs only when Berry's account reviewed the PR before (hold reviews do not count) and the PR has commits after that review. Otherwise: no new commits -> Berry is told; never reviewed -> a "sudah di fix" is ignored.
- The agent (`rereview`) gets the open threads Berry's account started, with the author's replies. Fixed in the new commits, low, or intentional with a fitting reason -> reply and resolve. A `[security]` finding or a bug the PR introduced stays open unless the code fixes it. Then `/code-review xhigh` and `agent-security` comment only on lines the new commits changed.
- The listener counts the threads still open itself. Approve only with 0 new comments, 0 open threads, and no push during the run; otherwise request changes.

The review agent reads untrusted PR code, so it runs in `dontAsk` mode with Skill, Agent, Read, Grep, Glob and `Bash(gh *)` only, without hooks, with no GitHub token in its environment. `gh` resolves to `bin/gh` -> `scripts/gh-guard.js`, which allows `pr view|diff|checks`, comment-only reviews, PR/issue comments, GET calls inside `REVIEW_ORG`, and one graphql call (`resolveReviewThread`, only on a thread in `REVIEW_ORG` that `GH_USER` started), and refuses merge, approve, request changes, other orgs, file uploads and `auth`. The token is fetched inside the guard per call. `WA_REVIEW_DRY=1` prints guarded writes instead of running them.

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
- Message text is treated as untrusted. The drafting agent cannot write files, run commands, browse, or send messages. Sends happen only from the listener's own logic (`sender` rules, `quick`, review results, all limited to `no-wa.json`) or `npm run send` through the control socket. The review agent's only side effect is PR comments, through the guard. A `cc` command can only search the folders listed in `folders.json`.
- Anyone who can send from this WhatsApp account can run `cc` commands. That is why they stay read-only.
- Message content is sent to Claude (Anthropic) for drafting. Only list people whose messages may be processed that way.
- Baileys is an unofficial client. Drafts and `cc` answers go to Berry's own chat, except for `sender` rules, `quick` replies and review results. Keep that list short (people who expect it) and never add bulk sends: an unofficial client that auto-replies a lot raises ban risk.

## Merge requests to Ali

`npm run send -- --pr-request <url> ...` posts one bubble in PR Review: `<pagi|siang|sore|malam> mas @Ali Lynkid minta tolong review PR ke dev`, one URL per line, then `makasih mas`. PR URLs Berry already sent in a "request PR" or "review PR" message (from `data/chat-log.json`) are dropped first, so the same PR is never requested twice; when none are left nothing is sent.

When Ali answers "done" (his quick reply), the listener checks every PR Berry requested in that chat on GitHub and appends the merged or closed ones to `data/pr-merge-events.jsonl`. An agent waits for its PRs with `npm run wait-merge -- <url> ... [--any] [--timeout <minutes>]`, run in the background: it exits as soon as they are merged (exit 0, one JSON line per PR) or at the timeout (exit 1, default 240 min). It also asks GitHub every 10 minutes, so a merge without a "done" is still noticed. The chat log keeps big groups for one day, so the check covers the last day of PR Review.
