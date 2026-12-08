import makeWASocket, {
  Browsers,
  DisconnectReason,
  extractMessageContent,
  isJidGroup,
  isLidUser,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import qrTerminal from 'qrcode-terminal';
import { ask, respond, splitReply, wanted } from './agent.js';
import { config, loadContacts, loadFolders } from './config.js';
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

// ---- batching: one job per chat after a quiet gap -----------------------------

const pending = new Map(); // chatJid -> { contact, where, parts: [], timer }
let queue = Promise.resolve();

function collect(chatJid, contact, where, part) {
  const entry = pending.get(chatJid) ?? { contact, where, parts: [] };
  entry.parts.push(part);
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    pending.delete(chatJid);
    // One agent at a time: two parallel runs would fight over the Mac and the quota.
    queue = queue.then(() => handle(entry)).catch((e) => log('job failed', e.message));
  }, config.batchQuietMs);
  pending.set(chatJid, entry);
}

async function handle({ contact, where, parts }) {
  const text = parts.map((p) => p.text).join('\n');
  const quoted = parts.find((p) => p.quoted)?.quoted ?? '';
  const origin = where.kind === 'group' ? `grup ${where.name}` : 'chat pribadi';
  log('job', { name: contact.name, where: where.kind, bubbles: parts.length, chars: text.length });

  let reply;
  try {
    if (!(await wanted({ contact, text, quoted }))) {
      log('skip: outside filter', { name: contact.name });
      return;
    }
    log('respond');
    reply = splitReply(await respond({ contact, text, quoted, where: origin }));
  } catch (e) {
    log('agent error', e.message);
    reply = { draft: '', notes: `agent gagal: ${e.message.slice(0, 200)}` };
  }

  const quotedLines = text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');

  let header = reply.draft ? 'draft balasan:' : 'tidak ada draft';
  if (contact.reply === 'sender' && reply.draft) {
    const blocked = autoSendBlocker(reply);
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
  for (const text of bubbles) await sock.sendMessage(me.jid, { text });
  log('sent to self', { bubbles: bubbles.length, chars: bubbles.join('').length });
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
async function typeAndSend(jid, texts, firstOptions) {
  const ids = [];
  try {
    await sock.sendPresenceUpdate('available').catch(() => {});
    for (const [i, text] of texts.entries()) {
      await sock.sendPresenceUpdate('composing', jid).catch(() => {});
      await sleep(typingMs(text));
      await sock.sendPresenceUpdate('paused', jid).catch(() => {});
      const sent = await sock.sendMessage(jid, { text }, i === 0 ? firstOptions : undefined);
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

async function onOwnMessage(msg) {
  const { key } = msg;
  const chatJid = key.remoteJid ?? '';
  const text = textOf(extractMessageContent(msg.message)).trim();

  if (isJidGroup(chatJid) || !isMe(chatJid)) {
    // Berry answered this chat himself, so a draft still waiting for the quiet
    // gap is no longer wanted. A draft whose agent already started is still
    // delivered: Berry decided that is fine.
    const entry = pending.get(chatJid);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(chatJid);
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
  if (!contact) return;

  const content = extractMessageContent(msg.message);
  const text = textOf(content).trim();
  if (!text) return;
  const ctx = contextOf(content);

  if (group) {
    // In a group only what is aimed at Berry counts: an @mention, or a reply to
    // one of his messages. Everything else in the group is someone else's thread.
    const mentioned = (ctx?.mentionedJid ?? []).some(isMe);
    const repliedToMe = isMe(ctx?.participant);
    if (!mentioned && !repliedToMe) return;
  }

  remember(key.id);
  let where = { kind: 'direct' };
  if (group) {
    if (!groupNames.has(chatJid)) {
      const meta = await sock.groupMetadata(chatJid).catch(() => null);
      groupNames.set(chatJid, meta?.subject ?? 'tanpa nama');
    }
    where = { kind: 'group', name: groupNames.get(chatJid) };
  }
  const quoted = textOf(extractMessageContent(ctx?.quotedMessage)).slice(0, 300);
  log('matched', { id: key.id, name: contact.name, where: where.kind, chars: text.length });
  collect(chatJid, contact, where, { text, quoted, msg });
}

// ---- sending to a saved contact (npm run send) ----------------------------------

const MAX_SEND_CHARS = 4000;

/**
 * Sends one text to a contact saved in Berry's phone. Only reachable from the
 * control socket, which only Berry's Mac user can open: nothing that arrives
 * over WhatsApp, and no agent run by this listener, can trigger it.
 */
async function sendToContact({ to, text, dryRun }) {
  if (!me.jid) return { ok: false, error: 'not connected to WhatsApp yet' };
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, error: 'empty text' };
  if (body.length > MAX_SEND_CHARS) return { ok: false, error: `text longer than ${MAX_SEND_CHARS} chars` };

  const { match, candidates } = findContact(to);
  if (!match) {
    const known = contactCount();
    return {
      ok: false,
      error: known ? `no single saved contact named "${to}"` : 'no contacts synced yet; run: npm run send -- --resync',
      candidates,
    };
  }
  let phone = match.phone;
  if (!phone && match.lid) {
    const pn = await sock.signalRepository.lidMapping.getPNForLID(match.lid).catch(() => null);
    phone = pn ? userOf(pn) : '';
  }
  if (!phone) return { ok: false, error: `no phone number known for "${match.name}"` };
  if (dryRun) return { ok: true, dryRun: true, name: match.name, phone };

  // Phone-number address, not LID: see the note in handle().
  const [id] = await typeAndSend(`${phone}@s.whatsapp.net`, [body]);
  log('sent to contact', { id, chars: body.length });
  return { ok: true, name: match.name, phone, id };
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
