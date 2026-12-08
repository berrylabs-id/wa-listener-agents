import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';

const FILE = join(config.dataDir, 'contacts.json');
const digits = (jid) => (jid ? String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') : '');

/**
 * Names from Berry's phone address book, as WhatsApp syncs them (contactAction).
 * Push names (what people call themselves) are never stored: anyone can pick
 * any push name, so only names Berry saved himself can be a send target.
 */
const byId = new Map(existsSync(FILE) ? Object.entries(JSON.parse(readFileSync(FILE, 'utf8'))) : []);

export const contactCount = () => byId.size;

/** Merge a contacts.upsert batch. Returns how many entries changed. */
export function mergeContacts(list) {
  let changed = 0;
  for (const c of list ?? []) {
    if (!c?.id || !c.name) continue;
    const entry = {
      name: String(c.name).trim(),
      phone: digits(c.phoneNumber) || (c.id.endsWith('@s.whatsapp.net') ? digits(c.id) : ''),
      lid: c.lid ?? (c.id.endsWith('@lid') ? c.id : ''),
    };
    const old = byId.get(c.id);
    if (old && old.name === entry.name && old.phone === entry.phone && old.lid === entry.lid) continue;
    byId.set(c.id, entry);
    changed++;
  }
  if (changed) writeFileSync(FILE, JSON.stringify(Object.fromEntries(byId)), { mode: 0o600 });
  return changed;
}

/**
 * Find a contact by its saved name, case-insensitive. Only an exact name is a
 * target: "fajar" must not pick one of seven Fajars. Entries for the same
 * person (phone and LID rows) count once.
 */
export function findContact(query) {
  const q = String(query ?? '').trim().toLowerCase();
  const all = [...byId.values()];
  // Two saved contacts can share a name; their phone number tells them apart.
  const byPhone = /^\+?\d{8,}$/.test(q) ? dedupe(all.filter((c) => c.phone === q.replace(/\D/g, ''))) : [];
  const exact = byPhone.length ? byPhone : dedupe(all.filter((c) => c.name.toLowerCase() === q));
  if (exact.length === 1) return { match: exact[0] };
  const similar = exact.length ? exact : dedupe(all.filter((c) => c.name.toLowerCase().includes(q)));
  return { candidates: similar.slice(0, 20).map((c) => `${c.name}${c.phone ? ` (${c.phone})` : ''}`) };
}

function dedupe(list) {
  const seen = new Map();
  for (const c of list) {
    const key = c.lid || c.phone;
    const prev = seen.get(key);
    // Keep the row that knows the phone number: that is the address we send to.
    if (!prev || (!prev.phone && c.phone)) seen.set(key, { ...prev, ...c, phone: c.phone || prev?.phone || '' });
  }
  return [...seen.values()];
}
