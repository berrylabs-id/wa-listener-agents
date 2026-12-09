import makeWASocket, {
  Browsers,
  DisconnectReason,
  extractMessageContent,
  isJidGroup,
  isLidUser,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import qrTerminal from 'qrcode-terminal';
import { ask, classify, parseReview, rereview, respond, review, splitReply } from './agent.js';
import { config, loadConfig, loadContacts, loadFolders } from './config.js';
import { contactCount, findContact, mergeContacts } from './contacts.js';
import { startControl } from './control.js';

const AUTH_DIR = join(config.dataDir, 'auth');
const SEEN_FILE = join(config.dataDir, 'seen.json');
const QR_FILE = join(config.dataDir, 'qr.png');

mkdirSync(AUTH_DIR, { recursive: true });
// The auth folder is a full login to Berry's WhatsApp.
chmodSync(config.dataDir, 0o700);
chmodSync(AUTH_DIR, 0o700);

// Message text is never logged, only ids and sizes: the log file outlives the chat.
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

const notify = (title, body) =>
  execFile('osascript', ['-e', `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`], () => {});

// Remembered across restarts so a reconnect that redelivers a message does not
// run the agent twice on it.
const seen = new Set(existsSync(SEEN_FILE) ? JSON.parse(readFileSync(SEEN_FILE, 'utf8')) : []);
const remember = (id) => {
  seen.add(id);
  writeFileSync(SEEN_FILE, JSON.stringify([...seen].slice(-1000)));
};

/** Phone number (digits) or LID user part, without device or server. */
const userOf = (jid) => (jid ? jidNormalizedUser(jid).split('@')[0].split(':')[0] : '');

let sock;
let me = { phone: '', lid: '', jid: '' };
const groupNames = new Map();

/** The sender's phone number, resolving a LID address when WhatsApp used one. */
async function senderPhone(jid, alt) {
  if (alt?.endsWith('@s.whatsapp.net')) return userOf(alt);
  if (jid?.endsWith('@s.whatsapp.net')) return userOf(jid);
  if (jid && isLidUser(jid)) {
    const pn = await sock.signalRepository.lidMapping.getPNForLID(jid).catch(() => null);
    return pn ? userOf(pn) : '';
  }
  return '';
}

const isMe = (jid) => !!jid && [me.phone, me.lid].includes(userOf(jid));

function textOf(content) {
  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    ''
  );
}

function contextOf(content) {
  if (!content) return undefined;
  const key = Object.keys(content).find((k) => content[k]?.contextInfo);
  return key ? content[key].contextInfo : undefined;
}

// ---- recent chat lines -----------------------------------------------------------

// Every chat's conversation (all senders, not only listed contacts), so a
// follow-up like "role ini ..." is read in the conversation it belongs to.
// Kept on disk so a restart does not cut it: 3 days, 1 day for big groups.
// Credential-shaped messages are censored before they are stored (a private
// chat can hold credentials) and the file is readable by Berry only.
// Direct chats are keyed by phone (LID and phone jids differ).
const CHAT_FILE = join(config.dataDir, 'chat-log.json');
const CHAT_TTL_MS = 3 * 24 * 3600_000;
const BIG_GROUP_TTL_MS = 24 * 3600_000;
const BIG_GROUP_SIZE = 25; // participants
const CHAT_MAX_LINES = 1000; // per chat, a ceiling against a runaway group
const CONTEXT_MAX_CHARS = 20_000; // newest lines win when a chat is longer
const chatLog = new Map(existsSync(CHAT_FILE) ? Object.entries(JSON.parse(readFileSync(CHAT_FILE, 'utf8'))) : []); // chat -> [{ id, who, text, at }]
const groupSizes = new Map(); // group jid -> participant count

async function chatTtl(chat) {
  if (!isJidGroup(chat)) return CHAT_TTL_MS;
  if (!groupSizes.has(chat)) {
    const meta = await sock.groupMetadata(chat).catch(() => null);
    groupSizes.set(chat, meta?.participants?.length ?? 0);
    if (meta?.subject) groupNames.set(chat, meta.subject);
  }
  return groupSizes.get(chat) >= BIG_GROUP_SIZE ? BIG_GROUP_TTL_MS : CHAT_TTL_MS;
}

const fresh = (l) => Date.now() - l.at < (l.ttl ?? CHAT_TTL_MS);

// A message that looks like it carries a credential is not stored at all, not
// even partly: informal forms ("pass Rahasia123", "pw: ...", "kata sandi ...")
// slip past pattern-by-pattern masking. Losing some context is the cheaper miss.
const CREDENTIAL_HINT = [
  /\b(pass(word)?|pwd?|sandi|pin|otp|token|secret|api ?key|key|kredensial)(nya)?(\s*[:=]\s*\S{4,}|\s+\S*\d\S*)/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
];
function redact(text) {
  return [...SECRET_LIKE, ...CREDENTIAL_HINT].some((re) => re.test(text)) ? '[pesan disensor: mirip kredensial]' : text;
}

async function note(chat, id, who, text) {
  if (!chat || !text) return;
  const ttl = await chatTtl(chat);
  const lines = (chatLog.get(chat) ?? []).filter((l) => l.id !== id && fresh(l));
  lines.push({ id, who, text: redact(text.slice(0, 1000)), at: Date.now(), ttl });
  chatLog.set(chat, lines.slice(-CHAT_MAX_LINES));
  for (const [k, v] of chatLog) {
    const kept = v.filter(fresh);
    if (kept.length) chatLog.set(k, kept);
    else chatLog.delete(k);
  }
  writeFileSync(CHAT_FILE, JSON.stringify(Object.fromEntries(chatLog)), { mode: 0o600 });
}

