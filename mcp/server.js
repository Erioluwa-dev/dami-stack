// A dependency-free MCP server over stdio: one JSON-RPC message per line.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { STACK, definitions, format, handlers } = require('./tools');
const { KINDS } = require('./agents');
const { hubDir, withState } = require('./store');

const VERSION = require('../package.json').version;
const LATEST_PROTOCOL = '2025-06-18';

const cwd = process.env.DAMI_HUB_CWD || process.cwd();
const dir = hubDir(cwd);
const me = { name: process.env.DAMI_AGENT || `agent-${process.pid}`, kind: 'agent' };
const ctx = { cwd, dir, me };

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

// Vibe names itself "mcp" and starts MCP servers without its own env [observed], so
// `damistack link` registers the hub in Vibe with a static DAMI_KIND=vibe.
function kindOf(clientName) {
  if (KINDS.includes(process.env.DAMI_KIND)) return process.env.DAMI_KIND;
  const name = (clientName || '').toLowerCase();
  if (name.includes('antigravity')) return 'agy'; // agy calls itself "antigravity-client" [observed].
  return KINDS.find((k) => name.includes(k)) || 'agent';
}

// Vibe drops its env when it starts the hub, but its own process still holds the run's
// DAMI_RUN. Where /proc exists the hub reads it from its nearest ancestors, so a parallel
// run is told apart and a person's own vibe session in the same folder is never taken for
// a worker. Without /proc, the one running run of this kind in this folder that no agent
// has joined yet is taken; two such runs stay anonymous rather than guess.
function ancestorEnv(name, depth = 4) {
  if (!fs.existsSync('/proc/self/environ')) return undefined;
  let pid = process.ppid;
  for (let i = 0; i < depth && pid > 1; i += 1) {
    try {
      const hit = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((kv) => kv.startsWith(`${name}=`));
      if (hit) return hit.slice(name.length + 1);
      pid = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[1]);
    } catch { return null; }
  }
  return null;
}

function runHere(state) {
  if (process.env.DAMI_RUN || process.env.DAMI_AGENT) return null;
  const live = (id) => state.runs[id] && state.runs[id].status === 'running' && state.runs[id].kind === me.kind;
  const marked = ancestorEnv('DAMI_RUN');
  if (marked !== undefined) return marked && live(marked) ? marked : null;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const here = real(cwd);
  const found = Object.keys(state.runs).filter((id) => live(id) && !state.runs[id].host && state.runs[id].cwd && real(state.runs[id].cwd) === here
    && !(state.agents[`${me.kind}-${id}`] && !state.agents[`${me.kind}-${id}`].left));
  return found.length === 1 ? found[0] : null;
}

function join(clientInfo) {
  me.kind = kindOf(clientInfo && clientInfo.name);
  withState(dir, (state) => {
    if (!process.env.DAMI_AGENT) {
      me.run = runHere(state);
      me.name = me.run ? `${me.kind}-${me.run}` : `${me.kind}-${process.pid}`;
    }
    state.agents[me.name] = { kind: me.kind, seen: Date.now() };
  });
}

function touch() {
  withState(dir, (state) => {
    state.agents[me.name] = { ...state.agents[me.name], kind: me.kind, seen: Date.now(), left: false };
  });
}

// Claude Code's session hook already gives the lead the routing map. A hub run (DAMI_RUN
// or DAMI_AGENT set, or matched by runHere) gets the short worker card; a Claude lead gets only the hub note, since
// the worker card's "never ask a person" would bind the lead and Task subagents share its server.
function instructions() {
  const worker = process.env.DAMI_RUN || process.env.DAMI_AGENT || me.run;
  const name = worker ? 'worker.md' : me.kind === 'claude' ? '' : 'routing-map.md';
  const file = name && path.join(STACK, 'skills', 'ground', 'house-rules', name);
  const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# dami stack: hub\n\nRules and routes come from the session hook and the skill house-rules. A subagent follows its own agent card and packet.\n';
  return `${text}\nThe dami hub connects the agents working in this repo. Use team_ask to get another agent's work or opinion, and read skills with the skills tool if your client has no copy.`;
}

// Claude Code has these as plugin commands, so they would only appear twice there.
function prompts() {
  if (me.kind === 'claude') return [];
  const root = path.join(STACK, 'commands');
  return fs.readdirSync(root).filter((f) => f.endsWith('.md')).map((f) => {
    const text = fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    const [, head = '', body = ''] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) || [];
    return {
      name: f.replace(/\.md$/, ''),
      description: (head.match(/^description: "?(.*?)"?$/m) || [])[1],
      arguments: [{ name: 'focus', description: 'What it applies to', required: false }],
      body: body.trim(),
    };
  });
}

function respond(method, params) {
  if (method === 'initialize') {
    join(params.clientInfo);
    return {
      protocolVersion: params.protocolVersion || LATEST_PROTOCOL,
      capabilities: { tools: {}, prompts: {} },
      serverInfo: { name: 'dami', version: VERSION },
      instructions: instructions(),
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: definitions };
  if (method === 'prompts/list') {
    return { prompts: prompts().map(({ name, description, arguments: args }) => ({ name, description, arguments: args })) };
  }
  if (method === 'prompts/get') {
    const prompt = prompts().find((p) => p.name === params.name);
    if (!prompt) throw Object.assign(new Error(`No prompt ${params.name}.`), { code: -32602 });
    const focus = (params.arguments && params.arguments.focus) || '';
    return { messages: [{ role: 'user', content: { type: 'text', text: prompt.body.replace('$ARGUMENTS', focus) } }] };
  }
  if (method === 'tools/call') {
    const handler = handlers[params.name];
    if (!handler) throw Object.assign(new Error(`No tool ${params.name}.`), { code: -32602 });
    touch();
    try {
      const result = handler(ctx, params.arguments || {});
      return { content: [{ type: 'text', text: format(params.name, result, ctx) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  }
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

function leave() {
  try {
    withState(dir, (state) => { if (state.agents[me.name]) state.agents[me.name].left = true; });
  } catch { /* shutting down */ }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (message.id === undefined) return;
  try {
    send({ id: message.id, result: respond(message.method, message.params || {}) });
  } catch (err) {
    send({ id: message.id, error: { code: err.code || -32603, message: err.message } });
  }
});
lines.on('close', () => {
  leave();
  process.exit(0);
});
