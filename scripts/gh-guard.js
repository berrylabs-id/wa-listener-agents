#!/usr/bin/env node
// The only `gh` the review agent can run (it is first on its PATH, and its Bash
// permission is "gh *" only). The agent reads untrusted PR code, so it must not
// be able to merge, push, approve, change settings, read local files into a
// request, or see the token. Allowed:
//
//   gh pr view|diff|checks <pr of REVIEW_ORG>
//   gh pr review <pr> --comment -b <text>        (never --approve / --request-changes)
//   gh pr comment <pr> -b <text>
//   gh api <repos/REVIEW_ORG/...>                 GET; POST (fields or --input - on stdin) only to PR review comments,
//                                                 PR reviews (COMMENT) and issue comments
//
// WA_REVIEW_DRY=1 prints write calls instead of running them.
// WA_GH_READONLY=1 (the reply agent) refuses every write.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ORG = process.env.REVIEW_ORG || 'LynkIndonesiaMakmur';
const GH = process.env.GH_BIN || '/opt/homebrew/bin/gh';
const USER = process.env.GH_USER || 'berryfrmnn';
const DRY = process.env.WA_REVIEW_DRY === '1';
const READONLY = process.env.WA_GH_READONLY === '1';
const args = process.argv.slice(2);

function deny(why) {
  console.error(`gh-guard: refused (${why}): gh ${args.join(' ').slice(0, 200)}`);
  process.exit(3);
}

// Any GitHub URL or --repo must point at the review org.
for (const [i, a] of args.entries()) {
  const url = a.match(/github\.com\/([^/\s]+)\//i);
  if (url && url[1].toLowerCase() !== ORG.toLowerCase()) deny('other org');
  if ((a === '-R' || a === '--repo') && !String(args[i + 1] ?? '').toLowerCase().startsWith(`${ORG.toLowerCase()}/`)) deny('other repo');
  if ((/^--(body-file|hostname)$/.test(a) || (a === '--input' && args[i + 1] !== '-')) || (a === '-F' && String(args[i + 1] ?? '').includes('@'))) deny('file or host flag');
  if (/=@/.test(a)) deny('file field');
  if (/APPROVE|REQUEST_CHANGES/i.test(a)) deny('review decision');
}

let write = false;
const [cmd, sub] = args;
if (cmd === 'pr' && ['view', 'diff', 'checks'].includes(sub)) {
  write = false;
} else if (cmd === 'pr' && sub === 'review') {
  if (args.some((a) => /^(-a|--approve|-r|--request-changes|-F)$/.test(a))) deny('review decision');
  if (!args.some((a) => /^(-c|--comment)$/.test(a))) deny('review must be --comment');
  write = true;
} else if (cmd === 'pr' && sub === 'comment') {
  if (args.some((a) => /^(--edit-last|--delete-last|-F)$/.test(a))) deny('comment flag');
  write = true;
} else if (cmd === 'api') {
  // The endpoint is the first argument that is neither a flag nor a flag's value.
  const takesValue = /^(-X|--method|-f|-F|--field|--raw-field|-H|--header|--input|-q|--jq|-t|--template|--cache)$/;
  const rest = args.slice(1);
  const pos = rest.findIndex((a, i) => !a.startsWith('-') && !takesValue.test(rest[i - 1] ?? ''));
  const endpoint = String(rest[pos] ?? '').replace(/^\//, '');
  if (!endpoint.toLowerCase().startsWith(`repos/${ORG.toLowerCase()}/`)) deny('endpoint outside the org');
  const mIdx = args.findIndex((a) => a === '-X' || a === '--method');
  const hasFields = args.some((a) => /^(-f|-F|--field|--raw-field)$/.test(a));
  const method = (mIdx >= 0 ? args[mIdx + 1] : hasFields ? 'POST' : 'GET').toUpperCase();
  if (method !== 'GET') {
    const ok =
      method === 'POST' &&
      (/^repos\/[^/]+\/[^/]+\/pulls\/\d+\/(comments|reviews)$/i.test(endpoint.split('?')[0]) ||
        /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments\/\d+\/replies$/i.test(endpoint.split('?')[0]) ||
        /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/i.test(endpoint.split('?')[0]));
    if (!ok) deny(`${method} ${endpoint}`);
    write = true;
  }
} else {
  deny('command');
}

if (write && READONLY) deny('read only');

if (write && DRY) {
  console.error(`[dry] gh ${args.map((a) => (a.length > 80 ? `${a.slice(0, 80)}…` : a)).join(' ')}`);
  console.log('{}');
  process.exit(0);
}

// A body on stdin is checked like the arguments: a review event in it would
// approve or block the PR.
let input;
if (args.includes('--input')) {
  input = readFileSync(0, 'utf8');
  if (/APPROVE|REQUEST_CHANGES|DISMISS/i.test(input)) deny('review decision in body');
}

// The token is fetched here, never put in the agent's environment.
const token = execFileSync(GH, ['auth', 'token', '--user', USER], { encoding: 'utf8' }).trim();
const run = spawnSync(GH, args, {
  stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
  input,
  env: { ...process.env, GH_TOKEN: token },
});
process.exit(run.status ?? 1);
