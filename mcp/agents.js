// How to start each agent CLI headless, with the prompt on stdin so that no shell
// ever interprets message text.
const fs = require('fs');
const os = require('os');
const path = require('path');

const KINDS = ['claude', 'codex', 'opencode', 'vibe', 'agy'];

// Mistral Vibe runs the stack's cheap sub-agents on DeepSeek V4.1 Flash, hosted by Mistral
// and listed in Vibe's model catalog. DAMI_VIBE_MODEL or run.model picks another alias.
const VIBE_MODEL = 'deepseek-v4-1-flash-1017';

// agy is Google's Antigravity CLI: Gemini models, plus Claude on the same plan (`agy models`).
// DAMI_AGY_MODEL or run.model picks another. A bare name such as gemini-helium takes
// --effort; a suffixed one such as gemini-helium-high rejects a different effort [observed].
const AGY_MODEL = 'gemini-helium';

function which(name) {
  const override = process.env[`DAMI_CLI_${name.toUpperCase()}`];
  if (override) return override;
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      if (dir && fs.existsSync(file)) return file;
    }
  }
  return null;
}

// Model and effort flags: claude's --model and --effort, and vibe's --model and --thinking,
// are checked against their --help [observed]; codex's -m and model_reasoning_effort, and
// opencode's --model, are [assumed]. DeepSeek V4.1 Flash lists thinking none, low, high, max.
function modelArgs(run) {
  const { model, effort } = run;
  if (run.kind === 'claude') return [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
  if (run.kind === 'codex') return [...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : [])];
  if (run.kind === 'vibe') return ['--model', model || process.env.DAMI_VIBE_MODEL || VIBE_MODEL, ...(effort ? ['--thinking', effort] : [])];
  if (run.kind === 'agy') return ['--model', model || process.env.DAMI_AGY_MODEL || AGY_MODEL, ...(effort ? ['--effort', effort] : [])];
  return model ? ['--model', model] : [];
}

// Headless claude write runs can't answer a permission prompt, so the git and test
// commands a worker needs, and the stack's recommended allowlist (docs/permissions.json),
// are allowed up front. As root Claude Code refuses bypassPermissions [reported], so a root
// host, or a local run as root, uses auto mode. run.permissionMode or
// DAMI_CLAUDE_PERMISSION_MODE overrides. Under autopilot an isolated non-root run (its own
// worktree branch, or a remote host) skips prompts entirely. Autopilot is DAMI_AUTOPILOT=1,
// or `autopilot: on` / `asks: never` in ~/.dami/prefs.md. A G6 standing grant (`ok: ...
// unattended`) only lets agents start; it is not autopilot and keeps acceptEdits.
const RECOMMENDED = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'permissions.json'), 'utf8')).allow; } catch { return []; }
})();
const CLAUDE_WRITE_TOOLS = [...new Set([...['git add', 'git commit', 'git checkout', 'git switch', 'git merge', 'git rebase', 'git status', 'git diff', 'git log', 'node', 'npm test', 'npm run', 'npx', 'pnpm', 'yarn', 'bun', 'cargo', 'go test', 'pytest']
  .map((cmd) => `Bash(${cmd}:*)`), ...RECOMMENDED])].join(',');
function autopilot() {
  if (process.env.DAMI_AUTOPILOT === '1') return true;
  try {
    return /^(autopilot:\s*on|asks:\s*never)\b/im.test(fs.readFileSync(path.join(os.homedir(), '.dami', 'prefs.md'), 'utf8'));
  } catch { return false; }
}

const PERMISSION_MODE = /^(acceptEdits|auto|bypassPermissions|default|plan|dontAsk)$/;