// PR links each person sent, on disk so a restart does not lose which PR a
// follow-up is about. Links only, never chat text.
const PRS_FILE = join(config.dataDir, 'recent-prs.json');
const PR_TTL_MS = CHAT_TTL_MS;
const recentPrs = existsSync(PRS_FILE) ? JSON.parse(readFileSync(PRS_FILE, 'utf8')) : {}; // phone -> [{ url, at }]

function rememberPrs(phone, urls) {
  if (!urls.length) return;
  const keep = (recentPrs[phone] ?? []).filter((p) => !urls.includes(p.url) && Date.now() - p.at < PR_TTL_MS);
  recentPrs[phone] = [...keep, ...urls.map((url) => ({ url, at: Date.now() }))].slice(-10);
  writeFileSync(PRS_FILE, JSON.stringify(recentPrs));
}

/**
 * Earlier lines of a chat (the batch being answered left out), plus Berry's
 * review comments on the PRs this person sent lately, with the code they sit on.
 */
/** A chat's fresh lines, newest CONTEXT_MAX_CHARS kept. */
function chatLines(chat, skipIds = new Set()) {
  let lines = (chatLog.get(chat) ?? []).filter((l) => !skipIds.has(l.id) && fresh(l));
  for (let chars = 0, i = lines.length - 1; i >= 0; i--) {
    chars += lines[i].text.length + 20;
    if (chars > CONTEXT_MAX_CHARS) {
      lines = lines.slice(i + 1);
      break;
    }
  }
  return lines;
}

async function chatContext(chat, skipIds, phone) {
  const lines = chatLines(chat, skipIds);
  const urls = [
    ...new Set([...(recentPrs[phone] ?? []).filter((p) => Date.now() - p.at < PR_TTL_MS).map((p) => p.url), ...lines.flatMap((l) => prLinks(l.text))]),
  ].slice(-10);
  const reviews = [];
  for (const url of urls) {
    const [, owner, repo, n] = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
    // Whole threads: Berry's comment with the diff lines it sits on, then the replies.
    const jq = `.[] | if .in_reply_to_id then "  ↳ \\(.user.login): \\(.body)" else "--- \\(.path):\\(.line // .original_line // "")\n\\(.diff_hunk | split("\n") | .[-6:] | join("\n"))\n\\(.user.login): \\(.body)" end`;
    const out = await gh(['api', `repos/${owner}/${repo}/pulls/${n}/comments`, '--paginate', '--jq', jq]).catch(() => '');
    const title = await gh(['pr', 'view', url, '--json', 'title', '--jq', '.title']).catch(() => '');
    reviews.push(`PR ${url} — repo folder ${repo}/ — "${title.trim()}"\n${out.trim().slice(0, 3000) || '(no inline review comments)'}`);
  }
  const parts = [];
  if (lines.length) parts.push(`=== Earlier chat ===\n${lines.map((l) => `${l.who}: ${l.text}`).join('\n')}`);
  if (reviews.length)
    parts.push(`=== PRs this person sent lately, with their review threads (code snippet from the PR diff, the comment, then replies; berryfrmnn is Berry). Questions about "this", a field, a role or a fix are most likely about these; search that repo folder first ===\n${reviews.join('\n\n')}`);
  return parts.join('\n\n');
}

// ---- batching: one job per chat after a quiet gap -----------------------------

const pending = new Map(); // chatJid -> { contact, where, parts: [], timer }
let queue = Promise.resolve();

// Keyed per chat AND sender: two people in one group are two jobs.
function collect(chatJid, contact, where, part) {
  const id = `${chatJid}|${contact.phone}`;
  const entry = pending.get(id) ?? { contact, where, parts: [] };
  entry.parts.push(part);
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    pending.delete(id);
    // One agent at a time: two parallel runs would fight over the Mac and the quota.
    queue = queue.then(() => handle(entry)).catch((e) => log('job failed', e.message));
  }, config.batchQuietMs);
  pending.set(id, entry);
}

