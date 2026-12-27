/** Repositories with room for worktrees beside them, and what git and tsgit leave when one is refused. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_SPAWN_TIMEOUT_MS, runGit } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, write } from './rebase-patch-fixtures.js';

export const ESCAPED = 'w\uDCE9';
/** Node cannot pass a raw byte in `argv`; a shell can. */
export const RAW_WORD = `"$(printf 'w\\351')"`;

export const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-worktree-')));
let made = 0;

/** A directory holding the repository `repo`, with room for its worktrees beside it. */
export const seedSite = (): string => {
  made += 1;
  const site = path.join(root, `s${made}`);
  const repo = path.join(site, 'repo');
  mkdirSync(site);
  runGit(['init', '-q', '-b', 'main', repo], { env: DATED_ENV });
  git(repo, 'config', 'user.name', 'A');
  git(repo, 'config', 'user.email', 'a@x');
  write(repo, 'c', 'x\n');
  commitAll(repo, 'base');
  return site;
};

/** git's exit code for `script`, run in the repository of `site`. */
export const gitExitOf = (site: string, script: string): number | null =>
  spawnSync('sh', ['-c', script], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  }).status;

/** The entries beside and in the work tree, the admin directory when there is one, and the refs. */
export const stateOf = (site: string) => {
  const repo = path.join(site, 'repo');
  const admin = path.join(repo, '.git/worktrees');
  return {
    site: readdirSync(site).sort(),
    worktree: readdirSync(repo).sort(),
    admin: existsSync(admin) ? readdirSync(admin, { recursive: true }).sort() : undefined,
    refs: git(repo, 'for-each-ref'),
    status: git(repo, 'status', '--porcelain'),
  };
};

/** A command git and tsgit each refuse, after `seed` ran in the repository. */
export interface Refusal {
  readonly label: string;
  readonly seed: (repo: string) => void;
  readonly theirs: string;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

export const seeded = (row: Refusal): string => {
  const site = seedSite();
  row.seed(path.join(site, 'repo'));
  return site;
};

/** What tsgit throws for the row, run in the repository of `site`. */
export const refusalOf = async (row: Refusal, site: string): Promise<unknown> => {
  const sut = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    await row.ours(sut, site);
    return expect.unreachable();
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  } finally {
    await sut.dispose();
  }
};
