// Send a WhatsApp text to a contact saved in Berry's phone, through the running
// listener (it owns the only WhatsApp connection).
//
//   npm run send -- "Fajar OO" "isi pesan"         send one bubble
//   echo "isi pesan" | npm run send -- "Fajar OO"  text from stdin
//   npm run send -- --dry-run "Fajar OO" "isi"      resolve the contact, send nothing
//   npm run send -- --find fajar                    list saved contacts matching a name
//   npm run send -- --resync                        fetch the contact list from WhatsApp again
import { createConnection } from 'node:net';
import { CONTROL_SOCKET } from '../src/control.js';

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
else {
  const dryRun = flag('--dry-run');
  const [to, ...rest] = args;
  const text = rest.length ? rest.join(' ') : await stdin();
  if (!to || !text.trim()) {
    console.error('usage: npm run send -- [--dry-run] "<saved contact name>" "<text>"');
    process.exit(2);
  }
  req = { cmd: 'send', to, text, dryRun };
}

try {
  const reply = await call(req);
  console.log(JSON.stringify(reply, null, 2));
  process.exit(reply.ok ? 0 : 1);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
