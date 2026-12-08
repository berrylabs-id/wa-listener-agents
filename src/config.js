import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const env = (key, fallback) => process.env[key] ?? fallback;
const ROOT = resolve(import.meta.dirname, '..');
const CONTACTS_FILE = join(ROOT, 'no-wa.json');

const ACTIONS = new Set(['self', 'sender', 'notify', 'skip']);

/**
 * no-wa.json: who to listen to, how to answer them, and which groups count.
 * Read again on every message, so editing it needs no restart. A broken file
 * keeps the last good copy instead of silently listening to nobody.
 *
 *   { "groups": [ { "name", "send", "prReview": "block-first" | "reply" } ],
 *     "contacts": [ { "name", "phones", "profile", "rules", "quick", "prReview", ... } ] }
 *
 * The phone number is the identity: a display name is never trusted, because
 * anyone can give themselves any display name. The old format (a bare array
 * with "filter" and "reply") still loads as one rule.
 */
let lastGood = { contacts: new Map(), groups: new Map() };

function parseContact(c) {
  const phones = [...(c.phones ?? []), c.phone].map((p) => String(p ?? '').replace(/\D/g, '')).filter(Boolean);
  if (!phones.length || !c.name) return null;
  let rules = (c.rules ?? []).map((r) => ({ when: String(r.when ?? '').trim(), action: ACTIONS.has(r.action) ? r.action : 'self' }));
  if (!rules.length) {
    // Old format: one filter, one destination.
    rules = [{ when: String(c.filter ?? '*').trim() || '*', action: c.reply === 'sender' ? 'sender' : 'self' }];
  }
  return {
    name: String(c.name),
    phones,
    phone: phones[0],
    // Who this person is to Berry and how to answer them. Goes into the drafting prompt.
    profile: String(c.profile ?? '').trim(),
    // Ordered; the classifier picks the first that fits, no match = skip.
    rules: rules.filter((r) => r.when),
    // Fixed replies without any model, e.g. "done ber" to a PR request -> "makasih mas".
    quick: (c.quick ?? []).map((q) => ({
      match: new RegExp(q.match, 'i'),
      quoted: q.quoted ? new RegExp(q.quoted, 'i') : null,
      groups: (q.groups ?? []).map((g) => String(g).toLowerCase()),
      send: String(q.send ?? '').trim(),
    })).filter((q) => q.send),
    // PR links from this person in a review group start a code review + security audit.
    prReview: c.prReview === true,
    reviewDone: {
      hold: c.reviewDone?.hold ?? 'direview code dulu yaa',
      // Text for the notifyGroup message; "@{mention}" becomes a mention of this person.
      notify: String(c.reviewDone?.notify ?? '').trim(),
      comments: c.reviewDone?.comments ?? 'done review, ada komentar',
      clean: c.reviewDone?.clean ?? 'done review, aman',
    },
    reviewNote: String(c.reviewNote ?? '').trim(),
  };
}

export function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONTACTS_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw.contacts ?? []);
    const contacts = new Map();
    for (const c of list) {
      const parsed = parseContact(c);
      if (parsed) for (const p of parsed.phones) contacts.set(p, parsed);
    }
    const groups = new Map();
    for (const g of Array.isArray(raw) ? [] : (raw.groups ?? [])) {
      if (!g?.name) continue;
      groups.set(String(g.name).toLowerCase(), {
        name: String(g.name),
        // Berry may send into this group (npm run send --group, replies, reviews).
        send: g.send === true,
        // Automatic answers here are a 👍 react, never a text bubble.
        reactOnly: g.reactOnly === true,
        // After a review with findings, the author is told in this group (mentioned).
        notifyGroup: String(g.notifyGroup ?? '').trim(),
        prReview: ['block-first', 'reply'].includes(g.prReview) ? g.prReview : '',
      });
    }
    lastGood = { contacts, groups };
  } catch (e) {
    console.error(new Date().toISOString(), 'no-wa.json unreadable, keeping previous copy:', e.message);
  }
  return lastGood;
}

export const loadContacts = () => loadConfig().contacts;
export const loadGroups = () => loadConfig().groups;

const FOLDERS_FILE = join(ROOT, 'folders.json');

/**
 * Folders a "cc <name>: ..." command may search, by short name. Read on every
 * command. Anything not listed here is refused, so a command cannot point the
 * agent at ~/.ssh or the WhatsApp login.
 */
export function loadFolders() {
  try {
    const raw = JSON.parse(readFileSync(FOLDERS_FILE, 'utf8'));
    return new Map(Object.entries(raw).map(([name, path]) => [name.toLowerCase(), String(path).replace(/^~(?=\/)/, homedir())]));
  } catch {
    return new Map();
  }
}

export const config = {
  root: ROOT,
  dataDir: join(ROOT, 'data'),
  lynkDir: env('LYNK_DIR', join(homedir(), 'Sites/lynk')),
  // Agents may read only below this folder; everything else is denied without a prompt.
  readRoot: env('READ_ROOT', join(homedir(), 'Sites')),
  claudeBin: env('CLAUDE_BIN', join(homedir(), '.local/bin/claude')),
  styleSkill: env('STYLE_SKILL', join(homedir(), '.claude-lynk/skills/chat-with-berry/SKILL.md')),
  classifyModel: env('CLASSIFY_MODEL', 'haiku'),
  researchModel: env('RESEARCH_MODEL', ''),
  // Empty: the Claude config's own effortLevel.
  effort: env('CLAUDE_EFFORT', ''),
  // People often send a thought as several bubbles in a row. Waiting for a quiet
  // gap turns them into one question instead of three half-questions.
  batchQuietMs: Number(env('BATCH_QUIET_MS', 10_000)),
  agentTimeoutMs: Number(env('AGENT_TIMEOUT_MS', 600_000)),
  // A code review plus a security audit on a big PR takes a while.
  reviewTimeoutMs: Number(env('REVIEW_TIMEOUT_MS', 45 * 60_000)),
  // Reviews at the same time; each is an Opus run with subagents.
  reviewParallel: Math.max(1, Number(env('REVIEW_PARALLEL', 3))),
  // GitHub: the account reviews are posted as, the real gh binary, and the only
  // org whose PRs may be reviewed.
  ghUser: env('GH_USER', 'berryfrmnn'),
  ghBin: env('GH_BIN', '/opt/homebrew/bin/gh'),
  reviewOrg: env('REVIEW_ORG', 'LynkIndonesiaMakmur'),
  // Messages that arrive late after the Mac slept are still worth answering,
  // but not last week's.
  maxMessageAgeMs: Number(env('MAX_MESSAGE_AGE_MS', 12 * 3600_000)),
};

if (loadContacts().size === 0) {
  console.error('no-wa.json is missing or empty. Copy no-wa.example.json and fill it in.');
  process.exit(1);
}
