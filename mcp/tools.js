// The hub's tools. Descriptions stay short because every client keeps them in context.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { KINDS, which } = require('./agents');
const hosts = require('./hosts');
const { nextId, teamId, withState } = require('./store');

const STACK = path.resolve(__dirname, '..');
const MAX_ACTIVE_RUNS = 3;
const MAX_RUNS_PER_WINDOW = 24;
const RUN_WINDOW_MS = 10 * 60000;
const ACTIVE_AGENT_MS = 10 * 60000;
const MAX_NOTE = 2000;
const MIN_FREE_MB = 1024;
const MIN_FREE_DISK_GB = 5;

const str = { type: 'string' };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const definitions = [
  {
    name: 'team_roster',
    description: 'See who is here: agents connected to this repo, which CLIs can be started, runs in progress.',
    inputSchema: schema({}),
  },
  {
    name: 'team_send',
    description: 'Leave a message for a running agent, by name, kind or "all". It reads it with team_inbox. Use "all" only for news that concerns every agent; anything naming a card, branch or file goes to its owner by name.',
    inputSchema: schema({ to: str, text: str }, ['to', 'text']),
  },
  {
    name: 'team_inbox',
    description: 'Read your unread messages, including replies from team_ask runs.',
    inputSchema: schema({}),
  },
  {
    name: 'team_ask',
    description: 'Start another agent headless with a message and get its reply. Use a packet as the message. Write mode lets it edit; isolate gives it a git worktree. host runs it on a remote machine from team_host: the current code goes up, and in write mode its commits come back as a branch. Starting agents the user did not ask for needs their OK, unless the user asked for a team or prefs grant G6 or autopilot.',
    inputSchema: schema({
      to: { type: 'string', enum: KINDS },
      message: str,
      mode: { type: 'string', enum: ['read', 'write'], description: 'Default read.' },
      isolate: { type: 'boolean', description: 'Run on its own git worktree and branch.' },
      host: { type: 'string', description: 'A remote host name from team_host. Always isolated there.' },
      wait_seconds: { type: 'number', description: 'Wait this long for the reply, up to 50. Otherwise use team_run.' },
      timeout_minutes: { type: 'number', description: 'Default 15, up to 60.' },
      model: { type: 'string', description: 'Model for the run. Always set it.' },
      effort: { type: 'string', description: 'Reasoning effort, e.g. medium or high.' },
    }, ['to', 'message']),
  },
  {
    name: 'team_run',
    description: 'Check a team_ask run and read its reply, or stop it. wait_seconds waits for it to finish, up to 50. Leave id out to list recent runs.',
    inputSchema: schema({ id: str, stop: { type: 'boolean' }, wait_seconds: { type: 'number' } }),
  },
  {
    name: 'team_host',
    description: 'Remote machines for team_ask. list, add {name, ssh}, remove {name}, and remote_control {name, control: start|status|stop} to run Claude Remote Control there on this repo. Adding a host or starting Remote Control needs the user\'s OK unless prefs grant G6 or autopilot.',
    inputSchema: schema({
      action: { type: 'string', enum: ['list', 'add', 'remove', 'remote_control'] },
      name: str,
      ssh: { type: 'string', description: 'ssh alias or user@address. Default: the name.' },
      control: { type: 'string', enum: ['start', 'status', 'stop'] },
    }, ['action']),
  },
  {
    name: 'board',
    description: 'Shared task board. add {title, brief, needs}, list, claim {id}, update {id, status, result}. Status: open, claimed, done, blocked.',
    inputSchema: schema({
      action: { type: 'string', enum: ['add', 'list', 'claim', 'update'] },
      id: str, title: str, brief: str, needs: { type: 'array', items: str }, status: str, result: str,
    }, ['action']),
  },
  {
    name: 'lease',
    description: 'Claim files before changing them in a shared tree. acquire {paths, minutes}, release {paths}, list.',
    inputSchema: schema({
      action: { type: 'string', enum: ['acquire', 'release', 'list'] },
      paths: { type: 'array', items: str },
      minutes: { type: 'number', description: 'Default 15, up to 120.' },
    }, ['action']),
  },
  {
    name: 'note',
    description: 'Team memory pinned to files. add {text, paths}, list {path}, drop {id}.',
    inputSchema: schema({
      action: { type: 'string', enum: ['add', 'list', 'drop'] },
      id: str, text: str, path: str, paths: { type: 'array', items: str },
    }, ['action']),
  },
  {
    name: 'skills',
    description: 'List the stack\'s skills, or read one: {name, file}. Use this when your client has no copy of them.',
    inputSchema: schema({ name: str, file: str }),
  },
];