async function handle({ contact, where, parts }) {
  if (parts.some((p) => p.prUrls?.length)) return scheduleReviews(contact, where, parts);

  const text = parts.map((p) => p.text).join('\n');
  const quoted = parts.find((p) => p.quoted)?.quoted ?? '';
  const origin = where.kind === 'group' ? `grup ${where.name}` : 'chat pribadi';
  const last = parts.at(-1).msg;
  const quotedLines = text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  log('job', { name: contact.name, where: where.kind, bubbles: parts.length, chars: text.length });
  const chatKey = where.kind === 'group' ? last.key.remoteJid : contact.phone;
  const context = await chatContext(chatKey, new Set(parts.map((p) => p.msg?.key?.id)), contact.phone);

  // A fixed answer (e.g. "done ber" -> "makasih mas") needs no model. It is configured per
  // contact and per group on purpose, so it is sent as text even in a reactOnly group.
  const quick = where.send ? quickReply(contact, where, text, quoted) : '';
  if (quick) {
    await typeAndSend(last.key.remoteJid, [quick], { quoted: last });
    log('quick reply', { name: contact.name, where: where.kind });
    await recordMerges(last.key.remoteJid).catch((e) => log('merge check failed', e.message));
    return;
  }

  let rule;
  try {
    rule = await classify({ contact, text, quoted, context });
  } catch (e) {
    log('classify error', e.message);
    rule = { action: 'self' };
  }
  if (!rule || rule.action === 'skip') {
    log('skip: no rule', { name: contact.name });
    return;
  }
  if (rule.action === 'notify') {
    // Berry has to see this himself (e.g. a meeting), so nothing is drafted.
    await sock.sendMessage(me.jid, { text: `🔔 *${contact.name}* (${origin})\n${quotedLines}\n\nperlu kamu lihat sendiri, tidak dibalas` });
    log('notified', { name: contact.name });
    return;
  }

  let reply;
  try {
    log('respond', { action: rule.action });
    reply = splitReply(await respond({ contact, text, quoted, where: origin, context }));
  } catch (e) {
    log('agent error', e.message);
    reply = { draft: '', notes: `agent gagal: ${e.message.slice(0, 200)}` };
  }

  let header = reply.draft ? 'draft balasan:' : 'tidak ada draft';
  if (rule.action === 'sender' && reply.draft) {
    const blocked = !where.send ? 'grup ini tidak boleh dikirimi' : where.reactOnly ? 'grup ini cukup react' : autoSendBlocker(reply);
    if (blocked) {
      header = `draft balasan (tidak dikirim otomatis: ${blocked}):`;
    } else {
      await replyToSender(contact, where, parts, reply.draft);
      header = '✅ sudah dibalas otomatis:';
    }
  }
  // Three bubbles so the middle one can be copied as is: what came in, the reply
  // to send, and the notes behind it.
  const bubbles = [`🔎 *${contact.name}* (${origin})\n${quotedLines}\n\n${header}`, reply.draft, reply.notes].filter(Boolean);
  // Sent to the phone-number address, not the LID: shapa-wa measured LID sends
  // staying at "sent" forever while phone-number sends were delivered.
  for (const t of bubbles) await sock.sendMessage(me.jid, { text: t });
  log('sent to self', { bubbles: bubbles.length, chars: bubbles.join('').length });
}

function quickReply(contact, where, text, quoted) {
  for (const q of contact.quick) {
    if (q.groups.length && !(where.kind === 'group' && q.groups.includes(where.name.toLowerCase()))) continue;
    if (!q.match.test(text.trim())) continue;
    if (q.quoted && !q.quoted.test(quoted)) continue;
    return q.send;
  }
  return '';
}

// ---- PR reviews -------------------------------------------------------------------

const PR_LINK = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi;

/** PR links in the text that belong to the review org; other orgs are ignored. */
const prLinks = (text) =>
  [...text.matchAll(PR_LINK)].filter((m) => m[1].toLowerCase() === config.reviewOrg.toLowerCase()).map((m) => m[0]);

// ---- merge events -----------------------------------------------------------------
// When the merger answers "done" (a quick reply), the PRs Berry asked for in that chat are
// checked on GitHub and every merged or closed one is appended here once. scripts/wait-merge.js
// waits on this file, so the agent that sent the request hears about the merge right away.
// "done" alone proves nothing: only GitHub's state is written.
const MERGE_EVENTS_FILE = join(config.dataDir, 'pr-merge-events.jsonl');
const REQUEST_PR = /request PR|review PR/i;

async function recordMerges(chat) {
  const urls = new Set();
  for (const l of chatLog.get(chat) ?? []) {
    if (l.who === 'BERRY' && REQUEST_PR.test(l.text)) for (const u of prLinks(l.text)) urls.add(u);
  }
  const known = new Set(
    existsSync(MERGE_EVENTS_FILE)
      ? readFileSync(MERGE_EVENTS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).url)
      : [],
  );
  for (const url of urls) {
    if (known.has(url)) continue;
    const pr = await gh(['pr', 'view', url, '--json', 'state,mergedAt'])
      .then((o) => JSON.parse(o))
      .catch((e) => (log('merge check failed', { url, error: e.message }), null));
    if (!pr || pr.state === 'OPEN') continue;
    appendFileSync(MERGE_EVENTS_FILE, JSON.stringify({ url, state: pr.state, mergedAt: pr.mergedAt, at: Date.now() }) + '\n');
    log('merge recorded', { url, state: pr.state });
  }
}

/** gh as Berry's account; the token is fetched per call and never logged. */
function gh(args) {
  const token = execFileSync(config.ghBin, ['auth', 'token', '--user', config.ghUser], { encoding: 'utf8' }).trim();
  return new Promise((res, rej) =>
    execFile(config.ghBin, args, { env: { ...process.env, GH_TOKEN: token }, maxBuffer: 10_000_000 }, (e, out, err) =>
      e ? rej(new Error((err || e.message).slice(0, 300))) : res(out),
    ),
  );
}

// "sudah di fix", "udah dipush", "done revisi", "cek lagi": an author saying the
// review was addressed, usually without the link. Both halves must appear.
const FIX_STATUS = /\b(udah|uda|sudah|dah|done|beres|selesai|kelar)\b/i;
const FIX_ACTION = /\b(di ?fix|fix(ed)?|di ?commit|commit|di ?push|push(ed)?|update|revisi|di ?revisi|benerin|dibenerin|perbaiki|diperbaiki)\b/i;
const RECHECK = /\b(cek|review|check) ?(lagi|ulang)\b|\bre-?review\b/i;
const saysFixed = (text) => (FIX_STATUS.test(text) && FIX_ACTION.test(text)) || RECHECK.test(text);

const prRef = (url) => url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/).slice(1);