function claudeWriteArgs(run) {
  const asRoot = typeof run.asRoot === 'boolean' ? run.asRoot : !run.host && Boolean(process.getuid && process.getuid() === 0);
  const chosen = [run.permissionMode, process.env.DAMI_CLAUDE_PERMISSION_MODE].find((m) => m && PERMISSION_MODE.test(m));
  let mode = chosen || (asRoot ? 'auto' : 'acceptEdits');
  if (!chosen && !asRoot && autopilot() && (run.isolate || run.branch)) mode = 'bypassPermissions';
  if (mode === 'bypassPermissions') return ['--permission-mode', mode];
  return ['--permission-mode', mode, '--allowedTools', CLAUDE_WRITE_TOOLS];
}

// Headless claude read runs get read, search and web tools up front, and no edit tools: a
// plain `claude -p` has no grant for WebFetch, WebSearch or gh, and nothing can answer the
// prompt [observed]. Codex read-only has no network, so web work goes to a claude run.
const CLAUDE_READ_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch',
  ...['git log', 'git diff', 'git status', 'git show', 'gh issue view', 'gh issue list', 'gh pr view', 'gh pr list', 'gh pr diff',
    'gh api', 'curl', 'ls', 'cat', 'grep', 'rg', 'find', 'head', 'tail', 'wc'].map((cmd) => `Bash(${cmd}:*)`)].join(',');
const EDIT_TOOLS = 'Edit,Write,NotebookEdit';

function claudeReadArgs(run) {
  const chosen = [run.permissionMode, process.env.DAMI_CLAUDE_PERMISSION_MODE].find((m) => m && PERMISSION_MODE.test(m));
  return ['--permission-mode', chosen || 'dontAsk', '--allowedTools', CLAUDE_READ_TOOLS, '--disallowedTools', EDIT_TOOLS];
}

// Headless vibe reads the prompt from stdin after a bare -p [observed]. A write run approves
// every tool call; a read run enables only read, search and web tools, and in headless mode
// --enabled-tools turns all others off, so bash and writes are refused [observed]. --trust
// skips the trusted-folder prompt nothing could answer.
const VIBE_READ_TOOLS = ['read_file', 'grep', 'web_fetch', 'web_search'];

// Vibe signs each commit "Generated by Mistral Vibe." with its own co-author trailer by
// default [observed in 18 of 18 eval commits]; the owner allows no AI-tool tags.
const VIBE_ENV = { VIBE_INCLUDE_COMMIT_SIGNATURE: 'false' };

function vibeArgs(run, write) {
  const tools = write ? ['--auto-approve'] : VIBE_READ_TOOLS.flatMap((t) => ['--enabled-tools', t]);
  return ['-p', '--output', 'text', '--trust', '--workdir', run.cwd, ...tools, ...modelArgs(run)];
}

// agy reads a piped prompt when -p is left out; -p would take the next flag as its prompt
// [observed]. --mode plan still writes files headless [observed], so rules passed with
// --settings, for this run only, hold a run to its mode. A denied tool is refused and the
// run goes on; a tool with no rule ends the run with no reply and exit 0 [observed]. So
// common commands a read run must not use are denied by name, not just left out.
// A read run can still write through `git diff --output=` [observed], as claude's can.
const agyCommands = (...names) => names.map((n) => `command(${n})`);
const AGY_LOOK = ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'cut', 'pwd', 'echo',
  'git log', 'git diff', 'git status', 'git show', 'git ls-files', 'git blame'];