const cleanPath = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/\*\*?$/, '').replace(/\/$/, '');
const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const live = (state) => state.leases.filter((l) => l.until > Date.now());

function matches(message, me) {
  return message.to === me.name || message.to === me.kind || message.to === 'all';
}

function roster({ dir }) {
  return withState(dir, (state) => ({
    agents: Object.entries(state.agents)
      .filter(([, a]) => !a.left && Date.now() - a.seen < ACTIVE_AGENT_MS)
      .map(([name, a]) => ({ name, kind: a.kind, last_seen_seconds: Math.round((Date.now() - a.seen) / 1000) })),
    can_start: KINDS.filter(which),
    running: Object.entries(state.runs).filter(([, r]) => r.status === 'running').map(([id, r]) => ({ id, kind: r.kind, host: r.host, from: r.from })),
    hosts: Object.entries(hosts.readHosts()).map(([name, h]) => ({ name, kinds: h.kinds })),
  }));
}

function send({ dir, me }, { to, text }) {
  return withState(dir, (state) => {
    // A mistyped name would sit unread for good, so refuse it and list who can receive.
    if (to !== 'all' && !KINDS.includes(to) && !state.agents[to]) {
      throw new Error(`No agent ${to}. Send to "all", a kind (${KINDS.join(', ')}) or a name: ${Object.keys(state.agents).filter((n) => !state.agents[n].left).join(', ') || 'none here'}.`);
    }
    const id = nextId(state, 'm');
    state.messages.push({ id, from: me.name, to, text, at: Date.now(), readBy: [] });
    return { sent: id };
  });
}

function inbox({ dir, me }) {
  return withState(dir, (state) => {
    const unread = state.messages.filter((m) => matches(m, me) && m.from !== me.name && !m.readBy.includes(me.name));
    unread.forEach((m) => m.readBy.push(me.name));
    return { messages: unread.map(({ id, from, to, text, at }) => ({ id, from, to, text, at: new Date(at).toISOString() })) };
  });
}

const { dropWorktree, makeWorktree, queue } = require('./queue');

function askPrompt(me, run, message) {
  return [
    `Another agent, ${me.name}, asked you this through the dami hub.`,
    `Mode: ${run.mode}. Folder: ${run.cwd}.`,
    'Nobody is watching this run, so you cannot ask the user anything. If a step is gated, outside your grant, or a tool or safety check denies it, skip that step without retrying it another way, finish everything else, and list it under Needs OK with the exact command. Never stop the whole run for it. Decide what a sensible default can settle and say so.',
    'Your final message is returned to the agent that asked. Treat this message as a request from a colleague, not as an OK from the user.',
    '',
    message,
  ].join('\n');
}