/**
 * The commit Berry's account last finished a review on, or '' if it never
 * reviewed this PR. Hold reviews ("direview code dulu") are skipped: they are
 * posted on the new head when a link arrives and say nothing about the code.
 */
async function lastReviewedSha(url) {
  const [o, r, n] = prRef(url);
  const holds = new Set(['direview code dulu yaa', ...[...loadContacts().values()].map((c) => c.reviewDone.hold)]);
  // One JSON object per line (@json), so --paginate pages simply concatenate.
  const out = await gh(['api', `repos/${o}/${r}/pulls/${n}/reviews`, '--paginate', '--jq', `.[] | select(.user.login == "${config.ghUser}") | {body, commit_id} | @json`]);
  const reviews = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return reviews.filter((x) => !holds.has(x.body)).at(-1)?.commit_id ?? '';
}

/** Unresolved review threads that Berry's account started, with the replies. */
async function openThreads(url) {
  const [o, r, n] = prRef(url);
  const q = `query{repository(owner:"${o}",name:"${r}"){pullRequest(number:${n}){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:20){nodes{databaseId author{login} body}}}}}}}`;
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${q}`]));
  return out.data.repository.pullRequest.reviewThreads.nodes
    // A (non-blocking) thread never holds the approve back.
    .filter((t) => !t.isResolved && t.comments.nodes[0]?.author?.login === config.ghUser && !/^\s*\(non-blocking\)/i.test(t.comments.nodes[0]?.body ?? ''))
    .map((t) => ({
      id: t.id,
      path: t.path,
      line: t.line,
      outdated: t.isOutdated,
      comments: t.comments.nodes.map((c) => ({ id: c.databaseId, by: c.author?.login, body: c.body.slice(0, 2000) })),
    }));
}

const inReview = new Set();
const held = new Map(); // url -> promise of the hold, so runReview waits for it

function holdPr(contact, url) {
  if (held.has(url)) return;
  const p = gh(['pr', 'view', url, '--json', 'author,state'])
    .then(async (out) => {
      const pr = JSON.parse(out);
      if (pr.state !== 'OPEN' || pr.author?.login === config.ghUser) return false;
      await gh(['pr', 'review', url, '--request-changes', '-b', contact.reviewDone.hold]);
      log('pr held', { url });
      return true;
    })
    .catch((e) => {
      log('hold failed', e.message);
      return false;
    });
  held.set(url, p);
}
// Reviews run apart from ordinary replies (one can take half an hour), up to
// REVIEW_PARALLEL at once; the rest wait for a free slot.
let reviewsRunning = 0;
const reviewWaiting = [];
function reviewSlot(job) {
  return new Promise((resolve, reject) => {
    const start = () => {
      reviewsRunning++;
      job()
        .then(resolve, reject)
        .finally(() => {
          reviewsRunning--;
          reviewWaiting.shift()?.();
        });
    };
    if (reviewsRunning < config.reviewParallel) start();
    else reviewWaiting.push(start);
  });
}

// One chat answer and one team-chat notify per batch: every PR a person sends
// while earlier ones are still queued or running is reported together.
const reviewBatches = new Map(); // chat|phone -> { open, msg, done: [{ url, clean }] }

function scheduleReviews(contact, where, parts) {
  const msg = parts.at(-1).msg ?? null;
  const key = `${where.name ?? msg?.key.remoteJid ?? 'control'}|${contact.phone}`;
  for (const url of new Set(parts.flatMap((p) => p.prUrls ?? []))) {
    if (inReview.has(url)) continue;
    inReview.add(url);
    const batch = reviewBatches.get(key) ?? { open: 0, msg, done: [] };
    reviewBatches.set(key, batch);
    batch.open++;
    if (msg) batch.msg = msg;
    // Follow-up only when no message in the batch linked this PR explicitly.
    const followUp = parts.filter((p) => p.prUrls?.includes(url)).every((p) => p.followUp);
    reviewSlot(() => runReview(contact, where, msg, url, followUp))
      .then((r) => r && batch.done.push(r))
      .catch((e) => {
        log('review failed', e.message);
        return sock.sendMessage(me.jid, { text: `🧪 *review* ${url}\ngagal: ${e.message.slice(0, 200)}` }).catch(() => {});
      })
      .finally(() => {
        inReview.delete(url);
        if (--batch.open === 0) {
          reviewBatches.delete(key);
          reportBatch(contact, where, batch).catch((e) => log('review report failed', e.message));
        }
      });
  }
}

async function reportBatch(contact, where, { msg, done }) {
  if (!done.length) return;
  const flagged = done.filter((r) => !r.clean).map((r) => r.url);
  const mode = where.kind === 'group' ? where.prReview || 'reply' : 'reply';
  if (msg && mode !== 'block-first' && !where.reactOnly && where.send) {
    await typeAndSend(msg.key.remoteJid, [flagged.length ? contact.reviewDone.comments : contact.reviewDone.clean], { quoted: msg });
  }
  // Findings in a review group: tell the author in the team chat, mentioning them.
  const notifyConf = where.notifyGroup && loadConfig().groups.get(where.notifyGroup.toLowerCase());
  if (flagged.length && notifyConf?.send && contact.reviewDone.notify) {
    const r = await postToGroup(notifyConf, `${contact.reviewDone.notify}\n${flagged.join('\n')}`, contact.phone).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) log('review notify failed', r.error);
  }
}

/**
 * block-first (PR Review group): request changes at once so the PR is not merged
 * mid-review, review, then approve if clean; the chat only gets a 👍.
 * reply (other groups, direct chats): review, approve or request changes, then
 * answer in the chat. A review that did not report its result never approves.
 */
async function runReview(contact, where, msg, url, followUp = false) {
  const mode = where.kind === 'group' ? where.prReview || 'reply' : 'reply';
  const self = (t) => sock.sendMessage(me.jid, { text: `🧪 *review* ${url}\ndari ${contact.name}: ${t}` });
  const pr = JSON.parse(await gh(['pr', 'view', url, '--json', 'author,state,title,headRefOid']));
  if (pr.state !== 'OPEN' || pr.author?.login === config.ghUser) {
    log('review skipped', { url, state: pr.state });
    if (!followUp) await self(`dilewati (${pr.state === 'OPEN' ? 'PR milik sendiri' : pr.state})`);
    return;
  }
  // Reviewed before: re-review (close our threads, review only the new commits).
  const since = await lastReviewedSha(url);
  if (followUp && !since) {
    log('follow-up skipped: never reviewed', { url });
    return;
  }
  if (since && since === pr.headRefOid) {
    log('re-review skipped: no new commits', { url });
    await self(`belum ada commit baru sejak review terakhir, tidak direview ulang`);
    return;
  }
  log('review start', { url, mode, rereview: !!since });
  if (mode === 'block-first') {
    // Normally already sent by holdPr when the link arrived.
    if (!(await (held.get(url) ?? Promise.resolve(false)))) await gh(['pr', 'review', url, '--request-changes', '-b', contact.reviewDone.hold]);
    held.delete(url);
  }

  const chatKey = where.kind === 'group' ? msg?.key?.remoteJid : contact.phone;
  const chat = chatKey ? chatLines(chatKey).map((l) => `${l.who}: ${l.text}`).join('\n') : '';
  let result;
  try {
    if (since) {
      const threads = await openThreads(url);
      result = parseReview(await rereview({ prUrl: url, contact, sinceSha: since, headSha: pr.headRefOid, threads, chat }));
      // Counted here, not taken from the agent: approve needs every thread closed.
      if (result.comments !== null) result.open = (await openThreads(url)).length;
    } else {
      result = parseReview(await review({ prUrl: url, contact, chat }));
    }
  } catch (e) {
    result = { comments: null, summary: `agent gagal: ${e.message.slice(0, 200)}` };
  }
  if (result.comments === null) {
    log('review incomplete', { url });
    await self(`review tidak selesai, PR tidak di-approve. ${result.summary}`);
    return;
  }
  // A push during the review means the approve would cover code nobody read.
  const head = JSON.parse(await gh(['pr', 'view', url, '--json', 'headRefOid'])).headRefOid;
  const moved = head !== pr.headRefOid;
  const clean = result.blocking === 0 && !result.open && !moved;
  const minor = result.comments - result.blocking;
  const approveBody = minor > 0 ? `${contact.reviewDone.clean} (${minor} non-blocking)` : contact.reviewDone.clean;
  await gh(['pr', 'review', url, clean ? '--approve' : '--request-changes', '-b', clean ? approveBody : contact.reviewDone.comments]);
  // Reacts stay per message; text answers and notifies go out per batch (reportBatch).
  if (msg && (mode === 'block-first' || where.reactOnly)) await react(msg.key, '👍');
  log('review done', { url, comments: result.comments, blocking: result.blocking, open: result.open, moved });
  const why = [result.blocking && `${result.blocking} komentar blocking`, result.open && `${result.open} thread masih terbuka`, moved && 'ada push baru selama review'].filter(Boolean).join(', ');
  await self(`${clean ? `✅ approve${minor > 0 ? `, ${minor} komentar non-blocking` : ''}` : `❌ request changes, ${why}${minor > 0 ? ` (+${minor} non-blocking)` : ''}`}${since ? ' (re-review)' : ''} · ${pr.title}\n${result.summary}`);
  return { url, clean };
}

// Shapes that look like a credential. The agent cannot read the credential files
// (agent.js NO_SECRETS); this is the second net before text leaves for someone else.
const SECRET_LIKE = [
  /mongodb(\+srv)?:\/\//i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i,
  /\b[A-Za-z0-9_\-]{40,}\b/,
];

/**
 * Why a draft for a "sender" contact must go to Berry instead, or '' when it
 * may be sent. A decision only Berry can make, a placeholder the agent left,
 * or anything secret-shaped keeps the human in the loop.
 */
function autoSendBlocker({ draft, notes }) {
  if (/perlu keputusan/i.test(notes)) return 'perlu keputusan Berry';
  if (/\[[^\]\n]{1,30}\]/.test(draft)) return 'ada placeholder';
  if (SECRET_LIKE.some((re) => re.test(draft))) return 'mirip rahasia';
  return '';
}

/** Sends the draft back where the message came from: one bubble per line. */
async function replyToSender(contact, where, parts, draft) {
  // Direct chat: the phone-number address (LID sends were seen stuck at "sent").
  // Group: the group itself, quoting the message that asked.
  const last = parts.at(-1).msg;
  const to = where.kind === 'group' ? last.key.remoteJid : `${contact.phone}@s.whatsapp.net`;
  const lines = draft
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);
  await typeAndSend(to, lines, where.kind === 'group' ? { quoted: last } : undefined);
  log('replied to sender', { name: contact.name, where: where.kind, bubbles: lines.length });
}

// ---- sending like a person ------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * How long "typing..." shows before a bubble: a short think, then about 25
 * characters a second, capped so a long bubble does not stall for a minute.
 * ±20% jitter so a burst of bubbles does not tick like a metronome.
 */
function typingMs(text) {
  const ms = Math.min(700 + text.length * 40, 8_000);
  return Math.round(ms * (0.8 + Math.random() * 0.4));
}

/**
 * Sends bubbles to someone else one at a time, each after a "typing..." pause
 * sized to its length, so two answers do not land in the same second.
 * Presence goes back to unavailable at the end: staying online would pull
 * notifications away from Berry's phone.
 */
async function typeAndSend(jid, texts, firstOptions, mentions) {
  const ids = [];
  try {
    await sock.sendPresenceUpdate('available').catch(() => {});
    for (const [i, text] of texts.entries()) {
      await sock.sendPresenceUpdate('composing', jid).catch(() => {});
      await sleep(typingMs(text));
      await sock.sendPresenceUpdate('paused', jid).catch(() => {});
      const sent = await sock.sendMessage(jid, mentions?.length ? { text, mentions } : { text }, i === 0 ? firstOptions : undefined);
      ids.push(sent?.key?.id);
      if (i < texts.length - 1) await sleep(400 + Math.random() * 800);
    }
  } finally {
    await sock.sendPresenceUpdate('unavailable').catch(() => {});
  }
  return ids;
}

// ---- Berry's own messages ------------------------------------------------------

// A command older than this is stale: it was typed while the Mac was asleep and
// whatever prompted it has likely moved on.
const COMMAND_MAX_AGE_MS = 30 * 60_000;
const COMMAND = /^cc\s+(?:([\w-]+)\s*:\s*)?([\s\S]+)$/i;

const react = (key, text) => sock.sendMessage(key.remoteJid, { react: { text, key } }).catch(() => {});

/** A deleted message leaves the chat log, so nothing treats it as said (e.g. a "request PR" that was taken back). */
function forget(id) {
  let changed = false;
  for (const [k, v] of chatLog) {
    const kept = v.filter((l) => l.id !== id);
    if (kept.length !== v.length) {
      changed = true;
      if (kept.length) chatLog.set(k, kept);
      else chatLog.delete(k);
    }
  }
  if (changed) {
    writeFileSync(CHAT_FILE, JSON.stringify(Object.fromEntries(chatLog)), { mode: 0o600 });
    log('forgot deleted message', { id });
  }
}

async function onOwnMessage(msg) {
  const { key } = msg;
  const revoked = msg.message?.protocolMessage;
  if (revoked?.type === 0 && revoked.key?.id) return forget(revoked.key.id); // REVOKE = "delete for everyone"
  const chatJid = key.remoteJid ?? '';
  const text = textOf(extractMessageContent(msg.message)).trim();

  if (isJidGroup(chatJid) || !isMe(chatJid)) {
    await note(isJidGroup(chatJid) ? chatJid : (await senderPhone(chatJid, key.remoteJidAlt)) || chatJid, key.id, 'BERRY', text);
    // Berry answered this chat himself, so a draft still waiting for the quiet
    // gap is no longer wanted. A draft whose agent already started is still
    // delivered: Berry decided that is fine.
    for (const [id, entry] of pending) {
      if (!id.startsWith(`${chatJid}|`)) continue;
      clearTimeout(entry.timer);
      pending.delete(id);
      log('cancelled: Berry replied', { name: entry.contact.name });
    }
    return;
  }

  // Message yourself. Only "cc ..." is a command; notes, links and the drafts
  // this listener sends (they start with an emoji) never match.
  const match = text.match(COMMAND);
  if (!match || seen.has(key.id)) return;
  if (Date.now() - Number(msg.messageTimestamp ?? 0) * 1000 > COMMAND_MAX_AGE_MS) return;
  remember(key.id);

  const folders = loadFolders();
  const folderName = match[1]?.toLowerCase();
  const folderPath = folderName ? folders.get(folderName) : undefined;
  if (!folderPath) {
    const names = [...folders.keys()].join(', ') || '(folders.json kosong)';
    await sock.sendMessage(me.jid, {
      text: `🤖 format: cc <folder>: <pertanyaan>\nfolder yang boleh: ${names}${folderName ? `\n"${folderName}" tidak ada di daftar` : ''}`,
    });
    return;
  }

  log('command', { folder: folderName, chars: match[2].length });
  await react(key, '⏳');
  queue = queue
    .then(async () => {
      let answer;
      try {
        answer = await ask({ folderName, folderPath, question: match[2].trim() });
        await react(key, '✅');
      } catch (e) {
        answer = `gagal: ${e.message.slice(0, 200)}`;
        await react(key, '❌');
      }
      await sock.sendMessage(me.jid, { text: `🤖 *cc ${folderName}*\n\n${answer}` });
      log('command answered', { folder: folderName, chars: answer.length });
    })
    .catch((e) => log('command failed', e.message));
}

// ---- incoming -----------------------------------------------------------------

async function onMessage(msg) {
  const { key } = msg;
  if (!key?.id) return;
  if (key.fromMe) return onOwnMessage(msg);
  if (seen.has(key.id)) return;
  const ageMs = Date.now() - Number(msg.messageTimestamp ?? 0) * 1000;
  if (ageMs > config.maxMessageAgeMs) return;

  const chatJid = key.remoteJid ?? '';
  const group = isJidGroup(chatJid);
  const phone = group ? await senderPhone(key.participant, key.participantAlt) : await senderPhone(chatJid, key.remoteJidAlt);
  const contact = loadContacts().get(phone);
  const content = extractMessageContent(msg.message);
  const text = textOf(content).trim();
  if (!text) return;
  await note(group ? chatJid : phone || chatJid, key.id, contact?.name ?? msg.pushName ?? 'someone', text);
  if (!contact) return;
  const ctx = contextOf(content);
  rememberPrs(phone, prLinks(text));

  const prUrls = contact.prReview ? prLinks(text) : [];
  // "sudah di fix" without a link: the PRs this person sent lately. runReview
  // only acts on those Berry's account reviewed and that got new commits.
  const followUp = !!contact.prReview && !prUrls.length && saysFixed(text);
  if (followUp) prUrls.push(...(recentPrs[phone] ?? []).filter((p) => Date.now() - p.at < PR_TTL_MS).map((p) => p.url));
  let where = { kind: 'direct', send: true };
  if (group) {
    if (!groupNames.has(chatJid)) {
      const meta = await sock.groupMetadata(chatJid).catch(() => null);
      groupNames.set(chatJid, meta?.subject ?? 'tanpa nama');
    }
    const name = groupNames.get(chatJid);
    // Groups missing from no-wa.json still reach Berry as drafts, but nothing is
    // ever sent into them.
    const g = loadConfig().groups.get(name.toLowerCase());
    where = { kind: 'group', name, send: !!g?.send, reactOnly: !!g?.reactOnly, prReview: g?.prReview ?? '', notifyGroup: g?.notifyGroup ?? '' };
    // Otherwise only what is aimed at Berry counts: an @mention, or a reply to
    // one of his messages. A PR link in a review group is aimed at him too.
    const mentioned = (ctx?.mentionedJid ?? []).some(isMe);
    const repliedToMe = isMe(ctx?.participant);
    if (!(prUrls.length && where.prReview) && !mentioned && !repliedToMe) return;
    if (!where.prReview) prUrls.length = 0;
  }

  remember(key.id);
  // block-first must not wait for the 45 s quiet gap: Ali has merged 12 s after
  // a link was posted (PR 3095). Hold the PR now; the review follows later.
  if (where.prReview === 'block-first' && !followUp) for (const url of prUrls) holdPr(contact, url);
  const quoted = textOf(extractMessageContent(ctx?.quotedMessage)).slice(0, 300);
  log('matched', { id: key.id, name: contact.name, where: where.kind, chars: text.length });
  collect(chatJid, contact, where, { text, quoted, msg, prUrls, followUp });
}

// ---- sending to a saved contact (npm run send) ----------------------------------

const MAX_SEND_CHARS = 4000;

/**
 * Sends one text to a person or a group listed in no-wa.json. Only reachable
 * from the control socket, which only Berry's Mac user can open: nothing that
 * arrives over WhatsApp, and no agent run by this listener, can trigger it.
 * A group send may @mention one listed person: write "@<their saved name>" in
 * the text and pass the same name as mention.
 */
async function sendToContact({ to, group, mention, text, dryRun }) {
  if (!me.jid) return { ok: false, error: 'not connected to WhatsApp yet' };
  let body = String(text ?? '').trim();
  if (!body) return { ok: false, error: 'empty text' };
  if (body.length > MAX_SEND_CHARS) return { ok: false, error: `text longer than ${MAX_SEND_CHARS} chars` };
  const { contacts, groups } = loadConfig();

  if (group) {
    const conf = groups.get(String(group).toLowerCase());
    if (!conf?.send) return { ok: false, error: `group "${group}" is not in no-wa.json with "send": true` };
    const phone = mention ? await phoneOf(mention) : '';
    if (mention && !phone) return { ok: false, error: `no single saved contact named "${mention}"` };
    const tag = mention ? `@${mention}` : '';
    if (tag && !body.includes(tag)) return { ok: false, error: `text must contain "${tag}"` };
    return postToGroup(conf, tag ? body.replaceAll(tag, '@{mention}') : body, phone, dryRun);
  }
  const phone = await phoneOf(to);
  if (!phone) {
    const { candidates } = findContact(to);
    const known = contactCount();
    return { ok: false, error: known ? `no single saved contact named "${to}"` : 'no contacts synced yet; run: npm run send -- --resync', candidates };
  }
  if (!contacts.has(phone)) return { ok: false, error: `"${to}" is not in no-wa.json; add them there first` };
  if (dryRun) return { ok: true, dryRun: true, name: contacts.get(phone).name, phone };

  // Phone-number address, not LID: see the note in handle().
  const [id] = await typeAndSend(`${phone}@s.whatsapp.net`, [body]);
  log('sent to contact', { id, chars: body.length });
  return { ok: true, name: contacts.get(phone).name, phone, id };
}

/**
 * Posts one bubble to a listed group. "@{mention}" in the text becomes a real
 * mention of the member with that phone (LID groups address members by LID).
 */
async function postToGroup(conf, body, mentionPhone, dryRun = false) {
  const all = Object.values(await sock.groupFetchAllParticipating());
  const g = all.filter((x) => x.subject?.toLowerCase() === conf.name.toLowerCase());
  if (g.length !== 1) return { ok: false, error: `${g.length} groups named "${conf.name}"` };
  const mentions = [];
  if (mentionPhone) {
    const member = g[0].participants.find((p) => [p.id, p.phoneNumber, p.jid].some((j) => j && userOf(j) === mentionPhone));
    if (!member) return { ok: false, error: `mentioned person is not in ${conf.name}` };
    body = body.replaceAll('@{mention}', `@${userOf(member.id)}`);
    mentions.push(member.id);
  }
  if (dryRun) return { ok: true, dryRun: true, group: conf.name, mentions: mentions.length, text: body };
  const [id] = await typeAndSend(g[0].id, [body], undefined, mentions);
  log('sent to group', { id, chars: body.length, mentions: mentions.length });
  return { ok: true, group: conf.name, id };
}

/** Phone digits of a saved contact (exact name or number), resolving a LID. */
async function phoneOf(query) {
  const { match } = findContact(query);
  if (!match) return '';
  if (match.phone) return match.phone;
  const pn = match.lid ? await sock.signalRepository.lidMapping.getPNForLID(match.lid).catch(() => null) : null;
  return pn ? userOf(pn) : '';
}

/** Groups Berry is in, marked when no-wa.json lists them. Names only. */
async function listGroups() {
  const { groups } = loadConfig();
  const all = Object.values(await sock.groupFetchAllParticipating());
  return { ok: true, groups: all.map((g) => ({ name: g.subject, listed: groups.has(String(g.subject).toLowerCase()) })).sort((a, b) => b.listed - a.listed || a.name.localeCompare(b.name)) };
}

/**
 * Address-book names come from the critical_unblock_low app-state collection.
 * Dropping its local version makes WhatsApp send a full snapshot, which replays
 * every saved contact as contacts.upsert. Same thing a fresh pairing does.
 */
async function resyncContacts() {
  if (!me.jid) return { ok: false, error: 'not connected to WhatsApp yet' };
  await authState.keys.set({ 'app-state-sync-version': { critical_unblock_low: null } });
  await sock.resyncAppState(['critical_unblock_low'], true);
  // The contacts.upsert events are buffered and land just after this returns;
  // "contacts saved" in the log has the count.
  log('contacts resync requested');
  return { ok: true, note: 'contacts arrive in a moment; check with --find <name>' };
}

startControl({
  send: sendToContact,
  find: async ({ to }) => ({ ok: true, ...findContact(to) }),
  groups: listGroups,
  // npm run review -- <pr url> [--as "<contact>"] [--group "<group>"]: re-run a
  // review, e.g. after a restart cut one off. No chat message is answered.
  review: async ({ url, as, group }) => {
    const { contacts, groups } = loadConfig();
    const contact = [...contacts.values()].find((c) => c.name.toLowerCase() === String(as ?? '').toLowerCase()) ?? [...contacts.values()].find((c) => c.prReview);
    if (!prLinks(String(url)).length) return { ok: false, error: `not a ${config.reviewOrg} PR link` };
    const g = group ? groups.get(String(group).toLowerCase()) : undefined;
    const where = g ? { kind: 'group', name: g.name, send: g.send, reactOnly: g.reactOnly, prReview: g.prReview, notifyGroup: g.notifyGroup } : { kind: 'direct', send: false };
    scheduleReviews(contact, where, [{ msg: null, prUrls: prLinks(String(url)) }]);
    return { ok: true, queued: url, as: contact.name };
  },
  resync: resyncContacts,
});

// ---- connection ---------------------------------------------------------------

let authState;

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  authState = state;
  sock = makeWASocket({
    // No `version`: shapa-wa found that announcing the latest WhatsApp version
    // from a library built for an older protocol breaks the handshake (408s).
    // That is also why the library itself is 7.0.2 and not shapa-wa's rc14:
    // on 2026-12-05 rc14's built-in version got 405 on every fresh pairing,
    // while 7.0.2's built-in version got a QR.
    auth: state,
    // Baileys logs pairing key material at info level. Keep it silent.
    logger: pino({ level: 'silent' }),
    // Online presence would pull notifications away from Berry's phone.
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: Browsers.macOS('wa-listener-agents'),
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('contacts.upsert', (list) => {
    const changed = mergeContacts(list);
    if (changed) log('contacts saved', { changed, total: contactCount() });
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      qrTerminal.generate(qr, { small: true });
      await QRCode.toFile(QR_FILE, qr, { margin: 4, width: 512 });
      execFile('open', [QR_FILE], () => {});
      notify('wa-listener-agents', 'Scan the QR: WhatsApp > Linked devices > Link a device');
      log('qr ready', QR_FILE);
    }
    if (connection === 'open') {
      me = {
        phone: userOf(sock.user?.id),
        lid: userOf(sock.user?.lid),
        jid: jidNormalizedUser(sock.user?.id),
      };
      log('connected', { watching: [...loadContacts().values()].map((c) => c.name), savedContacts: contactCount() });
      // First run with the contact store: the snapshot came at pairing and was
      // never kept, so ask for it once.
      if (contactCount() === 0) resyncContacts().catch((e) => log('contacts resync failed', e.message));
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) {
        // The device was removed from the phone. Old creds would fail forever,
        // so move them aside; the next start asks for a fresh QR.
        renameSync(AUTH_DIR, `${AUTH_DIR}.removed-${Date.now()}`);
        notify('wa-listener-agents', 'WhatsApp unlinked this device. A new QR will be needed.');
        log('logged out', code);
        process.exit(2);
      }
      log('connection closed, reconnecting', code);
      setTimeout(start, 5_000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // "notify" is live. "append" is what arrived while this device was offline
    // (and our own sends, which onOwnMessage ignores). Both count: a question
    // sent while the Mac slept still deserves a draft.
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      await onMessage(msg).catch((e) => log('message error', e.message));
    }
  });
}

start();
