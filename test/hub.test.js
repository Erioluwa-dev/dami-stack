// Drives the real server over stdio, the way a client does. team_ask starts a
// stand-in agent CLI, so the whole path runs without calling a model.
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const SERVER = path.join(__dirname, '..', 'bin', 'dami-mcp.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dami-hub-'));
const fakeAgent = path.join(tmp, 'fake-agent.js');
const fakeCli = path.join(tmp, process.platform === 'win32' ? 'fake-agent.cmd' : 'fake-agent');
fs.writeFileSync(fakeAgent, `
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (input.includes('please crash')) { console.error('boom'); process.exit(3); }
  if (input.includes('please hang')) { setTimeout(() => {}, 60000); return; }
  if (input.includes('show env')) { console.log('env: ' + [process.env.OMP_THREAD_LIMIT, process.env.MAKEFLAGS].join(' ')); return; }
  if (input.includes('show args')) { console.log('args: ' + process.argv.slice(2).join(' ')); return; }
  console.log('fake reply to: ' + input.split('\\n').pop());
});`);
fs.writeFileSync(fakeCli, process.platform === 'win32' ? `@node "${fakeAgent}" %*\r\n` : `#!/bin/sh\nexec node "${fakeAgent}" "$@"\n`);
if (process.platform !== 'win32') fs.chmodSync(fakeCli, 0o755);

function connect(clientName, cwd = tmp, extraEnv = {}, prefix = []) {
  const child = spawn(process.execPath, [...prefix, SERVER], {
    env: {
      ...process.env, DAMI_HUB_DIR: path.join(tmp, 'hub'), DAMI_HUB_CWD: cwd, DAMI_AGENT: '', DAMI_CLI_CODEX: fakeCli,
      DAMI_HOSTS_FILE: path.join(tmp, 'hosts.json'), DAMI_HOST_CHECK: '0', ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)(message);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const callText = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result.content[0].text;
  // The JSON is the first line. A started team_ask adds a Wake line after it.
  const call = async (name, args = {}) => {
    const { result } = await request('tools/call', { name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text.split('\n')[0]);
  };
  const ready = request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: clientName } });
  return { call, callText, request, ready, close: () => child.stdin.end() };
}

// A stopped worker lets go of the folder within a couple of seconds.
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }));