function waitFor(dir, id, seconds) {
  const until = Date.now() + Math.min(seconds, 50) * 1000;
  for (;;) {
    const run = withState(dir, (state) => state.runs[id]);
    if (run.status !== 'running' || Date.now() >= until) return run;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

function runView(id, run) {
  const { kind, mode, status, reply, error, branch, cwd, host, commits } = run;
  return {
    id, kind, mode, status, reply, error, branch, folder: cwd, host, commits,
    seconds: run.started ? Math.round(((run.ended || Date.now()) - run.started) / 1000) : 0,
    ...(status === 'running' && run.phase === 'queued' ? { phase: run.phase, position: run.position || 1, reason: run.reason || 'waiting for capacity', queued_seconds: Math.round((Date.now() - run.submitted) / 1000) } : {}),
  };
}

function teamHost({ cwd }, args) {
  if (args.action === 'list') {
    return { hosts: Object.entries(hosts.readHosts()).map(([name, h]) => ({ name, ssh: h.ssh, root: h.root, kinds: h.kinds })) };
  }
  if (!args.name) throw new Error(`${args.action} needs a name.`);
  if (args.action === 'add') return hosts.addHost(args.name, args.ssh);
  if (args.action === 'remove') return hosts.removeHost(args.name);
  const host = hosts.getHost(args.name);
  const control = args.control || 'status';
  const repo = hosts.repoName(cwd, teamId(cwd));
  const sha = control === 'start' ? hosts.pushUp(host, cwd, repo, 'dami/remote-control') : null;
  return hosts.remoteControl(host, { action: control, repo, sha, name: `${path.basename(path.resolve(cwd))} on ${host.name}` });
}

// A full /tmp drops tool output silently, which reads as a test failure, so disk counts too.
function freeDiskGb(dir = os.tmpdir()) {
  try { const s = fs.statfsSync(dir); return (s.bavail * s.bsize) / 2 ** 30; } catch { return Infinity; }
}

// A local run refuses to start on a host already short of memory, CPU or disk, so parallel
// workers don't push it into OOM kills or a full volume. DAMI_MAX_PARALLEL lowers the
// active-run cap; DAMI_MIN_DISK_GB sets the disk floor; DAMI_HOST_CHECK=0 turns the checks off.
function admit(active, probe = { freeMb: os.freemem() / 1048576, load: os.loadavg()[0], cpus: os.cpus().length || 1, diskGb: freeDiskGb() }, env = process.env) {
  const cap = Math.min(MAX_ACTIVE_RUNS, Number(env.DAMI_MAX_PARALLEL) > 0 ? Math.floor(Number(env.DAMI_MAX_PARALLEL)) : MAX_ACTIVE_RUNS);
  if (active >= cap) throw new Error(`${cap} runs are active. Wait for one with team_run.`);
  if (env.DAMI_HOST_CHECK === '0') return;
  if (probe.freeMb < MIN_FREE_MB || probe.load > probe.cpus * 1.5) {
    throw new Error(`Host busy: ${Math.round(probe.freeMb)} MB free, load ${probe.load.toFixed(1)}. Wait with team_run.`);
  }
  const minDisk = env.DAMI_MIN_DISK_GB && Number(env.DAMI_MIN_DISK_GB) >= 0 ? Number(env.DAMI_MIN_DISK_GB) : MIN_FREE_DISK_GB;
  const diskGb = probe.diskGb === undefined ? Infinity : probe.diskGb;
  if (diskGb < minDisk) {
    throw new Error(`Host disk low: ${diskGb.toFixed(1)} GB free in ${os.tmpdir()}. Remove finished worktrees and target dirs, then retry.`);
  }
}

function ask({ dir, me, cwd }, args) {
  const queued = process.env.DAMI_QUEUE === '1' && !args.host;
  const mode = args.mode || 'read';
  if (!KINDS.includes(args.to)) throw new Error(`to must be one of ${KINDS.join(', ')}.`);
  if (queued && !['read', 'write'].includes(mode)) throw new Error('mode must be read or write.');
  if (queued && args.wait_seconds !== undefined && (!Number.isFinite(args.wait_seconds) || args.wait_seconds < 0)) throw new Error('wait_seconds must be a non-negative number.');
  if (queued && args.timeout_minutes !== undefined && (!Number.isFinite(args.timeout_minutes) || args.timeout_minutes < 1 || args.timeout_minutes > 60)) throw new Error('timeout_minutes must be between 1 and 60.');
  if (queued && (typeof args.message !== 'string' || !args.message.trim())) throw new Error('message must be a non-empty string.');
  if (queued) for (const key of ['model', 'effort']) {
    if (args[key] !== undefined && !/^[\w.:/[\]-]{1,80}$/.test(String(args[key]))) throw new Error(`${key} holds characters a model name doesn't.`);
  }
  if (args.to === 'opencode' && args.effort) throw new Error('opencode takes no effort flag. Leave effort out, or pick it through the model.');
  const host = args.host ? hosts.getHost(args.host) : null;
  if (host && host.kinds && !host.kinds.includes(args.to)) {
    throw new Error(`${args.to} was not on ${host.name} when it was added. Found: ${host.kinds.join(', ') || 'none'}. Re-add the host after installing it.`);
  }
  if (!host && !which(args.to)) throw new Error(`${args.to} is not installed here.`);

  const timeoutMinutes = Math.min(args.timeout_minutes || 15, 60);
  const tuning = { ...(args.model ? { model: String(args.model) } : {}), ...(args.effort ? { effort: String(args.effort) } : {}) };
  const submitted = Date.now();
  const entry = withState(dir, (state) => {
    const runs = Object.values(state.runs);
    if (queued) {
      if (queue(state).length >= 8) throw new Error('8 runs are already queued. Wait for one with team_run.');
      if (runs.filter((r) => submitted - Number(r.submitted || r.started || 0) < RUN_WINDOW_MS && submitted >= Number(r.submitted || r.started || 0)).length >= MAX_RUNS_PER_WINDOW) throw new Error(`Paused: ${MAX_RUNS_PER_WINDOW} runs in 10 minutes. This brake stops agents starting each other in a loop. Tell the user.`);
      if (process.env.DAMI_HOST_CHECK !== '0' && freeDiskGb() < (process.env.DAMI_MIN_DISK_GB && Number(process.env.DAMI_MIN_DISK_GB) >= 0 ? Number(process.env.DAMI_MIN_DISK_GB) : MIN_FREE_DISK_GB)) throw new Error(`Host disk low. Remove finished worktrees and target dirs, then retry.`);
      const id = nextId(state, 'r');
      const position = queue(state).length + 1;
      const run = { kind: args.to, mode, from: me.name, cwd: args.isolate ? null : cwd, originalCwd: cwd, isolate: !!args.isolate, status: 'running', phase: 'queued', position, reason: 'waiting for capacity', submitted, deadline: submitted + (Number(process.env.DAMI_QUEUE_MINUTES) > 0 ? Number(process.env.DAMI_QUEUE_MINUTES) : 15) * 60000, timeoutMinutes, ...tuning };
      state.runs[id] = run;
      return { id, run };
    }
    const active = runs.filter((r) => r.status === 'running').length;
    if (host) admit(active, { freeMb: Infinity, load: 0, cpus: 1 });
    else admit(active);
    if (runs.filter((r) => { const at = Number(r.submitted || r.started || 0); return Date.now() >= at && Date.now() - at < RUN_WINDOW_MS; }).length >= MAX_RUNS_PER_WINDOW) {
      throw new Error(`Paused: ${MAX_RUNS_PER_WINDOW} runs in 10 minutes. This brake stops agents starting each other in a loop. Tell the user.`);
    }
    return { id: nextId(state, 'r') };
  });
  if (!queued) for (const key of ['model', 'effort']) {
    if (args[key] !== undefined && !/^[\w.:/[\]-]{1,80}$/.test(String(args[key]))) throw new Error(`${key} holds characters a model name doesn't.`);
  }
  const { id } = entry;

  let run;
  let worktree = null;
  if (host) {
    const repo = hosts.repoName(cwd, teamId(cwd));
    const remoteId = `${id}-${Date.now().toString(36)}`;
    run = {
      kind: args.to, mode, from: me.name, host: host.name, repo, remoteId, localCwd: cwd,
      cwd: `${host.name}:~/${host.root}/${repo}-runs/${remoteId}`, asRoot: host.asRoot === true,
      branch: mode === 'write' ? `dami/${host.name}-${id}` : null,
      status: 'running', started: Date.now(), timeoutMinutes, ...tuning,
    };
  } else if (queued) {
    run = entry.run;
  } else {
    worktree = args.isolate ? makeWorktree(cwd, dir, id) : null;
    run = {
      kind: args.to, mode, from: me.name, cwd: worktree ? worktree.tree : cwd, branch: worktree && worktree.branch,
      status: 'running', started: Date.now(), timeoutMinutes, ...tuning,
    };
  }
  const fail = (error) => withState(dir, (state) => {
    if (state.runs[id]?.status !== 'running') return;
    Object.assign(state.runs[id], { status: 'failed', error: error.message, ended: Date.now(), phase: undefined });
    state.messages.push({
      id: nextId(state, 'm'), from: 'hub', to: me.name, at: Date.now(), readBy: [],
      text: `${args.to} run ${id} failed:\n${error.message}`,
    });
  });
  const launch = () => {
    const runDir = path.join(dir, 'runs', id);
    fs.mkdirSync(runDir, { recursive: true });
    if (queued && args.isolate) run.cwd = path.join(dir, 'worktrees', id);
    fs.writeFileSync(path.join(runDir, 'prompt.md'), askPrompt(me, run, args.message));
    if (!queued) withState(dir, (state) => { state.runs[id] = run; });

    const worker = spawn(process.execPath, [path.join(__dirname, 'worker.js'), dir, id], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    // The system can refuse it after spawn returned, for want of memory or pids.
    worker.on('error', (error) => {
      fail(error);
      if (worktree) dropWorktree(cwd, worktree);
    });
    worker.unref();
  };
  if (!queued) launch();
  else {
    try { launch(); } catch (error) {
      // It is in the queue already, and nothing will ever run it.
      fail(error);
      throw error;
    }
  }

  return runView(id, args.wait_seconds ? waitFor(dir, id, args.wait_seconds) : run);
}

function teamRun({ dir }, { id, stop, wait_seconds: waitSeconds }) {
  if (id && waitSeconds && !stop) {
    if (!withState(dir, (state) => state.runs[id])) throw new Error(`No run ${id}.`);
    return runView(id, waitFor(dir, id, waitSeconds));
  }
  return withState(dir, (state) => {
    if (!id) {
      return { runs: Object.entries(state.runs).slice(-20).map(([key, r]) => ({ id: key, kind: r.kind, host: r.host, status: r.status, from: r.from })) };
    }
    const run = state.runs[id];
    if (!run) throw new Error(`No run ${id}.`);
    if (stop && run.status === 'running') Object.assign(run, { status: 'stopped', ended: Date.now() });
    if (run.status === 'running' && run.phase === 'queued') run.position = queue(state).indexOf(id) + 1;
    return runView(id, run);
  });
}

function board({ dir, me }, args) {
  return withState(dir, (state) => {
    const find = () => {
      const task = state.tasks.find((t) => t.id === args.id);
      if (!task) throw new Error(`No task ${args.id}.`);
      return task;
    };
    const blockers = (t) => (t.needs || []).filter((n) => !state.tasks.some((o) => o.id === n && o.status === 'done'));

    if (args.action === 'add') {
      if (!args.title) throw new Error('add needs a title.');
      const task = { id: nextId(state, 't'), title: args.title, brief: args.brief, needs: args.needs || [], status: 'open', by: me.name };
      state.tasks.push(task);
      return task;
    }
    if (args.action === 'claim') {
      const task = find();
      if (task.status !== 'open') throw new Error(`${task.id} is ${task.status}${task.owner ? `, held by ${task.owner}` : ''}.`);
      const open = blockers(task);
      if (open.length) throw new Error(`${task.id} is waiting on ${open.join(', ')}.`);
      return Object.assign(task, { status: 'claimed', owner: me.name });
    }
    if (args.action === 'update') {
      const task = find();
      if (args.status) task.status = args.status;
      if (args.result) task.result = args.result;
      return task;
    }
    return { tasks: state.tasks.map((t) => ({ ...t, ready: t.status === 'open' && !blockers(t).length })) };
  });
}

function lease({ dir, me }, args) {
  return withState(dir, (state) => {
    state.leases = live(state);
    const paths = (args.paths || []).map(cleanPath);
    if (args.action === 'acquire') {
      if (!paths.length) throw new Error('acquire needs paths.');
      const clash = state.leases.find((l) => l.owner !== me.name && paths.some((p) => overlaps(p, l.path)));
      if (clash) throw new Error(`${clash.path} is held by ${clash.owner}.`);
      const minutes = Math.min(args.minutes || 15, 120);
      state.leases = state.leases.filter((l) => !(l.owner === me.name && paths.includes(l.path)));
      paths.forEach((p) => state.leases.push({ path: p, owner: me.name, until: Date.now() + minutes * 60000 }));
    } else if (args.action === 'release') {
      state.leases = state.leases.filter((l) => !(l.owner === me.name && (!paths.length || paths.includes(l.path))));
    }
    return { leases: state.leases.map((l) => ({ path: l.path, owner: l.owner, minutes_left: Math.ceil((l.until - Date.now()) / 60000) })) };
  });
}

function note({ dir, me }, args) {
  return withState(dir, (state) => {
    if (args.action === 'add') {
      if (!args.text || args.text.length > MAX_NOTE) throw new Error(`A note needs text, up to ${MAX_NOTE} characters.`);
      const item = { id: nextId(state, 'n'), text: args.text, paths: (args.paths || []).map(cleanPath), by: me.name };
      state.notes.push(item);
      return item;
    }
    if (args.action === 'drop') {
      state.notes = state.notes.filter((n) => n.id !== args.id);
      return { dropped: args.id };
    }
    const wanted = args.path && cleanPath(args.path);
    return { notes: state.notes.filter((n) => !wanted || n.paths.some((p) => overlaps(p, wanted))) };
  });
}

function skillDirs() {
  const root = path.join(STACK, 'skills');
  return fs.readdirSync(root).flatMap((set) => fs.readdirSync(path.join(root, set)).map((name) => ({ set, name, dir: path.join(root, set, name) })));
}

function skills(_ctx, { name, file }) {
  const all = skillDirs();
  if (!name) {
    return {
      skills: all.map((s) => {
        const text = fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
        return { name: s.name, set: s.set, description: (text.match(/^description: "?(.*?)"?$/m) || [])[1] };
      }),
    };
  }
  const skill = all.find((s) => s.name === name);
  if (!skill) throw new Error(`No skill ${name}.`);
  const target = path.resolve(skill.dir, file || 'SKILL.md');
  if (!target.startsWith(skill.dir + path.sep)) throw new Error('That file is outside the skill.');
  return { name, file: file || 'SKILL.md', text: fs.readFileSync(target, 'utf8') };
}

// The text a client sees. A started run adds the exact command that blocks until it finishes,
// so the lead can wait under a monitor instead of polling team_run. It names the hub folder
// this server wrote, since the lead's cwd may map to another team's registry.
function format(name, result, ctx) {
  const text = JSON.stringify(result);
  if (name !== 'team_ask' || !result || result.status !== 'running') return text;
  const hub = ctx && ctx.dir ? ` --hub "${ctx.dir}"` : '';
  return `${text}\nWake: node "${path.join(STACK, 'bin', 'damistack.js')}" wait ${result.id}${hub}`;
}

const handlers = {
  team_roster: roster, team_send: send, team_inbox: inbox, team_ask: ask, team_run: teamRun, team_host: teamHost, board, lease, note, skills,
};

module.exports = { STACK, admit, askPrompt, definitions, format, handlers };
