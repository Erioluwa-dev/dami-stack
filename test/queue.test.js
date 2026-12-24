const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hubDir, withState } = require('../mcp/store');
const { probe, waitTurn, releaseLease } = require('../mcp/queue');
const { spawnSync } = require('node:child_process');
const resource = require('node:os');
const { handlers } = require('../mcp/tools');
const { runAlive, teamCounts } = require('../bin/team-state');
const { setTimeout: delay } = require('node:timers/promises');

test('a stale lock folder does not make withState throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-lock-'));
  const lock = path.join(dir, '.lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 11000);
  fs.utimesSync(lock, old, old);
  assert.doesNotThrow(() => withState(dir, (state) => { state.ok = true; }));
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(dir, (state) => { state.runs.r1 = run; });
  return dir;
}
test('queued run times out before taking a turn', () => {
  const dir = fixture({ status: 'running', phase: 'queued', submitted: 1, deadline: Date.now() - 1 });
  assert.equal(waitTurn(dir, 'r1'), null);
  assert.equal(withState(dir, (state) => state.runs.r1.status), 'timed-out');
  fs.rmSync(dir, { recursive: true, force: true });
});
test('stopped queued run exits without starting', () => {
  const dir = fixture({ status: 'stopped', phase: 'queued', submitted: 1, deadline: Date.now() + 10000 });
  assert.equal(waitTurn(dir, 'r1'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a head worker without a pid is retired after 30 seconds and next waiter proceeds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(dir, (s) => {
    s.runs.r0 = { kind: 'claude', from: 'a', status: 'running', phase: 'queued', submitted: Date.now() - 31000, deadline: Date.now() + 50000 };
    s.runs.r1 = { kind: 'claude', from: 'b', status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 50000 };
  });
  const old = process.env.DAMI_HOST_CHECK;
  process.env.DAMI_HOST_CHECK = '0';
  try {
    assert.deepEqual(waitTurn(dir, 'r1'), { lease: undefined });
    assert.equal(withState(dir, (s) => s.runs.r0.status), 'failed');
    assert.equal(withState(dir, (s) => s.messages.length), 1);
  } finally {
    if (old === undefined) delete process.env.DAMI_HOST_CHECK; else process.env.DAMI_HOST_CHECK = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('retiring a run clears phase and sends hub message', () => {
  const dir = fixture({ kind: 'claude', from: 'me', status: 'running', phase: 'queued', submitted: 1, deadline: Date.now() - 1 });
  waitTurn(dir, 'r1');
  assert.equal(withState(dir, (s) => s.runs.r1.phase), undefined);
  assert.equal(withState(dir, (s) => s.messages.length), 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

function footprint(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-footprint-'));
  const file = path.join(dir, 'footprint');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return dir;
}
function withPath(dir, fn) {
  const old = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  try { return fn(); } finally { process.env.PATH = old; }
}
function withRoom(fn) {
  const free = resource.freemem;
  const load = resource.loadavg;
  resource.freemem = () => 2 * 1024 ** 3;
  resource.loadavg = () => [0];
  try { return fn(); } finally { resource.freemem = free; resource.loadavg = load; }
}
test('footprint start and wait answers are honored, then start', () => {
  const dir = footprint('if [ "$3" = "--release" ]; then exit 0; fi\nif [ -f "$0.once" ]; then echo \'{"v":1,"decision":"start","lease":"lease1","ttl_ms":15000}\'; else /usr/bin/touch "$0.once"; echo \'{"v":1,"decision":"wait","reason":"cpu","retry_ms":100}\'; fi');
  const old = process.env.DAMI_FOOTPRINT;
  process.env.DAMI_FOOTPRINT = '1';
  try {
    const state = fixture({ status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 5000 });
    const turn = withPath(dir, () => withRoom(() => waitTurn(state, 'r1')));
    assert.deepEqual(turn, { lease: 'lease1' });
    assert.equal(withState(state, (s) => s.runs.r1.phase), 'starting');
    fs.rmSync(state, { recursive: true, force: true });
  } finally {
    if (old === undefined) delete process.env.DAMI_FOOTPRINT; else process.env.DAMI_FOOTPRINT = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('missing, slow, broken and wrong-version footprint use the local check', () => {
  const old = process.env.DAMI_FOOTPRINT;
  process.env.DAMI_FOOTPRINT = '1';
  try {
    assert.equal(withRoom(() => withPath(os.tmpdir(), () => probe('/hub', 'r1'))).start, true);
    for (const body of ['sleep 2', 'echo broken', 'echo \'{"v":2,"decision":"start"}\'']) {
      const dir = footprint(body);
      try { assert.equal(withRoom(() => withPath(dir, () => probe('/hub', 'r1'))).start, true); }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  } finally {
    if (old === undefined) delete process.env.DAMI_FOOTPRINT; else process.env.DAMI_FOOTPRINT = old;
  }
});
test('footprint can be disabled and leases are released', () => {
  const dir = footprint('echo "$*" > "$0.called"\necho \'{"v":1,"decision":"wait","reason":"cpu","retry_ms":100}\'');
  const old = process.env.DAMI_FOOTPRINT;
  try {
    process.env.DAMI_FOOTPRINT = '0';
    assert.equal(withPath(dir, () => probe('/hub', 'r1')).start, true);
    withPath(dir, () => releaseLease('lease1'));
    assert.match(fs.readFileSync(`${dir}/footprint.called`, 'utf8'), /--release lease1/);
  } finally {
    if (old === undefined) delete process.env.DAMI_FOOTPRINT; else process.env.DAMI_FOOTPRINT = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runWorker(dir, id, env = {}) {
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'mcp', 'worker.js'), dir, id], {
    env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000,
  });
}

test('worker finishes a run with reply kept at 20000 and hub message cut at 3500', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-worker-'));
  const agent = path.join(dir, 'agent.js');
  fs.writeFileSync(agent, "process.stdin.resume().on('end', () => console.log('x'.repeat(5000)));");
  const cli = path.join(dir, 'fake-codex');
  fs.writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${agent}"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'runs', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs', 'r1', 'prompt.md'), 'hi');
  withState(dir, (s) => {
    s.runs.r1 = { kind: 'codex', mode: 'read', from: 'lead', cwd: dir, status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000, timeoutMinutes: 1 };
  });
  try {
    const r = runWorker(dir, 'r1', { DAMI_CLI_CODEX: cli, DAMI_HOST_CHECK: '0' });
    assert.equal(r.status, 0, r.stderr);
    const state = withState(dir, (s) => s);
    assert.equal(state.runs.r1.status, 'done');
    assert.equal(state.runs.r1.phase, undefined);
    assert.equal(state.runs.r1.reply.length, 5000);
    const body = state.messages[0].text.split('\n').slice(1).join('\n');
    assert.equal(body.length, 3500);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('waitTurn releases the lease and keeps waiting when another run takes the slot during probe', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(state, (s) => {
    s.runs.r1 = { kind: 'codex', from: 'a', status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000 };
  });
  const hook = path.join(state, 'hook.js');
  fs.writeFileSync(hook, [
    "const fs = require('fs');",
    `const { withState } = require(${JSON.stringify(path.join(__dirname, '..', 'mcp', 'store'))});`,
    `const dir = ${JSON.stringify(state)};`,
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(dir + '/calls', args.join(' ') + '\\n');",
    "if (args[2] === '--release') process.exit(0);",
    "const count = (fs.existsSync(dir + '/admits') ? Number(fs.readFileSync(dir + '/admits', 'utf8')) : 0) + 1;",
    "fs.writeFileSync(dir + '/admits', String(count));",
    'if (count === 1) {',
    "  withState(dir, (s) => { s.runs.r0 = { kind: 'codex', from: 'x', status: 'running', phase: 'executing' }; });",
    `  const clear = 'setTimeout(() => { require(' + ${JSON.stringify(JSON.stringify(path.join(__dirname, '..', 'mcp', 'store')))} + ').withState(' + ${JSON.stringify(JSON.stringify(state))} + ', (s) => { s.runs.r0.status = "done"; delete s.runs.r0.phase; }); }, 300)';`,
    "  const c = require('child_process').spawn(process.execPath, ['-e', clear], { detached: true, stdio: 'ignore' });",
    '  c.unref();',
    "  console.log(JSON.stringify({ v: 1, decision: 'start', lease: 'lease-lost', ttl_ms: 15000 }));",
    '} else {',
    "  console.log(JSON.stringify({ v: 1, decision: 'start', lease: 'lease-won', ttl_ms: 15000 }));",
    '}',
  ].join('\n'));
  const fpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-footprint-'));
  fs.writeFileSync(path.join(fpDir, 'footprint'), `#!${process.execPath}\nrequire(${JSON.stringify(hook)});\n`, { mode: 0o755 });
  const old = { fp: process.env.DAMI_FOOTPRINT, max: process.env.DAMI_MAX_PARALLEL, hc: process.env.DAMI_HOST_CHECK };
  delete process.env.DAMI_HOST_CHECK;
  process.env.DAMI_FOOTPRINT = '1';
  process.env.DAMI_MAX_PARALLEL = '1';
  try {
    const turn = withPath(fpDir, () => withRoom(() => waitTurn(state, 'r1')));
    assert.deepEqual(turn, { lease: 'lease-won' });
    assert.equal(withState(state, (s) => s.runs.r1.phase), 'starting');
    const calls = fs.readFileSync(path.join(state, 'calls'), 'utf8');
    assert.match(calls, /--release lease-lost/);
    assert.doesNotMatch(calls, /--release lease-won/);
  } finally {
    for (const [k, v] of [['DAMI_FOOTPRINT', old.fp], ['DAMI_MAX_PARALLEL', old.max], ['DAMI_HOST_CHECK', old.hc]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(fpDir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('waitTurn releases the lease and returns null when the run is stopped during probe', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(state, (s) => {
    s.runs.r1 = { kind: 'codex', from: 'a', status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000 };
  });
  const hook = path.join(state, 'hook.js');
  fs.writeFileSync(hook, [
    "const fs = require('fs');",
    `const { withState } = require(${JSON.stringify(path.join(__dirname, '..', 'mcp', 'store'))});`,
    `const dir = ${JSON.stringify(state)};`,
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(dir + '/calls', args.join(' ') + '\\n');",
    "if (args[2] === '--release') process.exit(0);",
    "withState(dir, (s) => { s.runs.r1.status = 'stopped'; });",
    "console.log(JSON.stringify({ v: 1, decision: 'start', lease: 'lease-stopped', ttl_ms: 15000 }));",
  ].join('\n'));
  const fpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-footprint-'));
  fs.writeFileSync(path.join(fpDir, 'footprint'), `#!${process.execPath}\nrequire(${JSON.stringify(hook)});\n`, { mode: 0o755 });
  const old = { fp: process.env.DAMI_FOOTPRINT, hc: process.env.DAMI_HOST_CHECK };
  delete process.env.DAMI_HOST_CHECK;
  process.env.DAMI_FOOTPRINT = '1';
  try {
    const turn = withPath(fpDir, () => withRoom(() => waitTurn(state, 'r1')));
    assert.equal(turn, null);
    const calls = fs.readFileSync(path.join(state, 'calls'), 'utf8');
    assert.match(calls, /--release lease-stopped/);
  } finally {
    for (const [k, v] of [['DAMI_FOOTPRINT', old.fp], ['DAMI_HOST_CHECK', old.hc]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(fpDir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('workerPid and workerStart are only set for queued runs, and pid stays the agent pid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-worker-'));
  const agent = path.join(dir, 'agent.js');
  fs.writeFileSync(agent, "process.stdin.resume().on('end', () => console.log('agentPid=' + process.pid));");
  const cli = path.join(dir, 'fake-codex');
  fs.writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${agent}"\n`, { mode: 0o755 });
  for (const id of ['r1', 'r2']) {
    fs.mkdirSync(path.join(dir, 'runs', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs', id, 'prompt.md'), 'hi');
  }
  withState(dir, (s) => {
    s.runs.r1 = { kind: 'codex', mode: 'read', from: 'lead', cwd: dir, status: 'running', started: Date.now(), timeoutMinutes: 1 };
    s.runs.r2 = { kind: 'codex', mode: 'read', from: 'lead', cwd: dir, status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000, timeoutMinutes: 1 };
  });
  try {
    assert.equal(runWorker(dir, 'r1', { DAMI_CLI_CODEX: cli, DAMI_HOST_CHECK: '0' }).status, 0);
    assert.equal(runWorker(dir, 'r2', { DAMI_CLI_CODEX: cli, DAMI_HOST_CHECK: '0' }).status, 0);
    const state = withState(dir, (s) => s);
    assert.equal('workerPid' in state.runs.r1, false);
    assert.equal('workerStart' in state.runs.r1, false);
    assert.equal(typeof state.runs.r1.pid, 'number');
    assert.equal(typeof state.runs.r2.workerPid, 'number');
    if (process.platform === 'linux') assert.equal(typeof state.runs.r2.workerStart, 'string');
    assert.notEqual(state.runs.r2.pid, state.runs.r2.workerPid);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a queued worker with a dead workerPid is retired immediately without waiting 30s', () => {
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(dir, (s) => {
    s.runs.r0 = { kind: 'codex', from: 'a', status: 'running', phase: 'queued', workerPid: deadPid, submitted: Date.now() - 1000, deadline: Date.now() + 30000 };
    s.runs.r1 = { kind: 'codex', from: 'b', status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 500 };
  });
  const old = process.env.DAMI_HOST_CHECK;
  process.env.DAMI_HOST_CHECK = '0';
  try {
    const start = Date.now();
    assert.deepEqual(waitTurn(dir, 'r1'), { lease: undefined });
    assert.ok(Date.now() - start < 2000, 'retired without 30s wait');
    assert.equal(withState(dir, (s) => s.runs.r0.status), 'failed');
  } finally {
    if (old === undefined) delete process.env.DAMI_HOST_CHECK; else process.env.DAMI_HOST_CHECK = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a worker that died in starting or executing is retired by workerPid, while runs without workerPid are left alone', () => {
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  withState(dir, (s) => {
    s.runs.rDeadStart = { kind: 'codex', from: 'a', status: 'running', phase: 'starting', workerPid: deadPid, submitted: Date.now() - 5000 };
    s.runs.rDeadExec = { kind: 'codex', from: 'a', status: 'running', phase: 'executing', workerPid: deadPid, pid: deadPid, started: Date.now() - 4000 };
    s.runs.rNoWorkerPid = { kind: 'codex', from: 'a', status: 'running', pid: deadPid, started: Date.now() - 3000 };
    s.runs.rWaiter = { kind: 'codex', from: 'b', status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 500 };
  });
  const old = { hc: process.env.DAMI_HOST_CHECK, max: process.env.DAMI_MAX_PARALLEL };
  process.env.DAMI_HOST_CHECK = '0';
  process.env.DAMI_MAX_PARALLEL = '2';
  try {
    assert.deepEqual(waitTurn(dir, 'rWaiter'), { lease: undefined });
    const s = withState(dir, (st) => st);
    assert.equal(s.runs.rDeadStart.status, 'failed');
    assert.equal(s.runs.rDeadExec.status, 'failed');
    assert.equal(s.runs.rNoWorkerPid.status, 'running');
    assert.equal(s.runs.rWaiter.phase, 'starting');
  } finally {
    for (const [k, v] of [['DAMI_HOST_CHECK', old.hc], ['DAMI_MAX_PARALLEL', old.max]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run stopped between its turn and agent start does not start the agent or set executing, and releases its lease', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-worker-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'hi');
  git('add', 'f.txt');
  git('commit', '-q', '-m', 'init');

  const marker = path.join(dir, 'agent-ran');
  const cli = path.join(dir, 'fake-codex');
  fs.writeFileSync(cli, `#!/bin/sh\n/usr/bin/touch "${marker}"\n`, { mode: 0o755 });

  // Fake git wrapper that stops the run while makeWorktree runs after waitTurn
  const gitWrapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-git-'));
  const hookJs = path.join(dir, 'git-hook.js');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/git';
  fs.writeFileSync(hookJs, [
    "const { spawnSync } = require('child_process');",
    `const { withState } = require(${JSON.stringify(path.join(__dirname, '..', 'mcp', 'store'))});`,
    `if (process.argv.includes('worktree')) withState(${JSON.stringify(dir)}, (s) => { s.runs.r1.status = 'stopped'; delete s.runs.r1.phase; });`,
    `const r = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });`,
    'process.exit(r.status || 0);',
  ].join('\n'));
  fs.writeFileSync(path.join(gitWrapDir, 'git'), `#!${process.execPath}\nrequire(${JSON.stringify(hookJs)});\n`, { mode: 0o755 });

  const fpDir = footprint(`echo "$*" >> "${dir}/fp-calls"\necho '{"v":1,"decision":"start","lease":"lease-stop-mid","ttl_ms":15000}'`);
  fs.mkdirSync(path.join(dir, 'runs', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs', 'r1', 'prompt.md'), 'hi');
  withState(dir, (s) => {
    s.runs.r1 = { kind: 'codex', mode: 'read', from: 'lead', cwd: null, originalCwd: repo, isolate: true, status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000, timeoutMinutes: 1 };
  });
  try {
    const r = runWorker(dir, 'r1', {
      DAMI_CLI_CODEX: cli,
      DAMI_FOOTPRINT: '1',
      DAMI_HOST_CHECK: '',
      PATH: `${gitWrapDir}${path.delimiter}${fpDir}${path.delimiter}${process.env.PATH}`,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(marker), false);
    const run = withState(dir, (s) => s.runs.r1);
    assert.equal(run.status, 'stopped');
    assert.notEqual(run.phase, 'executing');
    assert.match(fs.readFileSync(path.join(dir, 'fp-calls'), 'utf8'), /--release lease-stop-mid/);
  } finally {
    fs.rmSync(gitWrapDir, { recursive: true, force: true });
    fs.rmSync(fpDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busyCap counts busy runs and cap in one function', () => {
  const queue = require('../mcp/queue');
  assert.equal(typeof queue.busyCap, 'function');
  const runs = {
    r1: { status: 'running', phase: 'queued' },
    r2: { status: 'running', phase: 'starting' },
    r3: { status: 'running', phase: 'executing' },
    r4: { status: 'running' },
    r5: { status: 'done' },
  };
  assert.deepEqual(queue.busyCap(runs, { DAMI_MAX_PARALLEL: '2' }), { busy: 3, cap: 2 });
  assert.deepEqual(queue.busyCap(runs, {}), { busy: 3, cap: 3 });
});

test('worker releases the lease when the agent program is not found or throws before spawn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-worker-'));
  const fpDir = footprint(`echo "$*" >> "${dir}/fp-calls"\necho '{"v":1,"decision":"start","lease":"lease-missing-bin","ttl_ms":15000}'`);
  fs.mkdirSync(path.join(dir, 'runs', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs', 'r1', 'prompt.md'), 'hi');
  withState(dir, (s) => {
    s.runs.r1 = { kind: 'opencode', mode: 'read', from: 'lead', cwd: dir, status: 'running', phase: 'queued', submitted: Date.now(), deadline: Date.now() + 30000, timeoutMinutes: 1 };
  });
  try {
    // PATH has only fpDir (no opencode binary anywhere) so which('opencode') returns null
    const r = runWorker(dir, 'r1', {
      DAMI_FOOTPRINT: '1',
      DAMI_HOST_CHECK: '',
      DAMI_CLI_OPENCODE: '',
      PATH: fpDir,
    });
    assert.equal(r.status, 0, r.stderr);
    const run = withState(dir, (s) => s.runs.r1);
    assert.equal(run.status, 'failed');
    assert.match(fs.readFileSync(path.join(dir, 'fp-calls'), 'utf8'), /--release lease-missing-bin/);
  } finally {
    fs.rmSync(fpDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function until(check) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${check}`);
    await delay(20);
  }
}

function workerGone(pid) {
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}

function queueHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-queue-'));
  const ctx = { dir, cwd: dir, me: { kind: 'claude', name: 'lead' } };
  const file = (name) => path.join(dir, name);
  const env = {
    PATH: dir + path.delimiter + process.env.PATH, DAMI_HUB_DIR: dir,
    DAMI_QUEUE: '1', DAMI_QUEUE_POLL_MS: '25', DAMI_QUEUE_MINUTES: '1',
    DAMI_CLI_CODEX: file('codex'), DAMI_MAX_PARALLEL: '1',
    DAMI_HOST_CHECK: '1', DAMI_FOOTPRINT: '1', DAMI_MIN_DISK_GB: '0',
  };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(file('footprint'), `#!/bin/sh
if [ "$3" = "--release" ]; then exit 0; fi
if [ -f "$DAMI_HUB_DIR/wait" ]; then
  echo '{"v":1,"decision":"wait","reason":"cpu","retry_ms":2000}'
else
  echo '{"v":1,"decision":"start","lease":"test","ttl_ms":15000}'
fi
`, { mode: 0o755 });
  fs.writeFileSync(file('codex'), `#!${process.execPath}
const fs = require('fs');
const { DAMI_HUB_DIR: dir, DAMI_RUN: id } = process.env;
const log = (event) => fs.appendFileSync(dir + '/events', event + ' ' + id + '\\n');
process.stdin.resume().on('end', () => {
  log('start');
  const end = Date.now() + 5000;
  const timer = setInterval(() => {
    if (fs.existsSync(dir + '/hold') && Date.now() < end) return;
    clearInterval(timer);
    log('end');
    fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], process.cwd());
  }, 50);
});
`, { mode: 0o755 });
  const run = (id, stop = false) => handlers.team_run(ctx, { id, stop });
  const record = (id) => withState(dir, (s) => s.runs[id]);
  const events = () => fs.existsSync(file('events')) ? fs.readFileSync(file('events'), 'utf8').trim().split('\n') : [];
  return {
    ctx, file, run, record, events,
    ask: (args) => handlers.team_ask(ctx, { to: 'codex', message: 'go', ...args }).id,
    inbox: () => handlers.team_inbox(ctx).messages,
    done: async (id) => {
      await until(() => run(id).status !== 'running');
      assert.equal(run(id).status, 'done', run(id).error);
    },
  };
}

test('a spawn error followed by close records one failure in the inbox', async (t) => {
  const h = queueHub(t);
  process.env.DAMI_CLI_CODEX = h.file('missing');
  const id = h.ask();
  await until(() => h.run(id).status === 'failed');
  const { workerPid } = h.record(id);
  await until(() => workerGone(workerPid));
  const messages = h.inbox();
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /ENOENT/);
});

test('a worker still delivers its result once after a long hub lock', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('hold'), '');
  // The worker's clock runs fast while the long lock is held, so that two seconds
  // span 24. At any other time it would take our own short locks for stale ones.
  fs.writeFileSync(h.file('clock.js'), `
    if (process.argv[1].endsWith('worker.js')) {
      const { statSync } = require('fs');
      const now = Date.now;
      Date.now = () => {
        const held = statSync(${JSON.stringify(h.file('held'))}, { throwIfNoEntry: false });
        return held ? now() + (now() - held.mtimeMs) * 11 : now();
      };
    }
  `);
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require="${h.file('clock.js')}"`;
  let id;
  try { id = h.ask(); } finally {
    if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options;
  }
  await until(() => h.events().includes('start ' + id));
  const lock = h.file('.lock');
  fs.mkdirSync(lock);
  try {
    const fresh = new Date(Date.now() + 60000);
    fs.utimesSync(lock, fresh, fresh);
    fs.writeFileSync(h.file('held'), '');
    fs.unlinkSync(h.file('hold'));
    await until(() => h.events().includes('end ' + id));
    await delay(2000);
  } finally {
    fs.unlinkSync(h.file('held'));
    fs.rmdirSync(lock);
  }
  await h.done(id);
  assert.equal(h.run(id).reply, fs.realpathSync(h.ctx.cwd));
  assert.equal(h.inbox().length, 1);
});

test('a live agent keeps its slot after its worker dies, then retires once', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('hold'), '');
  const first = h.ask();
  await until(() => h.events().includes('start ' + first));
  const { workerPid, pid, agentStart } = h.record(first);
  process.kill(workerPid, 'SIGKILL');
  const next = h.ask();
  await until(() => h.record(next).workerPid);
  await delay(300);
  const before = h.run(first).status;
  const phase = h.run(next).phase;
  fs.unlinkSync(h.file('hold'));
  await h.done(next);
  assert.equal(before, 'running');
  assert.equal(phase, 'queued');
  assert.deepEqual(h.events(), [`start ${first}`, `end ${first}`, `start ${next}`, `end ${next}`]);
  assert.equal(h.run(first).status, 'failed');
  if (process.platform === 'linux') assert.match(agentStart, /^\d+$/);
  assert.notEqual(workerPid, pid);
  assert.equal(h.inbox().filter((m) => m.text.startsWith(`codex run ${first} failed:`)).length, 1);
});

test('three queued agents start in submission order', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('wait'), '');
  const ids = [h.ask(), h.ask(), h.ask()];
  await until(() => h.run(ids[0]).reason === 'cpu');
  assert.deepEqual(ids.map((id) => h.run(id).phase), ['queued', 'queued', 'queued']);
  fs.unlinkSync(h.file('wait'));
  for (const id of ids) await h.done(id);
  assert.deepEqual(h.events(), ids.flatMap((id) => [`start ${id}`, `end ${id}`]));
});

test('two simultaneous team_ask calls never overlap with DAMI_MAX_PARALLEL=1', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('hold'), '');
  const { Worker } = require('node:worker_threads');
  const { once } = require('node:events');
  // Both callers reach the same barrier before entering the synchronous handler.
  const callers = [1, 2].map(() => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { handlers } = require(workerData.tools);
    parentPort.once('message', () => {
      parentPort.postMessage(handlers.team_ask(workerData.ctx, { to: 'codex', message: 'go' }).id);
    });
    parentPort.postMessage('ready');
  `, { eval: true, workerData: { tools: require.resolve('../mcp/tools'), ctx: h.ctx } }));
  await Promise.all(callers.map((c) => once(c, 'message')));
  const ids = await Promise.all(callers.map(async (c) => {
    c.postMessage('ask');
    const [id] = await once(c, 'message');
    return id;
  }));
  await until(() => ids.every((id) => h.record(id).workerPid) && h.events().length);
  const first = ids.find((id) => h.events()[0] === 'start ' + id);
  const next = ids.find((id) => id !== first);
  assert.equal(h.run(next).phase, 'queued');
  fs.unlinkSync(h.file('hold'));
  for (const id of ids) await h.done(id);
  assert.deepEqual(h.events(), [`start ${first}`, `end ${first}`, `start ${next}`, `end ${next}`]);
});

test('killing the queued head unblocks the next worker and notifies the asker once', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('wait'), '');
  const first = h.ask();
  const next = h.ask();
  await until(() => h.run(first).reason === 'cpu');
  // Keep the worker out of the critical section while killing it.
  withState(h.ctx.dir, (s) => process.kill(s.runs[first].workerPid, 'SIGKILL'));
  fs.unlinkSync(h.file('wait'));
  await h.done(next);
  assert.equal(h.run(first).status, 'failed');
  assert.deepEqual(h.events(), [`start ${next}`, `end ${next}`]);
  const messages = h.inbox().filter((m) => m.text.includes(`run ${first} `));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, h.ctx.me.name);
  assert.match(messages[0].text, /failed/);
});

test('stopping a queued run prevents its agent from starting', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('wait'), '');
  const first = h.ask();
  await until(() => h.run(first).reason === 'cpu');
  assert.equal(h.run(first, true).status, 'stopped');
  fs.unlinkSync(h.file('wait'));
  const next = h.ask();
  await h.done(next);
  const { workerPid } = h.record(first);
  await until(() => workerGone(workerPid));
  assert.deepEqual(h.events(), [`start ${next}`, `end ${next}`]);
  assert.equal(h.run(first).status, 'stopped');
});

test('the isolated worktree appears only at execution and matches prompt.md', async (t) => {
  const h = queueHub(t);
  const repo = h.file('repo');
  fs.mkdirSync(repo);
  h.ctx.cwd = repo;
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'init');
  fs.writeFileSync(h.file('wait'), '');
  fs.writeFileSync(h.file('hold'), '');
  const id = h.ask({ isolate: true });
  const tree = h.file('worktrees/' + id);
  await until(() => h.run(id).reason === 'cpu');
  assert.equal(fs.existsSync(tree), false);
  fs.unlinkSync(h.file('wait'));
  await until(() => h.events().includes('start ' + id));
  assert.ok(fs.existsSync(path.join(tree, '.git')));
  assert.ok(fs.readFileSync(h.file(`runs/${id}/prompt.md`), 'utf8').includes('Folder: ' + tree + '.'));
  fs.unlinkSync(h.file('hold'));
  await h.done(id);
  assert.equal(h.run(id).reply, fs.realpathSync(tree));
});

test('the execution timeout excludes time spent waiting for admission', async (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('wait'), '');
  fs.writeFileSync(h.file('hold'), '');
  const id = h.ask({ timeout_minutes: 1 });
  await until(() => h.run(id).reason === 'cpu');
  // Compress the stored execution budget to 600 ms after argument validation.
  withState(h.ctx.dir, (s) => { s.runs[id].timeoutMinutes = 0.01; });
  await delay(750);
  const queued = h.run(id);
  assert.equal(queued.phase, 'queued');
  assert.equal(queued.seconds, 0);
  const admitted = Date.now();
  fs.unlinkSync(h.file('wait'));
  await until(() => h.events().includes('start ' + id));
  await until(() => h.run(id).status !== 'running');
  assert.equal(h.run(id).status, 'timed-out');
  const { started, ended } = h.record(id);
  assert.ok(started >= admitted);
  assert.ok(ended - started >= 600);
});

if (process.platform === 'linux') test('a reused agent PID does not keep a dead worker busy', async (t) => {
  const h = queueHub(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  // The PID now belongs to this test process, with a different Linux start time.
  withState(h.ctx.dir, (s) => {
    s.runs.r0 = {
      kind: 'codex', from: 'lead', status: 'running', phase: 'executing',
      workerPid: dead, pid: process.pid, agentStart: '0', started: Date.now(),
    };
  });
  await h.done(h.ask());
  assert.equal(h.run('r0').status, 'failed');
});
test('a run that has not executed yet is alive until its deadline, and a stopped one is not shown as queued', () => {
  const now = Date.now();
  for (const phase of ['queued', 'starting']) {
    assert.equal(runAlive({ status: 'running', phase, submitted: now, deadline: now + 1000 }, now), true);
    assert.equal(runAlive({ status: 'running', phase, submitted: now - 3600000, deadline: now - 1800000 }, now), false);
  }
  const dir = fixture({ kind: 'codex', status: 'running', phase: 'queued', submitted: now, deadline: now + 10000 });
  assert.equal(handlers.team_run({ dir }, { id: 'r1' }).phase, 'queued');
  const stopped = handlers.team_run({ dir }, { id: 'r1', stop: true });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.phase, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('the status counts take the age of a queued run from when it was asked for', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-counts-'));
  const repo = path.join(home, 'repo');
  const old = process.env.DAMI_HUB_DIR;
  process.env.DAMI_HUB_DIR = path.join(home, 'hub');
  try {
    spawnSync('git', ['init', '-q', repo]);
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one']);
    const submitted = Date.now();
    withState(hubDir(repo), (state) => { state.runs.r1 = { status: 'running', phase: 'queued', submitted, deadline: submitted + 60000 }; });
    assert.deepEqual(teamCounts(repo), { running: 1, landed: 0, blocked: 0, oldest: submitted });
  } finally {
    if (old === undefined) delete process.env.DAMI_HUB_DIR; else process.env.DAMI_HUB_DIR = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
test('a run that could not be set up does not stay in the queue', (t) => {
  const h = queueHub(t);
  fs.writeFileSync(h.file('runs'), 'in the way of the folder');
  assert.throws(() => h.ask());
  const runs = withState(h.ctx.dir, (state) => Object.values(state.runs));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.ok(runs[0].error && runs[0].ended);
});
test('runs asked for in the same millisecond have their own positions', () => {
  const now = Date.now();
  const waiting = { kind: 'codex', status: 'running', phase: 'queued', submitted: now, deadline: now + 10000 };
  const dir = fixture({ ...waiting });
  withState(dir, (state) => { state.runs.r2 = { ...waiting }; state.runs.r3 = { ...waiting, submitted: now - 1 }; });
  assert.deepEqual(['r1', 'r2', 'r3'].map((id) => handlers.team_run({ dir }, { id }).position), [2, 3, 1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a worker the system refuses to start fails its run', async (t) => {
  const h = queueHub(t);
  const node = process.execPath;
  let id;
  process.execPath = h.file('no-such-node');
  try { id = h.ask(); } finally { process.execPath = node; }
  await until(() => h.record(id).status === 'failed');
  assert.match(h.record(id).error, /ENOENT/);
  assert.match(h.inbox()[0].text, /codex run r\d+ failed:[^]*ENOENT/);
});
test('without the queue too, and its unused worktree goes', async (t) => {
  const h = queueHub(t);
  const { execFileSync } = require('node:child_process');
  const git = (...args) => execFileSync('git', ['-C', h.ctx.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  process.env.DAMI_QUEUE = '';
  process.env.DAMI_HOST_CHECK = '0';
  const node = process.execPath;
  let id;
  process.execPath = h.file('no-such-node');
  try { id = h.ask({ isolate: true }); } finally { process.execPath = node; }
  assert.equal(git('worktree', 'list').trim().split('\n').length, 2);
  await until(() => h.record(id).status === 'failed');
  await until(() => git('worktree', 'list').trim().split('\n').length === 1);
  assert.equal(git('branch', '--list', 'dami/*').trim(), '');
});
test('DAMI_HOST_CHECK=0 also skips the disk check of the queue', (t) => {
  const h = queueHub(t);
  process.env.DAMI_MIN_DISK_GB = '1e9';
  assert.throws(() => h.ask(), /disk low/);
  process.env.DAMI_HOST_CHECK = '0';
  h.run(h.ask(), true);
});
test('a run stopped while its worktree is made leaves no worktree behind', async (t) => {
  const h = queueHub(t);
  const { execFileSync } = require('node:child_process');
  const git = (...args) => execFileSync('git', ['-C', h.ctx.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  // Slow only for the worker's own `worktree add`.
  fs.writeFileSync(h.file('git'), `#!/bin/sh
"${real}" "$@" || exit
case "$*" in *"worktree add"*) : > "${h.file('made')}"; n=0
  while [ ! -f "${h.file('go')}" ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done;; esac
`, { mode: 0o755 });
  const id = h.ask({ isolate: true });
  await until(() => fs.existsSync(h.file('made')));
  h.run(id, true);
  fs.writeFileSync(h.file('go'), '');
  const { workerPid } = h.record(id);
  await until(() => workerGone(workerPid));
  assert.equal(h.record(id).status, 'stopped');
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1);
  assert.equal(git('branch', '--list', 'dami/*').trim(), '');
  assert.deepEqual(h.events(), []);
});
test('an agent that cannot start leaves no worktree behind', async (t) => {
  const h = queueHub(t);
  const { execFileSync } = require('node:child_process');
  const git = (...args) => execFileSync('git', ['-C', h.ctx.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  fs.writeFileSync(h.file('codex'), '#!/no/such/interpreter\n', { mode: 0o755 });
  const id = h.ask({ isolate: true });
  await until(() => h.run(id).status === 'failed');
  await until(() => git('worktree', 'list').trim().split('\n').length === 1);
  assert.equal(git('branch', '--list', 'dami/*').trim(), '');
});
