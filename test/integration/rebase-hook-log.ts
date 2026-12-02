/**
 * Shared fixtures for the rebase interop suites that watch hooks: a `post-rewrite`
 * logger, a log reader that names created commits by order of appearance (so tools
 * with different committer dates compare), and the git-side drivers for a stop.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const FIXED_DATE = '1700000000 +0000';
const HEADER_PREFIX = '== ';

const dated = (): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
  GIT_EDITOR: 'true',
});

/** Installs a `post-rewrite` hook that appends `== <argv1>` then its stdin to `<gitdir>/<out>`. */
export const installPostRewriteLog = (dir: string, out = 'post-rewrite.out'): void => {
  const hook = path.join(dir, '.git', 'hooks', 'post-rewrite');
  writeFileSync(
    hook,
    `#!/bin/sh\n{ echo "== $1"; cat; } >> "$(git rev-parse --git-dir)/${out}"\n`,
    { mode: 0o755 },
  );
};

/**
 * The hook's calls as `[header, ...mapped lines]` groups, every object id named by the
 * order it first appears so tools with different committer dates compare.
 */
export const rewriteGroups = (
  dir: string,
  out = 'post-rewrite.out',
): ReadonlyArray<ReadonlyArray<string>> => {
  const lines = readFileSync(path.join(dir, '.git', out), 'utf8')
    .trim()
    .split('\n');
  const seen: string[] = [];
  const named = (oid: string): string => {
    if (!seen.includes(oid)) seen.push(oid);
    return `<${seen.indexOf(oid)}>`;
  };
  const groups: string[][] = [];
  for (const line of lines) {
    if (line.startsWith(HEADER_PREFIX)) {
      groups.push([line]);
      continue;
    }
    const [source, target] = line.split(' ');
    groups[groups.length - 1]?.push(`${named(source as string)} -> ${named(target as string)}`);
  }
  return groups;
};

/** `git rebase --continue|--skip` under the fixed clock and a no-op editor. */
export const gitRebaseStep = (dir: string, step: '--continue' | '--skip') =>
  tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', step], { env: dated() });

/** `git rebase -i <upstream>` with the prepared todo lines substituted for the generated todo; `editor` answers each message prompt. */
export const gitRebaseTodo = (
  dir: string,
  upstream: string,
  todo: ReadonlyArray<string>,
  editor = 'true',
) => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'tsgit-rebase-todo-'));
  try {
    const file = path.join(scratch, 'todo');
    writeFileSync(file, `${todo.join('\n')}\n`);
    return tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', '-i', upstream], {
      env: { ...dated(), GIT_EDITOR: editor, GIT_SEQUENCE_EDITOR: `cp ${file}` },
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};
