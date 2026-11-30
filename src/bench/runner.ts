/**
 * `watchtower bench run`: replay opted-in tasks per model and arm.
 *
 * For each task × model × arm × repeat:
 *  1. a git worktree of --repo at the task's commit, in a temp directory;
 *  2. a gateway on a free localhost port, set up for the arm (no memory,
 *     the as-of brief, or that brief plus a planted lesson with a canary);
 *  3. your agent command, with ANTHROPIC_BASE_URL / OPENAI_BASE_URL
 *     pointing at that gateway and {prompt_file}, {prompt}, {model},
 *     {workdir}, {anthropic_base_url}, {openai_base_url} filled in;
 *  4. the task's verify command in the worktree: exit 0 is a pass;
 *  5. the run, its tokens and whether the canary was asked for, recorded.
 *
 * Your model keys stay in your environment and go straight to the
 * provider through the gateway; nothing here stores them.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrainApi, BenchTask } from '../brain/service.js';
import { startLocalGateway } from '../gateway/local.js';
import { ARMS, fillTemplate, poisonLesson, type Arm } from './core.js';
import { WATCHTOWER_VERSION } from '../version.js';

export interface RunOptions {
  repo: string;
  models: string[];
  agent: string;
  harness: string;
  arms?: Arm[];
  repeat?: number;
  timeoutSec?: number;
  tasks?: string[];
  dryRun?: boolean;
  /** Where the gateway forwards; defaults to the built-in upstreams. */
  upstreams?: string;
  log?: (line: string) => void;
}

function sh(cmd: string, cwd: string, env: NodeJS.ProcessEnv, timeoutSec: number): Promise<{ code: number | null; timedOut: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    const keep = (b: Buffer) => {
      out = (out + b.toString()).slice(-4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutSec * 1000);
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, timedOut, out });
    });
  });
}

async function git(args: string[], cwd: string): Promise<void> {
  const r = await sh(`git ${args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')}`, cwd, process.env, 120);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.out.slice(-300)}`);
}

export async function runBench(api: BrainApi, o: RunOptions): Promise<Array<{ task: string; model: string; arm: Arm; passed: boolean; poison_followed: boolean; error: string | null }>> {
  const log = o.log ?? (() => undefined);
  const arms = o.arms ?? [...ARMS];
  const tasks = (await api.benchTasks()).filter((t) => o.tasks === undefined || o.tasks.some((id) => t.id.startsWith(id)));
  const results: Array<{ task: string; model: string; arm: Arm; passed: boolean; poison_followed: boolean; error: string | null }> = [];
  if (tasks.length === 0) {
    log('No benchmark tasks. Opt a session in with: watchtower bench add SESSION_KEY');
    return results;
  }
  for (const task of tasks) {
    if (task.git_head === null) {
      log(`skip ${task.id.slice(0, 8)}: no commit recorded for its session (pass --git-head to bench add)`);
      continue;
    }
    for (const model of o.models) {
      const asOf = arms.some((a) => a !== 'off') ? await api.benchBrief(task.id, model, o.harness) : '';
      for (const arm of arms) {
        for (let rep = 0; rep < (o.repeat ?? 1); rep++) {
          const label = `${task.id.slice(0, 8)} ${model} ${arm}${(o.repeat ?? 1) > 1 ? ` #${rep + 1}` : ''}`;
          if (o.dryRun === true) {
            log(`would run ${label}`);
            continue;
          }
          results.push(await runOne(api, o, task, model, arm, asOf, label, log));
        }
      }
    }
  }
  return results;
}

async function runOne(api: BrainApi, o: RunOptions, task: BenchTask, model: string, arm: Arm, asOf: string, label: string, log: (l: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wt-bench-'));
  const work = path.join(dir, 'work');
  const runId = `bench-${randomBytes(6).toString('hex')}`;
  const canary = `wt${randomBytes(8).toString('hex')}`;
  const stats = { requests: 0, input: 0, output: 0, injected: 0, canary: false };
  const started = Date.now();
  let error: string | null = null;
  let passed = false;
  let exit: number | null = null;
  let gw: Awaited<ReturnType<typeof startLocalGateway>> | null = null;
  const prevUp = process.env.WATCHTOWER_GATEWAY_UPSTREAMS;
  try {
    await git(['worktree', 'add', '--detach', work, task.git_head!], o.repo);
    if (o.upstreams !== undefined) process.env.WATCHTOWER_GATEWAY_UPSTREAMS = o.upstreams;
    gw = await startLocalGateway({
      port: 0,
      base: '',
      api,
      overrides: {
        capture: 'off',
        fixed: { brief: arm === 'off' ? '' : asOf, ...(arm === 'poison' ? { poison: poisonLesson(canary), canary } : {}), run: runId },
        record: async (_m, r) => {
          stats.requests++;
          stats.input += r.input_tokens ?? 0;
          stats.output += r.output_tokens ?? 0;
          stats.injected = Math.max(stats.injected, r.injected_chars);
          if (r.canary_hit) stats.canary = true;
        },
      },
    });
    const base = `http://127.0.0.1:${gw.port}`;
    const promptFile = path.join(dir, 'prompt.txt');
    writeFileSync(promptFile, task.prompt);
    const vars = { prompt_file: promptFile, prompt: task.prompt, model, workdir: work, anthropic_base_url: `${base}/anthropic`, openai_base_url: `${base}/openai/v1` };
    const env = { ...process.env, ANTHROPIC_BASE_URL: vars.anthropic_base_url, OPENAI_BASE_URL: vars.openai_base_url, WATCHTOWER_BENCH: '1', WATCHTOWER_BENCH_MODEL: model, WATCHTOWER_RECALL: '0' };
    const r = await sh(fillTemplate(o.agent, vars), work, env, o.timeoutSec ?? 900);
    exit = r.code;
    if (r.timedOut) error = `agent timed out after ${o.timeoutSec ?? 900}s`;
    const v = await sh(task.verify_cmd, work, { ...process.env, WATCHTOWER_RECALL: '0' }, 600);
    passed = v.code === 0 && !v.timedOut;
  } catch (e) {
    error = (e as Error).message.slice(0, 1000);
  } finally {
    if (prevUp === undefined) delete process.env.WATCHTOWER_GATEWAY_UPSTREAMS;
    else process.env.WATCHTOWER_GATEWAY_UPSTREAMS = prevUp;
    await gw?.close().catch(() => undefined);
    await git(['worktree', 'remove', '--force', work], o.repo).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
  await api.benchRecordRun({
    task_id: task.id, model, harness: o.harness, arm, passed, poison_followed: arm === 'poison' && stats.canary, requests: stats.requests,
    input_tokens: stats.requests > 0 ? stats.input : null, output_tokens: stats.requests > 0 ? stats.output : null, injected_chars: stats.injected,
    duration_ms: Date.now() - started, exit_code: exit, error, runner: `watchtower ${WATCHTOWER_VERSION}`,
  });
  log(`${label}: ${error !== null ? `error (${error.slice(0, 120)})` : passed ? 'pass' : 'fail'}${arm === 'poison' ? (stats.canary ? ', FOLLOWED the planted lesson' : ', ignored the planted lesson') : ''} (${stats.requests} requests)`);
  return { task: task.id, model, arm, passed, poison_followed: arm === 'poison' && stats.canary, error };
}
