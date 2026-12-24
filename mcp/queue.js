const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { nextId, withState } = require('./store');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function makeWorktree(cwd, dir, id) {
  const tree = path.join(dir, 'worktrees', id);
  const branch = `dami/${id}`;
  const r = spawnSync('git', ['-C', cwd, 'worktree', 'add', '-b', branch, tree], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`Could not create a worktree: ${r.stderr.trim()}`);
  return { tree, branch };
}

// Takes back a worktree nothing has run in yet. Git refuses if it holds work.
function dropWorktree(cwd, { tree, branch }) {
  spawnSync('git', ['-C', cwd, 'worktree', 'remove', tree], { windowsHide: true });
  spawnSync('git', ['-C', cwd, 'branch', '-d', branch], { windowsHide: true });
}

function processStat(pid) {
  if (process.platform !== 'linux') return null;
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(' '); } catch { return null; }
}

function startTime(pid) {
  return processStat(pid)?.[19] || null;
}

function alive(pid, start) {
  try {
    process.kill(pid, 0);
    const stat = processStat(pid);
    // An orphan can remain a zombie until its new parent reaps it.
    return !stat || (stat[0] !== 'Z' && (!start || stat[19] === start));
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// The ids of the queued runs, first come first. Runs asked for in the same
// millisecond keep the order they were stored in.
function queue(state) {
  return Object.keys(state.runs)
    .filter((id) => state.runs[id].status === 'running' && state.runs[id].phase === 'queued')
    .sort((a, b) => state.runs[a].submitted - state.runs[b].submitted);
}

function busyCap(runs, env = process.env) {
  const busy = Object.values(runs).filter((r) => r.status === 'running' && r.phase !== 'queued').length;
  const cap = Math.min(3, Number(env.DAMI_MAX_PARALLEL) > 0 ? Math.floor(Number(env.DAMI_MAX_PARALLEL)) : 3);
  return { busy, cap };
}

function probe(dir, id) {
  if (process.env.DAMI_HOST_CHECK === '0') return { start: true };
  if (process.env.DAMI_FOOTPRINT !== '0') {
    const r = spawnSync('footprint', ['admit', '--json', '--pid', String(process.pid), '--id', `${dir}/${id}`], { timeout: 500, maxBuffer: 4096, encoding: 'utf8' });
    try {
      const answer = r.status === 0 && JSON.parse(r.stdout);
      if (answer && answer.v === 1 && answer.decision === 'start') return { start: true, lease: answer.lease };
      if (answer && answer.v === 1 && answer.decision === 'wait') return { start: false, reason: answer.reason, delay: answer.retry_ms || 2000 };
    } catch { /* use the local check */ }
  }
  try {
    require('./tools').admit(0);
    return { start: true };
  } catch (error) {
    const reason = /active/.test(error.message) ? 'capacity' : /disk/.test(error.message) ? 'disk' : 'busy';
    return { start: false, reason, delay: 2000 };
  }
}

function waitTurn(dir, id) {
  const poll = Number(process.env.DAMI_QUEUE_POLL_MS);
  const pause = (ms) => sleep(poll > 0 ? Math.min(ms, poll) : ms);
  for (;;) {
    const result = withState(dir, (state) => {
      const run = state.runs[id];
      if (!run || run.status !== 'running' || run.phase !== 'queued') return { done: true };
      const now = Date.now();
      for (const [, r] of Object.entries(state.runs)) {
        if (r.status !== 'running') continue;
        if (r.phase === 'queued') {
          if (now >= r.deadline) retire(state, r, 'timed-out', 'Run never started before its queue deadline.', now);
          else if (r.workerPid ? !alive(r.workerPid, r.workerStart) : now - r.submitted >= 30000) retire(state, r, 'failed', 'Queued worker exited before starting.', now);
        } else if (r.workerPid && !alive(r.workerPid, r.workerStart)) {
          if (r.phase === 'executing' && r.pid && alive(r.pid, r.agentStart)) continue;
          retire(state, r, 'failed', 'Worker exited before finishing.', now);
        }
      }
      if (run.status !== 'running' || run.phase !== 'queued') return { done: true };
      const line = queue(state);
      line.forEach((other, index) => { state.runs[other].position = index + 1; });
      const { busy, cap } = busyCap(state.runs);
      return line[0] === id && busy < cap ? { ready: true } : { wait: true };
    });
    if (result.done) return null;
    if (result.ready) {
      const admission = probe(dir, id);
      if (!admission.start) {
        withState(dir, (state) => { if (state.runs[id]?.phase === 'queued') state.runs[id].reason = admission.reason || 'starting'; });
        pause(Math.max(100, Math.min(2000, admission.delay))); continue;
      }
      const next = withState(dir, (state) => {
        const run = state.runs[id];
        if (!run || run.status !== 'running' || run.phase !== 'queued') return 'done';
        const { busy, cap } = busyCap(state.runs);
        if (queue(state)[0] !== id || busy >= cap) return 'wait';
        run.phase = 'starting';
        return 'started';
      });
      if (next === 'started') return { lease: admission.lease };
      releaseLease(admission.lease);
      if (next === 'done') return null;
    }
    pause(2000 + Math.floor(Math.random() * 501));
  }
}

function retire(state, run, status, error, now) {
  Object.assign(run, { status, error, ended: now });
  delete run.phase;
  const id = Object.entries(state.runs).find(([, value]) => value === run)?.[0];
  if (id) state.messages.push({ id: nextId(state, 'm'), from: 'hub', to: run.from, at: now, readBy: [], text: `${run.kind} run ${id} ${status}:\n${error}` });
}

function releaseLease(lease) {
  if (lease) spawnSync('footprint', ['admit', '--json', '--release', lease], { timeout: 500, maxBuffer: 4096, encoding: 'utf8' });
}

module.exports = { busyCap, dropWorktree, makeWorktree, probe, queue, releaseLease, startTime, waitTurn };
