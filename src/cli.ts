/**
 * npm run ticket -- start --id BUG-1 --title "..." --desc "..." --repo ../some-repo [--base main] [--test "npm test"] [--wait]
 * npm run ticket -- status --id BUG-1 [--rev 1]
 * npm run ticket -- retry --id FOR-1        run the ticket again as the next revision (re-reads its text from the tracker)
 * npm run ticket -- verify --id FOR-1 [--rev 1] [--wait]   test main after the ticket's PR was merged
 * npm run ticket -- answer --id BUG-1 --text "answer to the pipeline's questions"
 * npm run ticket -- intake [--poll 30] [--test "npm test"]      start polling the tracker (Linear or local)
 * npm run ticket -- intake-stop
 * npm run ticket -- local-create --id FOR-1 --title "..." --desc "repo: owner/name\n..."   (local tracker)
 * npm run ticket -- local-reply --id FOR-1 --text "..."                                   (local tracker)
 */
import path from 'node:path';
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { connect, retryTicket, startTicket, verifyMerge } from './client.js';
import { tracker } from './tracker/index.js';
import { TASK_QUEUE, workflowIdFor } from './config.js';
import { createLocalTicket, replyLocal } from './tracker/local.js';
import { intakeWorkflow, type TicketStatus } from './workflows/index.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    poll: { type: 'string', default: '30' },
    id: { type: 'string' }, rev: { type: 'string', default: '1' }, title: { type: 'string' }, desc: { type: 'string' }, text: { type: 'string' },
    repo: { type: 'string' }, base: { type: 'string', default: 'main' }, test: { type: 'string', default: 'npm test' },
    worktrees: { type: 'string' }, 'fast-model': { type: 'string', default: 'haiku' }, 'code-model': { type: 'string', default: 'sonnet' }, wait: { type: 'boolean', default: false },
  },
});

const cmd = positionals[0];
const need = (k: keyof typeof values) => {
  const v = values[k];
  if (typeof v !== 'string' || !v) throw new Error(`--${k} is required`);
  return v;
};

const client = await connect();
if (cmd === 'start') {
  const repoPath = path.resolve(need('repo'));
  const handle = await startTicket({
    ticketId: need('id'), revision: Number(values.rev), title: need('title'), description: values.desc ?? '',
    repoPath, baseRef: values.base!, testCommand: values.test!,
    worktreeRoot: path.resolve(values.worktrees ?? path.join(repoPath, '..', '.forge-worktrees')),
    models: { understand: values['fast-model'], reproduce: values['code-model'], build: values['code-model'], review: values['code-model'] },
  }, client);
  console.log(`workflow ${handle.workflowId} (Temporal UI: http://localhost:8233/namespaces/default/workflows/${handle.workflowId})`);
  if (values.wait) console.log(JSON.stringify(await handle.result(), null, 2));
} else if (cmd === 'status') {
  const h = client.workflow.getHandle(workflowIdFor(need('id'), Number(values.rev)));
  const s = await h.query<TicketStatus>('status');
  console.log(JSON.stringify({ stage: s.stage, phase: s.phase, questions: s.questions, kind: s.kind, quotaPauses: s.quotaPauses, waitingUntil: s.waitingUntil, tests: s.tests }, null, 2));
} else if (cmd === 'retry') {
  const h = await retryTicket(client, need('id'), (issueId) => tracker().get(issueId));
  console.log(`started ${h.workflowId}`);
  if (values.wait) console.log(JSON.stringify(await h.result(), null, 2));
} else if (cmd === 'verify') {
  const h = await verifyMerge(client, need('id'), Number(values.rev));
  console.log(`started ${h.workflowId}`);
  if (values.wait) console.log(JSON.stringify(await h.result(), null, 2));
} else if (cmd === 'answer') {
  const h = client.workflow.getHandle(workflowIdFor(need('id'), Number(values.rev)));
  await h.signal('clarify', need('text'));
  console.log('answer sent');
} else if (cmd === 'intake') {
  const h = await client.workflow.start(intakeWorkflow, {
    taskQueue: TASK_QUEUE, workflowId: 'forge-intake', workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    // intake outlives a restart of forge: replace it, so new settings apply (running tickets are not affected)
    workflowIdConflictPolicy: 'TERMINATE_EXISTING',
    args: [{
      pollSeconds: Number(values.poll),
      defaults: {
        testCommand: values.test!, worktreeRoot: path.resolve(values.worktrees ?? path.join(homedir(), '.forge', 'worktrees')),
        models: { understand: values['fast-model'], reproduce: values['code-model'], build: values['code-model'], review: values['code-model'] },
      },
    }],
  });
  console.log(`intake running as ${h.workflowId}, polling every ${values.poll}s`);
} else if (cmd === 'intake-stop') {
  await client.workflow.getHandle('forge-intake').terminate('stopped from the CLI');
  console.log('intake stopped (running tickets continue)');
} else if (cmd === 'local-create') {
  const t = await createLocalTicket({ identifier: need('id'), title: need('title'), description: (values.desc ?? '').replace(/\\n/g, '\n') });
  console.log(`created ${t.identifier} in the local tracker`);
} else if (cmd === 'local-reply') {
  await replyLocal(need('id'), need('text'));
  console.log('reply added');
} else {
  console.error('usage: npm run ticket -- start|status|retry|verify|answer|intake|intake-stop|local-create|local-reply --id ...');
  process.exitCode = 1;
}
await client.connection.close();
