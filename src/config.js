import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const env = (key, fallback) => process.env[key] ?? fallback;
const ROOT = resolve(import.meta.dirname, '..');
const CONTACTS_FILE = join(ROOT, 'no-wa.json');

/**
 * The people to listen to, keyed by phone digits. Read again on every message,
 * so editing no-wa.json needs no restart. The phone number is the identity: a
 * display name is never trusted, because anyone can give themselves any display name.
 * A broken file keeps the last good list instead of silently listening to nobody.
 */
let lastGood = new Map();
export function loadContacts() {
  try {
    const list = JSON.parse(readFileSync(CONTACTS_FILE, 'utf8'));
    const map = new Map();
    for (const c of list) {
      const phone = String(c.phone ?? '').replace(/\D/g, '');
      if (!phone || !c.name) continue;
      map.set(phone, {
        name: String(c.name),
        phone,
        filter: String(c.filter ?? '*').trim() || '*',
        // "sender": the draft is sent straight back to this person. Anything else
        // (or nothing) keeps the safe default: the draft goes to Message yourself.
        reply: c.reply === 'sender' ? 'sender' : 'self',
        // Who this person is to Berry and how to answer them: role, what they own,
        // what they expect. Goes into the drafting prompt as background.
        profile: String(c.profile ?? '').trim(),
      });
    }
    lastGood = map;
  } catch (e) {
    console.error(new Date().toISOString(), 'no-wa.json unreadable, keeping previous list:', e.message);
  }
  return lastGood;
}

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
  claudeBin: env('CLAUDE_BIN', join(homedir(), '.local/bin/claude')),
  styleSkill: env('STYLE_SKILL', join(homedir(), '.claude-lynk/skills/chat-with-berry/SKILL.md')),
  classifyModel: env('CLASSIFY_MODEL', 'haiku'),
  researchModel: env('RESEARCH_MODEL', ''),
  // Empty: the Claude config's own effortLevel.
  effort: env('CLAUDE_EFFORT', ''),
  // People often send a thought as several bubbles in a row. Waiting for a quiet
  // gap turns them into one question instead of three half-questions.
  batchQuietMs: Number(env('BATCH_QUIET_MS', 45_000)),
  agentTimeoutMs: Number(env('AGENT_TIMEOUT_MS', 600_000)),
  // Messages that arrive late after the Mac slept are still worth answering,
  // but not last week's.
  maxMessageAgeMs: Number(env('MAX_MESSAGE_AGE_MS', 12 * 3600_000)),
};

if (loadContacts().size === 0) {
  console.error('no-wa.json is missing or empty. Copy no-wa.example.json and fill it in.');
  process.exit(1);
}