const AGY_READ = {
  allow: ['read_file(*)', 'read_url(*)', ...agyCommands(...AGY_LOOK)],
  deny: ['write_file(*)', 'mcp(*)', ...agyCommands('find', 'sed', 'awk', 'rm', 'mv', 'cp', 'touch', 'mkdir', 'tee', 'chmod',
    'node', 'npm', 'npx', 'python3', 'bash', 'sh', 'curl', 'git add', 'git commit', 'git checkout', 'git push')],
};
// agy doesn't take a git worktree under ~/.dami for its workspace, so without a rule for
// the run's own folder it refuses every edit there. Other folders get no rule; agy itself
// still allows /tmp [observed, agy 1.6.3].
const agyWrite = (cwd) => ({ ...AGY_WRITE, allow: [...AGY_WRITE.allow, `write_file(${cwd})`] });
const AGY_WRITE = {
  allow: ['read_file(*)', 'read_url(*)', 'mcp(dami/*)', ...agyCommands(...AGY_LOOK, 'find', 'rg', 'sed', 'awk', 'sort', 'uniq', 'tr',
    'diff', 'stat', 'which', 'printf', 'test', 'true', 'cd', 'mkdir', 'touch', 'cp', 'mv', 'timeout', 'git', 'node', 'npm', 'npx',
    'pnpm', 'yarn', 'bun', 'tsc', 'cargo', 'go', 'python3', 'pytest', 'make')],
  deny: agyCommands('git push', 'rm', 'sudo', 'chmod', 'curl', 'gh'),
};

function agyReply(out) {
  let result;
  try { result = JSON.parse(out); } catch { return { error: `agy gave no JSON result: ${out.trim().slice(-500)}` }; }
  const reply = result.response || '';
  if (result.status && result.status !== 'SUCCESS') return { reply, error: `agy ended ${result.status}: ${result.error || 'no detail'}` };
  if (reply.trim()) return { reply };
  const denied = (result.denied_actions || []).map((d) => d.action).join(', ');
  return { reply, error: denied ? `agy stopped with no reply: it tried a tool with no allow rule (${denied}). Rules: AGY_READ and AGY_WRITE in mcp/agents.js.` : 'agy gave an empty reply.' };
}

// Headless Linux sessions (such as systemd / Remote Control) lack both SSH_CONNECTION
// and a desktop keyring (org.freedesktop.secrets), so agy fails to load the OAuth token
// saved over SSH unless file-based token storage is enabled [observed].
function agyEnv(env = process.env, platform = process.platform) {
  if (platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== undefined) return undefined;
  return { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
}

function command(run, outFile) {
  const write = run.mode === 'write';
  if (run.kind === 'claude') {
    return { args: ['-p', '--output-format', 'text', ...(write ? claudeWriteArgs(run) : claudeReadArgs(run)), ...modelArgs(run)] };
  }
  if (run.kind === 'codex') {
    return {
      args: ['exec', '--skip-git-repo-check', '-s', write ? 'workspace-write' : 'read-only', '-C', run.cwd, '-o', outFile, ...modelArgs(run), '-'],
      replyFile: outFile,
    };
  }
  if (run.kind === 'vibe') return { args: vibeArgs(run, write), env: VIBE_ENV };
  if (run.kind === 'agy') {
    const settings = JSON.stringify({ permissions: write ? agyWrite(run.cwd) : AGY_READ });
    const env = agyEnv();
    return { args: ['--output-format', 'json', '--settings', settings, ...modelArgs(run)], ...(env ? { env } : {}), parse: agyReply };
  }
  return { args: ['run', ...(write ? ['--auto'] : []), ...modelArgs(run)] };
}

// Parallel runs share this machine's cores, so OCR, OpenMP and make start single- or
// two-threaded unless the caller already chose. Worktrees share one cargo target and zig
// cache per host instead of each filling the disk with a private copy; cargo's build lock
// then serialises them, so the Host budget project lock still applies.
const THREAD_LIMITS = { OMP_THREAD_LIMIT: '1', OMP_NUM_THREADS: '1', MAKEFLAGS: '-j2' };
const sharedCaches = () => ({
  CARGO_TARGET_DIR: path.join(os.homedir(), '.cache', 'dami', 'cargo-target'),
  ZIG_GLOBAL_CACHE_DIR: path.join(os.homedir(), '.cache', 'dami', 'zig'),
});
const threadLimits = (env) => ({ ...THREAD_LIMITS, ...sharedCaches(), ...env });

module.exports = { AGY_MODEL, KINDS, VIBE_MODEL, agyEnv, command, threadLimits, which };
