// Send a WhatsApp text to a contact saved in Berry's phone, through the running
// listener (it owns the only WhatsApp connection).
//
//   npm run send -- "Fajar OO" "isi pesan"         send one bubble
//   echo "isi pesan" | npm run send -- "Fajar OO"  text from stdin
//   npm run send -- --dry-run "Fajar OO" "isi"      resolve the contact, send nothing
//   npm run send -- --find fajar                    list saved contacts matching a name
//   npm run send -- --resync                        fetch the contact list from WhatsApp again
//   npm run send -- --review <pr url> --as "alvin Lynkid" --group "PR Review"   re-run a review
//   npm run send -- --groups                        list groups (✓ = listed in no-wa.json)
//   npm run send -- --group "PR Review" --mention "Ali Lynkid" "pagi mas @Ali Lynkid ..."
//   npm run send -- --pr-request <pr url> [<pr url> ...] [--dry-run]
//       "<pagi|siang|sore|malam> mas @Ali Lynkid minta tolong review PR ke dev", one URL per line, then
//       "makasih mas", in the PR Review
//       group, one bubble. URLs Berry already requested (chat log) are dropped; none left = nothing sent.
//
// Only people and groups listed in no-wa.json (groups need "send": true).
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { CONTROL_SOCKET } from '../src/control.js';

const CHAT_LOG = new URL('../data/chat-log.json', import.meta.url);
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** PR URLs Berry already put in a "request PR" message, from the listener's chat log. */
function alreadyRequested() {
  let log = {};
  try {
    log = JSON.parse(readFileSync(CHAT_LOG, 'utf8'));
  } catch {
    return new Set();
  }
  const sent = new Set();
  for (const lines of Object.values(log)) {
    for (const l of lines) {
      if (l.who !== 'BERRY' || !/request PR|review PR/i.test(l.text ?? '')) continue;
      for (const m of l.text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)) sent.add(m[0]);
    }
  }
  return sent;
}

function greeting(hour = new Date().getHours()) {
  return hour < 11 ? 'pagi' : hour < 15 ? 'siang' : hour < 18 ? 'sore' : 'malam';
}

const args = process.argv.slice(2);
const flag = (name) => (args[0] === name ? (args.shift(), true) : false);

function call(req) {
  return new Promise((resolve, reject) => {
    const conn = createConnection(CONTROL_SOCKET);
    let out = '';
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify(req) + '\n'));
    conn.on('data', (d) => (out += d));
    conn.on('end', () => resolve(JSON.parse(out)));
    conn.on('error', (e) =>
      reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error('listener is not running (scripts/launchd.sh status)') : e),
    );
  });
}

async function stdin() {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

let req;
if (flag('--resync')) req = { cmd: 'resync' };
else if (flag('--find')) req = { cmd: 'find', to: args.join(' ') };
else if (flag('--groups')) req = { cmd: 'groups' };
else if (flag('--pr-request')) {
  const dryRun = args.includes('--dry-run') && !!args.splice(args.indexOf('--dry-run'), 1);
  const bad = args.filter((u) => !PR_URL.test(u));
  if (!args.length || bad.length) {
    console.error(`usage: npm run send -- --pr-request <pr url> [<pr url> ...] [--dry-run]${bad.length ? `\nnot a PR URL: ${bad.join(' ')}` : ''}`);
    process.exit(2);
  }
  const sent = alreadyRequested();
  const urls = [...new Set(args)].filter((u) => !sent.has(u));
  const skipped = args.filter((u) => sent.has(u));
  if (skipped.length) console.error(`already requested, skipped: ${skipped.join(' ')}`);
  if (!urls.length) {
    console.log('nothing to request');
    process.exit(0);
  }
  const text = `${greeting()} mas @Ali Lynkid minta tolong review PR ke dev\n${urls.join('\n')}\n\nmakasih mas`;
  req = { cmd: 'send', group: 'PR Review', mention: 'Ali Lynkid', text, dryRun };
}
else if (flag('--review')) {
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  req = { cmd: 'review', as: opt('--as'), group: opt('--group'), url: args[0] };
}
else {
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const dryRun = flag('--dry-run') || (args.includes('--dry-run') && !!args.splice(args.indexOf('--dry-run'), 1));
  const group = opt('--group');
  const mention = opt('--mention');
  const [to, ...rest] = group ? [undefined, ...args] : args;
  const text = rest.length ? rest.join(' ') : await stdin();
  if ((!to && !group) || !text.trim()) {
    console.error('usage: npm run send -- [--dry-run] "<contact>" "<text>"  |  --group "<name>" [--mention "<contact>"] "<text>"');
    process.exit(2);
  }
  req = { cmd: 'send', to, group, mention, text, dryRun };
}

try {
  const reply = await call(req);
  console.log(JSON.stringify(reply, null, 2));
  process.exit(reply.ok ? 0 : 1);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
