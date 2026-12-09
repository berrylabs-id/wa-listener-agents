// Wait until PRs are merged (or closed), for an agent that asked Ali to merge them.
//
//   npm run wait-merge -- <pr url> [<pr url> ...] [--any] [--timeout <minutes>]
//
// Run it in the background: it exits as soon as every PR (or, with --any, the first one)
// is merged or closed, printing one JSON line per PR. The listener writes
// data/pr-merge-events.jsonl when Ali answers "done" in the chat (checked on GitHub, so
// "done" alone proves nothing); this script reads that file every 15 s and also asks
// GitHub itself every 10 minutes, in case a PR is merged without a "done".
// Exit 0 = done, 1 = timeout (default 240 minutes), 2 = usage.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { config } from '../src/config.js';
import { join } from 'node:path';

const args = process.argv.slice(2);
const take = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const any = args.includes('--any') && !!args.splice(args.indexOf('--any'), 1);
const timeoutMin = Number(take('--timeout') ?? 240);
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
if (!args.length || args.some((u) => !PR_URL.test(u)) || !(timeoutMin > 0)) {
  console.error('usage: npm run wait-merge -- <pr url> [<pr url> ...] [--any] [--timeout <minutes>]');
  process.exit(2);
}

const EVENTS = join(config.dataDir, 'pr-merge-events.jsonl');
const done = new Map(); // url -> { state, mergedAt, via }

function fromEvents() {
  if (!existsSync(EVENTS)) return;
  for (const line of readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(line);
    if (args.includes(e.url) && !done.has(e.url)) done.set(e.url, { state: e.state, mergedAt: e.mergedAt, via: 'done reply' });
  }
}

function fromGitHub() {
  const token = execFileSync(config.ghBin, ['auth', 'token', '--user', config.ghUser], { encoding: 'utf8' }).trim();
  for (const url of args) {
    if (done.has(url)) continue;
    try {
      const out = execFileSync(config.ghBin, ['pr', 'view', url, '--json', 'state,mergedAt'], {
        encoding: 'utf8',
        env: { ...process.env, GH_TOKEN: token },
      });
      const pr = JSON.parse(out);
      if (pr.state !== 'OPEN') done.set(url, { state: pr.state, mergedAt: pr.mergedAt, via: 'github' });
    } catch {
      // a failed check is retried on the next round
    }
  }
}

const finished = () => (any ? done.size > 0 : done.size === args.length);
const deadline = Date.now() + timeoutMin * 60_000;
let nextGitHub = 0;
for (;;) {
  fromEvents();
  if (!finished() && Date.now() >= nextGitHub) {
    fromGitHub();
    nextGitHub = Date.now() + 10 * 60_000;
  }
  if (finished() || Date.now() >= deadline) break;
  await new Promise((r) => setTimeout(r, 15_000));
}
for (const url of args) console.log(JSON.stringify({ url, ...(done.get(url) ?? { state: 'OPEN' }) }));
process.exit(finished() ? 0 : 1);
