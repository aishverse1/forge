import { installDeps, runTests } from '../src/activities/sandbox.js';
const workdir = process.argv[2]!;
const deps = await installDeps({ workdir, ticketId: 'CHECK', runKey: 'check-mathkit:install' });
console.log('deps:', deps.status, deps.reason ?? '', deps.egress.map((e) => `${e.decision} ${e.target}`).join(', '));
if (deps.output) console.log(deps.output.slice(-1500));
const t = await runTests({ workdir, ticketId: 'CHECK', command: 'npm test --silent', runKey: 'check-mathkit:test', depsVolume: deps.volume });
console.log('tests:', t.passed ? 'PASS' : 'FAIL', t.network);
console.log(t.output.slice(-1500));
