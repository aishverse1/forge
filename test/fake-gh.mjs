#!/usr/bin/env node
// Stand-in for the gh CLI's "pr list", "pr view" and "pr create", backed by FAKE_GH_STORE (JSON).
// Checks the branch really exists on the git remote, like GitHub would.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const store = process.env.FAKE_GH_STORE;
const prs = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : [];
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === 'pr' && args[1] === 'list') {
  const head = flag('--head');
  console.log(JSON.stringify(prs.filter((p) => p.head === head).slice(0, 1).map((p) => ({ number: p.number, url: p.url }))));
} else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = prs.find((p) => p.number === Number(args[2]));
  if (!pr) { console.error('no such pull request'); process.exit(1); }
  console.log(JSON.stringify({ state: pr.state ?? 'OPEN', mergeCommit: pr.mergeSha ? { oid: pr.mergeSha } : null }));
} else if (args[0] === 'pr' && args[1] === 'create') {
  const head = flag('--head');
  const remote = execFileSync('git', ['ls-remote', '--heads', 'origin', head]).toString();
  if (!remote.trim()) { console.error(`pull request create failed: head branch ${head} not found on remote`); process.exit(1); }
  const pr = { number: prs.length + 1, head, base: flag('--base'), title: flag('--title'), body: flag('--body') };
  pr.url = `https://github.com/demo/calc/pull/${pr.number}`;
  prs.push(pr);
  writeFileSync(store, JSON.stringify(prs, null, 2));
  console.log(pr.url);
} else {
  console.error('fake gh: unsupported', args.join(' '));
  process.exit(1);
}
