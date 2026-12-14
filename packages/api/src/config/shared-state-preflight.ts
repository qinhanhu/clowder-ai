/**
 * Shared State Preflight Check
 *
 * Vendor-agnostic check: are there unpushed shared-state file commits?
 * Called from invoke-single-cat.ts before dispatching ANY cat (Claude/Codex/Gemini).
 *
 * Shared state files (must match .githooks/pre-commit + shared-rules.md §14):
 *   - docs/ROADMAP.md
 *   - cat-template.json
 *   - cat-config.json
 *
 * On non-main branches (worktrees / feature branches), the **unpushed** check
 * is skipped because the branch inherits committed diffs from main that aren't
 * actionable ("push" doesn't apply to a feature branch). The **uncommitted**
 * check is kept — dirty shared-state files in a worktree are real, not inherited.
 * (Ported from community fix: clowder-ai#325, closes clowder-ai#324)
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { createModuleLogger } from '../infrastructure/logger.js';

const log = createModuleLogger('shared-state-preflight');

const SHARED_STATE_FILES = new Set(['docs/ROADMAP.md', 'cat-template.json', 'cat-config.json']);
const STATUS_PATHS = [...SHARED_STATE_FILES].map((file) => `:(top,literal)${file}`);

const MAIN_BRANCHES = new Set(['main', 'master']);

interface GitExecResult {
  ok: boolean;
  stdout: string;
  exitCode: number | null;
}

function gitExec(args: string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    const child = execFile('git', args, { cwd, encoding: 'utf-8', timeout: 5000 }, (error, stdout) => {
      resolve({
        ok: !error,
        stdout: error ? '' : stdout.trim(),
        exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
      });
    });
    child.stdin?.end();
  });
}

/** Safe git exec — returns trimmed stdout or empty string on failure. */
async function safeExec(cmd: string, args: string[], cwd: string): Promise<string> {
  if (cmd !== 'git') return '';
  return (await gitExec(args, cwd)).stdout;
}

export interface SharedStatePreflightResult {
  ok: boolean;
  unpushedFiles?: string[];
  uncommittedFiles?: string[];
}

/**
 * Return shared-state files that are in local commits ahead of `ref`.
 * Uses rev-list --count to avoid false positives when local is only behind ref
 * and merge-base to avoid false positives when local and ref have diverged
 * (git diff --name-only ref..HEAD is a tree diff, not a commit-range diff).
 */
async function diffUnpushedShared(ref: string, cwd: string): Promise<string[]> {
  const aheadCount = await safeExec('git', ['rev-list', '--count', `${ref}..HEAD`], cwd);
  if (!aheadCount || aheadCount === '0') return [];
  const mergeBase = await safeExec('git', ['merge-base', 'HEAD', ref], cwd);
  const diffBase = mergeBase || ref;
  const raw = await safeExec('git', ['diff', '--name-only', `${diffBase}..HEAD`], cwd);
  if (!raw) return [];
  return raw.split('\n').filter((file) => SHARED_STATE_FILES.has(file));
}

const inFlight = new Map<string, Promise<SharedStatePreflightResult>>();

/** Concurrent members share a read only while Git is running. The next turn sees new edits. */
export function checkSharedStatePreflight(projectRoot: string): Promise<SharedStatePreflightResult> {
  const root = resolve(projectRoot);
  const pending = inFlight.get(root);
  if (pending) return pending;
  const result = readSharedState(root).finally(() => inFlight.delete(root));
  inFlight.set(root, result);
  return result;
}

async function readSharedState(projectRoot: string): Promise<SharedStatePreflightResult> {
  try {
    // One read returns branch, staged and unstaged state. Avoid refreshing the user's
    // index, walking untracked files or computing divergence for feature branches.
    const status = await gitExec(
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v2',
        '--branch',
        '--no-ahead-behind',
        '--no-renames',
        '--untracked-files=no',
        '-z',
        '--',
        ...STATUS_PATHS,
      ],
      projectRoot,
    );
    if (!status.ok) {
      log.info({ projectRoot, exitCode: status.exitCode }, 'skip shared-state check (git status unavailable)');
      return { ok: true };
    }

    // With renames disabled porcelain v2 emits a single ordinary (1) or unmerged (u)
    // record per tracked path. Only the three literal, space-free paths can match.
    const records = status.stdout.split('\0');
    const head = records.find((line) => line.startsWith('# branch.head '))?.slice('# branch.head '.length);
    const currentBranch = head === '(detached)' ? '' : head;
    const uncommittedShared = records
      .filter((line) => line.startsWith('1 ') || line.startsWith('u '))
      .map((line) => line.slice(line.lastIndexOf(' ') + 1))
      .filter((file) => SHARED_STATE_FILES.has(file));

    // Check unpushed commits touching shared state.
    // On feature branches / worktrees, skip: the branch inherits committed diffs
    // from main that aren't actionable. Enforced at merge-gate (L3) instead.
    let unpushedShared: string[] = [];
    const isMainBranch = !currentBranch || MAIN_BRANCHES.has(currentBranch);

    if (isMainBranch) {
      const upstream = await safeExec('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], projectRoot);
      if (upstream) {
        unpushedShared = await diffUnpushedShared(upstream, projectRoot);
      } else {
        // No upstream — try origin/<branch>, then fall back to origin/main merge-base
        const branch = currentBranch;
        if (branch) {
          const remoteBranch = await safeExec('git', ['rev-parse', '--verify', `origin/${branch}`], projectRoot);
          if (remoteBranch) {
            unpushedShared = await diffUnpushedShared(`origin/${branch}`, projectRoot);
          } else {
            const mergeBase = await safeExec('git', ['merge-base', 'HEAD', 'origin/main'], projectRoot);
            if (mergeBase) {
              unpushedShared = await diffUnpushedShared(mergeBase, projectRoot);
            }
          }
        }
      }
    } else {
      log.debug({ projectRoot, branch: currentBranch }, 'skip unpushed check (non-main branch)');
    }

    const hasIssue = uncommittedShared.length > 0 || unpushedShared.length > 0;
    return {
      ok: !hasIssue,
      ...(uncommittedShared.length > 0 ? { uncommittedFiles: [...new Set(uncommittedShared)] } : {}),
      ...(unpushedShared.length > 0 ? { unpushedFiles: [...new Set(unpushedShared)] } : {}),
    };
  } catch (error) {
    log.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'fail-open on internal preflight error',
    );
    // Git not available or other error — don't block
    return { ok: true };
  }
}