test('a client joins and receives the routing map', async () => {
  const a = connect('codex-mcp-client');
  const { result } = await a.ready;
  assert.strictEqual(result.serverInfo.name, 'dami');
  assert.match(result.instructions, /# dami stack/);
  assert.strictEqual((await a.request('tools/list')).result.tools.length, 10);
  a.close();
});

test('a Claude Code hub run gets the short worker card, not the routing map', async () => {
  const a = connect('claude-code', tmp, { DAMI_RUN: 'r9' });
  const { result } = await a.ready;
  assert.doesNotMatch(result.instructions, /## Routes/);
  assert.match(result.instructions, /For an agent a lead started\./);
  a.close();
});

test('a Claude Code lead gets neither the worker card nor the map', async () => {
  const a = connect('claude-code', tmp, { DAMI_RUN: '' });
  const { result } = await a.ready;
  assert.doesNotMatch(result.instructions, /worker card|Never ask a person/);
  assert.doesNotMatch(result.instructions, /## Routes/);
  assert.match(result.instructions, /dami hub/);
  a.close();
});

test('team_ask lets a team the user asked for start, and a denied step never stops a run', () => {
  const { askPrompt, definitions } = require('../mcp/tools');
  const ask = definitions.find((d) => d.name === 'team_ask');
  assert.match(ask.description, /unless the user asked for a team or prefs grant G6/);
  const prompt = askPrompt({ name: 'lead' }, { mode: 'write', cwd: '/w' }, 'hi');
  assert.match(prompt, /a tool or safety check denies it, skip that step without retrying it another way/);
  assert.match(prompt, /Never stop the whole run/);
});

test('vibe runs default to DeepSeek V4.1 Flash, approve all in write mode and only read tools in read mode', () => {
  const { command, VIBE_MODEL } = require('../mcp/agents');
  const saved = process.env.DAMI_VIBE_MODEL;
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  try {
    delete process.env.DAMI_VIBE_MODEL;
    const write = command({ kind: 'vibe', mode: 'write', cwd: '/w' }).args;
    assert.strictEqual(VIBE_MODEL, 'deepseek-v4-1-flash-1017');
    assert.strictEqual(after(write, '--model'), VIBE_MODEL);
    assert.strictEqual(after(write, '--workdir'), '/w');
    assert.ok(write.includes('--auto-approve') && write.includes('--trust'));
    assert.ok(!write.includes('--enabled-tools') && !write.includes('--thinking'));
    assert.deepStrictEqual(command({ kind: 'vibe', mode: 'write', cwd: '/w' }).env, { VIBE_INCLUDE_COMMIT_SIGNATURE: 'false' });
    // The prompt goes on stdin, so -p takes no value.
    assert.ok(write[write.indexOf('-p') + 1].startsWith('--'));
    const read = command({ kind: 'vibe', mode: 'read', cwd: '/w', effort: 'high' }).args;
    assert.ok(!read.includes('--auto-approve'));
    const enabled = read.filter((a, i) => read[i - 1] === '--enabled-tools');
    assert.deepStrictEqual(enabled, ['read_file', 'grep', 'web_fetch', 'web_search']);
    assert.strictEqual(after(read, '--thinking'), 'high');
    assert.strictEqual(after(command({ kind: 'vibe', mode: 'read', cwd: '/w', model: 'devstral-2' }).args, '--model'), 'devstral-2');
    process.env.DAMI_VIBE_MODEL = 'mistral-medium-3';
    assert.strictEqual(after(command({ kind: 'vibe', mode: 'read', cwd: '/w' }).args, '--model'), 'mistral-medium-3');
  } finally {
    if (saved === undefined) delete process.env.DAMI_VIBE_MODEL; else process.env.DAMI_VIBE_MODEL = saved;
  }
});

test('agy runs take the prompt on stdin, and per-run rules hold them to their mode', () => {
  const { AGY_MODEL, command } = require('../mcp/agents');
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  const saved = process.env.DAMI_AGY_MODEL;
  try {
    delete process.env.DAMI_AGY_MODEL;
    const read = command({ kind: 'agy', mode: 'read', cwd: '/w', effort: 'high' }).args;
    // -p takes a value, so with the prompt on stdin it must be left out.
    assert.ok(!read.some((a) => /^(-p|--print|--prompt|--dangerously-skip-permissions)$/.test(a)));
    assert.strictEqual(after(read, '--model'), AGY_MODEL);
    assert.strictEqual(after(read, '--effort'), 'high');
    const readRules = JSON.parse(after(read, '--settings')).permissions;
    assert.ok(readRules.deny.includes('write_file(*)') && readRules.deny.includes('command(git commit)'));
    assert.ok(!readRules.allow.includes('command(node)') && !readRules.allow.includes('command(git)'));
    const writeRules = JSON.parse(after(command({ kind: 'agy', mode: 'write', cwd: '/w' }).args, '--settings')).permissions;
    assert.ok(writeRules.allow.includes('command(git)') && writeRules.deny.includes('command(git push)'));
    assert.ok(!writeRules.allow.includes('command(*)'));
    // Its own folder and no other: agy refuses edits in a hub worktree without this.
    assert.deepStrictEqual(writeRules.allow.filter((r) => r.startsWith('write_file')), ['write_file(/w)']);
    assert.ok(!readRules.allow.some((r) => r.startsWith('write_file')));
    process.env.DAMI_AGY_MODEL = 'gemini-4-neon';
    assert.strictEqual(after(command({ kind: 'agy', mode: 'read' }).args, '--model'), 'gemini-4-neon');
    assert.strictEqual(after(command({ kind: 'agy', mode: 'read', model: 'claude-sonnet-5-5' }).args, '--model'), 'claude-sonnet-5-5');
  } finally {
    if (saved === undefined) delete process.env.DAMI_AGY_MODEL; else process.env.DAMI_AGY_MODEL = saved;
  }
});

test('agy runs force file token storage on headless Linux without overriding desktop or explicit env', () => {
  const { agyEnv } = require('../mcp/agents');
  assert.deepStrictEqual(agyEnv({}, 'linux'), { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
  assert.strictEqual(agyEnv({ DISPLAY: ':0' }, 'linux'), undefined);
  assert.strictEqual(agyEnv({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), undefined);
  assert.strictEqual(agyEnv({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' }, 'linux'), undefined);
  assert.strictEqual(agyEnv({}, 'darwin'), undefined);
});

test('an agy run that a denied tool ended with exit 0 is failed, not done', async () => {
  const cli = (name, result) => {
    const js = path.join(tmp, `${name}.js`);
    fs.writeFileSync(js, `process.stdin.resume().on('end', () => console.log(${JSON.stringify(JSON.stringify(result))}));`);
    if (process.platform === 'win32') { fs.writeFileSync(path.join(tmp, `${name}.cmd`), `@node "${js}" %*\r\n`); return path.join(tmp, `${name}.cmd`); }
    fs.writeFileSync(path.join(tmp, name), `#!/bin/sh\nexec node "${js}"\n`, { mode: 0o755 });
    return path.join(tmp, name);
  };
  const finished = async (bin) => {
    const a = connect('antigravity-client', tmp, { DAMI_CLI_AGY: bin });
    await a.ready;
    assert.ok((await a.call('team_roster')).agents.some((x) => x.kind === 'agy'));
    const { id } = await a.call('team_ask', { to: 'agy', message: 'hi' });
    let run;
    for (let i = 0; i < 50; i += 1) {
      run = await a.call('team_run', { id });
      if (run.status !== 'running') break;
      await new Promise((r) => { setTimeout(r, 100); });
    }
    a.close();
    return run;
  };
  const good = await finished(cli('agy-good', { status: 'SUCCESS', response: 'papaya\n' }));
  assert.strictEqual(good.status, 'done');
  assert.strictEqual(good.reply, 'papaya');
  const denied = await finished(cli('agy-denied', { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] }));
  assert.strictEqual(denied.status, 'failed');
  assert.match(denied.error, /no allow rule \(command\)/);
});

test('claude write runs allow git and tests up front, and bypass prompts only isolated under autopilot', () => {
  const { command } = require('../mcp/agents');
  const saved = { auto: process.env.DAMI_AUTOPILOT, mode: process.env.DAMI_CLAUDE_PERMISSION_MODE, home: process.env.HOME };
  process.env.HOME = path.join(tmp, 'no-prefs-home');
  const mode = (args) => args[args.indexOf('--permission-mode') + 1];
  try {
    delete process.env.DAMI_AUTOPILOT;
    delete process.env.DAMI_CLAUDE_PERMISSION_MODE;
    const plain = command({ kind: 'claude', mode: 'write', asRoot: false }).args;
    assert.ok(plain.includes('--allowedTools'));
    assert.strictEqual(mode(plain), 'acceptEdits');
    assert.match(plain[plain.indexOf('--allowedTools') + 1], /Bash\(git commit:\*\)/);
    assert.match(plain[plain.indexOf('--allowedTools') + 1], /Bash\(gh pr comment:\*\)/);
    // Read runs get web and read-only shell tools, never the edit tools.
    const read = command({ kind: 'claude', mode: 'read' }).args;
    assert.strictEqual(mode(read), 'dontAsk');
    const readTools = read[read.indexOf('--allowedTools') + 1].split(',');
    for (const tool of ['WebFetch', 'WebSearch', 'Bash(gh issue view:*)', 'Bash(curl:*)']) assert.ok(readTools.includes(tool), tool);
    for (const tool of ['Edit', 'Write', 'Bash(git commit:*)']) assert.ok(!readTools.includes(tool), tool);
    assert.match(read[read.indexOf('--disallowedTools') + 1], /\bEdit\b.*\bWrite\b/);
    assert.strictEqual(mode(command({ kind: 'claude', mode: 'read', permissionMode: 'plan' }).args), 'plan');
    assert.match(plain[plain.indexOf('--allowedTools') + 1], /\bWebFetch\b.*\bWebSearch\b/);
    const root = command({ kind: 'claude', mode: 'write', host: 'vps', asRoot: true }).args;
    assert.strictEqual(mode(root), 'auto');
    assert.ok(root.includes('--allowedTools'));
    process.env.DAMI_CLAUDE_PERMISSION_MODE = 'auto';
    assert.strictEqual(mode(command({ kind: 'claude', mode: 'write', asRoot: false }).args), 'auto');
    delete process.env.DAMI_CLAUDE_PERMISSION_MODE;
    process.env.DAMI_AUTOPILOT = '1';
    assert.ok(command({ kind: 'claude', mode: 'write', isolate: true, asRoot: false }).args.includes('bypassPermissions'));
    assert.ok(command({ kind: 'claude', mode: 'write', branch: 'dami/r3', asRoot: false }).args.includes('bypassPermissions'));
    assert.ok(!command({ kind: 'claude', mode: 'write', asRoot: false }).args.includes('bypassPermissions'));
    assert.strictEqual(mode(command({ kind: 'claude', mode: 'write', isolate: true, asRoot: true }).args), 'auto');
  } finally {
    for (const [key, name] of [['auto', 'DAMI_AUTOPILOT'], ['mode', 'DAMI_CLAUDE_PERMISSION_MODE'], ['home', 'HOME']]) {
      if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key];
    }
  }
});

test('only autopilot prefs bypass prompts; a G6 unattended grant keeps acceptEdits', () => {
  const { command } = require('../mcp/agents');
  const saved = { auto: process.env.DAMI_AUTOPILOT, mode: process.env.DAMI_CLAUDE_PERMISSION_MODE, home: process.env.HOME };
  const home = path.join(tmp, 'prefs-home');
  fs.mkdirSync(path.join(home, '.dami'), { recursive: true });
  try {
    delete process.env.DAMI_AUTOPILOT;
    delete process.env.DAMI_CLAUDE_PERMISSION_MODE;
    process.env.HOME = home;
    for (const grant of ['ok: run agents, workers and workflows unattended\n', 'ok: G6 run agents unattended\n']) {
      fs.writeFileSync(path.join(home, '.dami', 'prefs.md'), grant);
      const g6 = command({ kind: 'claude', mode: 'write', branch: 'dami/r4', asRoot: false }).args;
      assert.ok(g6.includes('acceptEdits') && g6.includes('--allowedTools'), grant);
    }
    for (const pref of ['autopilot: on\n', 'asks: never\n']) {
      fs.writeFileSync(path.join(home, '.dami', 'prefs.md'), pref);
      assert.ok(command({ kind: 'claude', mode: 'write', branch: 'dami/r4', asRoot: false }).args.includes('bypassPermissions'), pref);
    }
    const shared = command({ kind: 'claude', mode: 'write', asRoot: false }).args;
    assert.ok(shared.includes('acceptEdits') && shared.includes('--allowedTools'));
    fs.writeFileSync(path.join(home, '.dami', 'prefs.md'), 'ok: G1 push + open/ready PR on agent/* branches\n');
    const isolated = command({ kind: 'claude', mode: 'write', branch: 'dami/r4', asRoot: false }).args;
    assert.ok(isolated.includes('acceptEdits') && isolated.includes('--allowedTools'));
  } finally {
    for (const [key, name] of [['auto', 'DAMI_AUTOPILOT'], ['mode', 'DAMI_CLAUDE_PERMISSION_MODE'], ['home', 'HOME']]) {
      if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key];
    }
  }
});

test('team_ask refuses a local run on a busy host, and DAMI_MAX_PARALLEL lowers the cap', () => {
  const { admit } = require('../mcp/tools');
  const idle = { freeMb: 4000, load: 0.5, cpus: 4 };
  assert.doesNotThrow(() => admit(0, idle, {}));
  assert.throws(() => admit(0, { ...idle, freeMb: 500 }, {}), /Host busy: 500 MB free/);
  assert.throws(() => admit(0, { ...idle, load: 6.5 }, {}), /Host busy: .*load 6\.5/);
  assert.doesNotThrow(() => admit(0, { ...idle, freeMb: 500 }, { DAMI_HOST_CHECK: '0' }));
  assert.throws(() => admit(1, idle, { DAMI_MAX_PARALLEL: '1' }), /1 runs are active/);
  assert.throws(() => admit(3, idle, { DAMI_MAX_PARALLEL: '8' }), /3 runs are active/);
});

test('team_ask refuses a local run when /tmp is short of disk', () => {
  const { admit } = require('../mcp/tools');
  const idle = { freeMb: 4000, load: 0.5, cpus: 4 };
  assert.doesNotThrow(() => admit(0, idle, {}));
  assert.doesNotThrow(() => admit(0, { ...idle, diskGb: 50 }, {}));
  assert.throws(() => admit(0, { ...idle, diskGb: 2 }, {}), /Host disk low: 2\.0 GB free/);
  assert.doesNotThrow(() => admit(0, { ...idle, diskGb: 2 }, { DAMI_HOST_CHECK: '0' }));
  assert.doesNotThrow(() => admit(0, { ...idle, diskGb: 2 }, { DAMI_MIN_DISK_GB: '1' }));
  assert.doesNotThrow(() => admit(0, { freeMb: Infinity, load: 0, cpus: 1 }));
});

test('hub runs share one cargo target and zig cache unless the caller chose', () => {
  const { threadLimits } = require('../mcp/agents');
  const env = threadLimits({});
  assert.strictEqual(env.CARGO_TARGET_DIR, path.join(os.homedir(), '.cache', 'dami', 'cargo-target'));
  assert.strictEqual(env.ZIG_GLOBAL_CACHE_DIR, path.join(os.homedir(), '.cache', 'dami', 'zig'));
  assert.strictEqual(threadLimits({ CARGO_TARGET_DIR: '/x/target' }).CARGO_TARGET_DIR, '/x/target');
});

test('a hub run starts with thread limits unless they are already set', async () => {
  delete process.env.OMP_THREAD_LIMIT;
  const a = connect('claude-code', tmp, { MAKEFLAGS: '-j8' });
  await a.ready;
  const run = await a.call('team_ask', { to: 'codex', message: 'show env', wait_seconds: 20 });
  assert.match(run.reply, /^env: 1 -j8$/m);
  a.close();
});

test('the session hook prints the map and prefs, and nothing inside a hub run', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const hook = path.join(__dirname, '..', 'bin', 'session-context.js');
  const run = (env) => spawnSync(process.execPath, [hook], { env: { ...process.env, HOME: home, USERPROFILE: home, DAMI_RUN: '', ...env }, encoding: 'utf8' });
  assert.match(run({}).stdout, /## Routes/);
  assert.doesNotMatch(run({}).stdout, /standing preferences/);
  fs.mkdirSync(path.join(home, '.dami'));
  fs.writeFileSync(path.join(home, '.dami', 'prefs.md'), `show: share <file>\n${'x'.repeat(3000)}`);
  const withPrefs = run({}).stdout;
  assert.match(withPrefs, /## Your standing preferences\nshow: share <file>/);
  assert.ok(withPrefs.split('## Your standing preferences')[1].length < 1600);
  const inRun = run({ DAMI_RUN: 'r1' });
  assert.strictEqual(inRun.stdout, '');
  assert.strictEqual(inRun.status, 0);
});

test('the status line shows team progress from the hub state', () => {
  const hubBase = path.join(tmp, 'status-hub');
  const repo = path.join(__dirname, '..');
  const git = spawnSync('git', ['-C', repo, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' });
  const root = git.stdout.trim().split(/\r?\n/).sort()[0];
  if (!root) return;
  fs.mkdirSync(path.join(hubBase, root.slice(0, 7)), { recursive: true });
  fs.writeFileSync(path.join(hubBase, root.slice(0, 7), 'state.json'), JSON.stringify({
    runs: { r1: { status: 'running', started: Date.now() - 5 * 60000 } }, tasks: [{ status: 'done' }, { status: 'blocked' }],
  }));
  const line = spawnSync(process.execPath, [path.join(repo, 'bin', 'statusline.js')], {
    input: JSON.stringify({ cwd: repo }), env: { ...process.env, DAMI_HUB_DIR: hubBase }, encoding: 'utf8',
  }).stdout;
  assert.match(line, /1 running \(oldest 5m\), 1 landed, 1 blocked/);
});

test('two agents exchange messages, and each reads a message once', async () => {
  const a = connect('claude-code');
  const b = connect('codex-mcp-client');
  await Promise.all([a.ready, b.ready]);

  await a.call('team_send', { to: 'codex', text: 'can you check auth?' });
  const first = await b.call('team_inbox');
  assert.strictEqual(first.messages.length, 1);
  assert.strictEqual(first.messages[0].text, 'can you check auth?');
  assert.match(first.messages[0].from, /^claude-/);
  assert.strictEqual((await b.call('team_inbox')).messages.length, 0);
  assert.strictEqual((await a.call('team_inbox')).messages.length, 0);

  const roster = await a.call('team_roster');
  assert.ok(roster.agents.some((x) => x.kind === 'codex'));
  a.close();
  b.close();
});

test('team_send refuses an unknown name and delivers by name to that agent only', async () => {
  const a = connect('claude-code');
  const b = connect('codex-mcp-client');
  const c = connect('opencode');
  try {
    await Promise.all([a.ready, b.ready, c.ready]);
    await b.call('team_send', { to: 'opencode', text: 'from b' });
    const bFull = (await c.call('team_inbox')).messages.find((m) => m.text === 'from b').from;
    const names = (await a.call('team_roster')).agents.map((x) => x.name);
    const bad = await a.call('team_send', { to: 'nosuchagent', text: 'hello' });
    assert.match(bad.error, /No agent nosuchagent/);
    assert.ok(names.every((n) => bad.error.includes(n)));
    assert.ok((await a.call('team_send', { to: bFull, text: 'just b' })).sent);
    assert.ok((await a.call('team_send', { to: 'all', text: 'everyone' })).sent);
    const forB = (await b.call('team_inbox')).messages.map((m) => m.text);
    assert.ok(forB.includes('just b') && forB.includes('everyone'));
    const forC = (await c.call('team_inbox')).messages.map((m) => m.text);
    assert.ok(forC.includes('everyone') && !forC.includes('just b'));
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('team_ask starts an agent and returns its reply, and to the inbox as well', async () => {
  const a = connect('claude-code');
  await a.ready;
  const run = await a.call('team_ask', { to: 'codex', message: 'what is 2 + 2?', wait_seconds: 20 });
  assert.strictEqual(run.status, 'done');
  assert.match(run.reply, /fake reply to: what is 2 \+ 2\?/);
  const { messages } = await a.call('team_inbox');
  assert.ok(messages.some((m) => m.from === 'hub' && m.text.includes('fake reply')));
  a.close();
});

test('team_ask passes the model and effort it is given, and refuses odd ones', async () => {
  const a = connect('claude-code');
  await a.ready;
  const run = await a.call('team_ask', { to: 'codex', message: 'show args', model: 'gpt-5-mini', effort: 'low', wait_seconds: 20 });
  assert.match(run.reply, /-m gpt-5-mini -c model_reasoning_effort=low -$/m);
  assert.match((await a.call('team_ask', { to: 'codex', message: 'x', model: 'a; rm -rf /' })).error, /model holds/);
  assert.match((await a.call('team_ask', { to: 'opencode', message: 'x', effort: 'high' })).error, /no effort/);
  a.close();
});

test('team_run can wait for a run that is still going', async () => {
  const a = connect('claude-code');
  await a.ready;
  const text = await a.callText('team_ask', { to: 'codex', message: 'slow but fine' });
  const started = JSON.parse(text.split('\n')[0]);
  assert.strictEqual(started.status, 'running');
  assert.ok(text.includes('Wake: node '), text);
  assert.ok(text.includes(`damistack.js" wait ${started.id} --hub "`), text);
  assert.match(started.id, /^r\d+$/);
  const finished = await a.call('team_run', { id: started.id, wait_seconds: 20 });
  assert.strictEqual(finished.status, 'done');
  assert.match(finished.reply, /slow but fine/);
  a.close();
});

test('a crashing agent reports failure with its error', async () => {
  const a = connect('claude-code');
  await a.ready;
  const run = await a.call('team_ask', { to: 'codex', message: 'please crash', wait_seconds: 20 });
  assert.strictEqual(run.status, 'failed');
  assert.match(run.error, /boom/);
  a.close();
});

test('a run can be stopped, and active runs are capped', async () => {
  const a = connect('claude-code');
  await a.ready;
  const runs = [];
  for (let i = 0; i < 3; i += 1) runs.push(await a.call('team_ask', { to: 'codex', message: 'please hang' }));
  const refused = await a.call('team_ask', { to: 'codex', message: 'one too many' });
  assert.match(refused.error, /3 runs are active/);
  for (const r of runs) assert.strictEqual((await a.call('team_run', { id: r.id, stop: true })).status, 'stopped');
  a.close();
});

// Vibe starts the hub with none of its own env, while the vibe process keeps DAMI_RUN.
const stripper = path.join(tmp, 'strip-env.js');
fs.writeFileSync(stripper, `const env = { ...process.env }; delete env.DAMI_RUN; delete env.DAMI_AGENT;
const c = require('child_process').spawn(process.execPath, process.argv.slice(2), { env, stdio: 'inherit' });
c.on('exit', (code) => process.exit(code || 0));`);

test('a vibe client, which passes no env, is told by DAMI_KIND and named for its run', async () => {
  const a = connect('claude-code', tmp, { DAMI_CLI_VIBE: fakeCli });
  await a.ready;
  const r1 = await a.call('team_ask', { to: 'vibe', message: 'please hang' });
  const r2 = await a.call('team_ask', { to: 'vibe', message: 'please hang' });
  // Vibe calls itself "mcp" [observed]; two runs share one folder.
  const v1 = connect('mcp', tmp, { DAMI_KIND: 'vibe', DAMI_RUN: r1.id }, [stripper]);
  const v2 = connect('mcp', tmp, { DAMI_KIND: 'vibe', DAMI_RUN: r2.id }, [stripper]);
  for (const v of [v1, v2]) assert.match((await v.ready).result.instructions, /For an agent a lead started\./);
  const names = (await a.call('team_roster')).agents.filter((x) => x.kind === 'vibe').map((x) => x.name).sort();
  if (process.platform === 'linux') assert.deepStrictEqual(names, [`vibe-${r1.id}`, `vibe-${r2.id}`].sort());
  // A person's own vibe session in the same folder, while runs are live, stays a lead.
  const lead = connect('mcp', tmp, { DAMI_KIND: 'vibe', DAMI_RUN: '' });
  if (process.platform === 'linux') assert.doesNotMatch((await lead.ready).result.instructions, /For an agent a lead started\./);
  for (const r of [r1, r2]) assert.strictEqual((await a.call('team_run', { id: r.id, stop: true })).status, 'stopped');
  for (const c of [a, v1, v2, lead]) c.close();
});

test('an unknown or missing agent kind is refused', async () => {
  const a = connect('claude-code');
  await a.ready;
  assert.match((await a.call('team_ask', { to: 'gemini', message: 'x' })).error, /must be one of/);
  a.close();
});

test('a task waits for its blockers, and only one agent can claim it', async () => {
  const a = connect('claude-code');
  const b = connect('opencode');
  await Promise.all([a.ready, b.ready]);
  const first = await a.call('board', { action: 'add', title: 'schema' });
  const second = await a.call('board', { action: 'add', title: 'api', needs: [first.id] });

  assert.match((await b.call('board', { action: 'claim', id: second.id })).error, /waiting on/);
  assert.strictEqual((await b.call('board', { action: 'claim', id: first.id })).status, 'claimed');
  assert.match((await a.call('board', { action: 'claim', id: first.id })).error, /held by opencode/);
  await b.call('board', { action: 'update', id: first.id, status: 'done' });
  assert.strictEqual((await b.call('board', { action: 'claim', id: second.id })).status, 'claimed');
  a.close();
  b.close();
});

test('leases block overlapping paths until released', async () => {
  const a = connect('claude-code');
  const b = connect('codex-mcp-client');
  await Promise.all([a.ready, b.ready]);
  await a.call('lease', { action: 'acquire', paths: ['src/auth/**'] });
  assert.match((await b.call('lease', { action: 'acquire', paths: ['src/auth/login.js'] })).error, /held by claude/);
  await a.call('lease', { action: 'release' });
  assert.ok(!(await b.call('lease', { action: 'acquire', paths: ['src/auth/login.js'] })).error);
  await b.call('lease', { action: 'release' });
  a.close();
  b.close();
});

test('notes are found by the file they are pinned to', async () => {
  const a = connect('claude-code');
  await a.ready;
  await a.call('note', { action: 'add', text: 'this retry hides a race', paths: ['src/queue.js'] });
  assert.strictEqual((await a.call('note', { action: 'list', path: 'src/queue.js' })).notes.length, 1);
  assert.strictEqual((await a.call('note', { action: 'list', path: 'src/other.js' })).notes.length, 0);
  a.close();
});

test('skills are listed and read, and cannot escape their folder', async () => {
  const a = connect('codex-mcp-client');
  await a.ready;
  assert.strictEqual((await a.call('skills')).skills.length, 22);
  assert.match((await a.call('skills', { name: 'finish-line' })).text, /# Finish line/i);
  assert.match((await a.call('skills', { name: 'finish-line', file: '../../../package.json' })).error, /outside the skill/);
  a.close();
});

test('commands are prompts for other clients, and not for Claude Code', async () => {
  const codex = connect('codex-mcp-client');
  const claude = connect('claude-code');
  await Promise.all([codex.ready, claude.ready]);
  const commands = fs.readdirSync(path.join(__dirname, '..', 'commands')).filter((f) => f.endsWith('.md')).length;
  assert.strictEqual((await codex.request('prompts/list')).result.prompts.length, commands);
  assert.strictEqual((await claude.request('prompts/list')).result.prompts.length, 0);
  const prompt = await codex.request('prompts/get', { name: 'fix', arguments: { focus: 'the flaky export' } });
  assert.match(prompt.result.messages[0].content.text, /the flaky export/);
  codex.close();
  claude.close();
});

// A stand-in for ssh: runs the remote command in bash with HOME set to a folder that plays
// the remote machine, and a stand-in claude there. Code really travels with git both ways.
function bashPath() {
  if (process.platform !== 'win32') return '/bin/bash';
  const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  const file = r.status === 0 && path.resolve(r.stdout.trim(), '../../..', 'bin', 'bash.exe');
  return file && fs.existsSync(file) ? file : null;
}

// Only git and the basic tools, so the remote side finds no agent CLIs of this machine.
function barePath() {
  if (process.platform !== 'win32') return '/usr/bin:/bin';
  const gitRoot = path.resolve(path.dirname(bashPath()), '..');
  return [path.join(gitRoot, 'usr', 'bin'), path.join(gitRoot, 'cmd')].join(';');
}

test('team_ask runs on a remote host: code goes up, and a write run comes back as a branch', { skip: !bashPath() && 'no bash' }, async (t) => {
  const remoteHome = path.join(tmp, 'remote-home');
  fs.mkdirSync(path.join(remoteHome, '.local', 'bin'), { recursive: true });
  const remoteClaude = path.join(remoteHome, '.local', 'bin', 'claude');
  fs.writeFileSync(remoteClaude, '#!/bin/sh\ninput=$(cat)\ncase "$input" in *"write a file"*) echo hi > remote.txt;; esac\necho "remote reply, sees local.txt: $(cat local.txt)"\n');
  fs.chmodSync(remoteClaude, 0o755);
  const fakeSsh = path.join(tmp, 'fake-ssh.js');
  fs.writeFileSync(fakeSsh, `
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
let i = 0;
while (args[i] && args[i].startsWith('-')) i += args[i] === '-T' ? 1 : 2;
const r = spawnSync(${JSON.stringify(bashPath())}, ['-c', args.slice(i + 1).join(' ')], {
  stdio: 'inherit', cwd: ${JSON.stringify(remoteHome)},
  env: { ...process.env, HOME: ${JSON.stringify(remoteHome)}, PATH: ${JSON.stringify(barePath())} },
});
process.exit(r.status === null ? 1 : r.status);`);

  const repo = path.join(tmp, 'local-repo');
  fs.mkdirSync(repo);
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(repo, 'local.txt'), 'not committed yet');

  const a = connect('claude-code', repo, { DAMI_SSH: fakeSsh });
  t.after(() => a.close());
  await a.ready;
  const added = await a.call('team_host', { action: 'add', name: 'box', ssh: 'box' });
  assert.deepStrictEqual(added.kinds, ['claude'], added.error);

  const read = await a.call('team_ask', { to: 'claude', host: 'box', message: 'look around', wait_seconds: 40 });
  assert.strictEqual(read.status, 'done', read.error);
  assert.match(read.reply, /sees local.txt: not committed yet/);
  assert.strictEqual(read.branch, null);

  const write = await a.call('team_ask', { to: 'claude', host: 'box', mode: 'write', message: 'write a file', wait_seconds: 40 });
  assert.strictEqual(write.status, 'done', write.error);
  assert.strictEqual(write.commits, 1);
  assert.strictEqual(git('show', `${write.branch}:remote.txt`).stdout.trim(), 'hi');
  assert.strictEqual(git('status', '--short').stdout.trim(), '?? local.txt');
  assert.match((await a.call('team_ask', { to: 'codex', host: 'box', message: 'x' })).error, /was not on box/);
});

test('parallel writers lose nothing', async () => {
  const clients = [connect('claude-code'), connect('codex-mcp-client'), connect('opencode')];
  await Promise.all(clients.map((c) => c.ready));
  await Promise.all(clients.flatMap((c, i) => Array.from({ length: 10 }, (_, n) => c.call('board', { action: 'add', title: `load-${i}-${n}` }))));
  const { tasks } = await clients[0].call('board', { action: 'list' });
  assert.strictEqual(tasks.filter((t) => t.title.startsWith('load-')).length, 30);
  clients.forEach((c) => c.close());
});

test('damistack wait prints each finished run and exits on its status', () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'wait-'));
  const hubBase = path.join(tmp, 'wait-hub');
  const env = { ...process.env, DAMI_HUB_DIR: hubBase };
  const { teamId } = require('../mcp/store');
  const dir = path.join(hubBase, teamId(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    runs: {
      r1: { kind: 'codex', status: 'done', branch: 'dami/r1' },
      r2: { kind: 'codex', status: 'running', branch: null },
      r3: { kind: 'claude', status: 'failed' },
    },
  }));
  const wait = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'damistack.js'), 'wait', ...args], { cwd, env, encoding: 'utf8', timeout: 20000 });

  const done = wait('r1');
  assert.strictEqual(done.status, 0, done.stderr);
  assert.strictEqual(done.stdout, 'r1 done dami/r1\n');

  const failed = wait('r3');
  assert.strictEqual(failed.status, 1);
  assert.strictEqual(failed.stdout, 'r3 failed -\n');

  const quiet = wait('r2', '--timeout', '1');
  assert.strictEqual(quiet.status, 3);
  assert.strictEqual(quiet.stdout, '');

  // A timeout after some runs finished keeps their news: the exit says what printed.
  const mixed = wait('r1', 'r2', '--timeout', '1');
  assert.strictEqual(mixed.status, 0, mixed.stderr);
  assert.strictEqual(mixed.stdout, 'r1 done dami/r1\n');

  assert.strictEqual(wait('r9').status, 2);
  assert.strictEqual(wait('r1', 'r2', '--any').status, 0);
  assert.match(wait('r1', '--timeout', '900').stderr, /240/);

  // With no ids, ghost runs (no live pid, long past their timeout) are not waited on.
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    runs: { r4: { kind: 'codex', status: 'running', pid: deadPid, started: Date.now() - 3 * 3600000, timeoutMinutes: 15 } },
  }));
  const ghost = wait('--timeout', '1');
  assert.strictEqual(ghost.status, 0, ghost.stderr);
  assert.match(ghost.stderr, /no runs are running/);
});

test('damistack wait reads the registry the Wake line names, from any cwd', async () => {
  const work = fs.mkdtempSync(path.join(tmp, 'nogit-'));
  const elsewhere = fs.mkdtempSync(path.join(tmp, 'elsewhere-'));
  const a = connect('claude-code', work);
  await a.ready;
  const text = await a.callText('team_ask', { to: 'codex', message: 'quick one' });
  a.close();
  const { id } = JSON.parse(text.split('\n')[0]);
  const [, hub] = /--hub "([^"]+)"/.exec(text) || [];
  assert.ok(hub, text);
  const env = { ...process.env, DAMI_HUB_DIR: path.join(tmp, 'hub') };
  delete env.DAMI_HUB_CWD;
  const wait = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'damistack.js'), 'wait', ...args], { cwd: elsewhere, env, encoding: 'utf8', timeout: 30000 });

  const found = wait(id, '--hub', hub, '--timeout', '20');
  assert.strictEqual(found.status, 0, found.stderr);
  assert.match(found.stdout, new RegExp(`^${id} done `));

  // Without --hub the other cwd maps to another registry: a non-zero exit naming the file read.
  const lost = wait(id, '--timeout', '1');
  assert.notStrictEqual(lost.status, 0);
  assert.match(lost.stderr, /state\.json/);
  const empty = wait('--timeout', '1');
  assert.strictEqual(empty.status, 3);
  assert.match(empty.stderr, /no runs in .*state\.json/);
});
