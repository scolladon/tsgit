/**
 * Shared fixtures for the rebase interop suites that watch hooks: a `post-rewrite`
 * logger, a log reader that names created commits by order of appearance (so tools
 * with different committer dates compare), and the git-side drivers for a stop.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const HOOK_LOG = 'hook.log';
const MESSAGE_HOOKS: ReadonlyArray<string> = ['prepare-commit-msg', 'commit-msg'];

const hookScript = (name: string): string => {
  const messageDump = MESSAGE_HOOKS.includes(name)
    ? '{ wc -c < "$1" | tr -d " "; cat "$1"; } >> "$G/hook.log"'
    : ':';
  return [
    '#!/bin/sh',
    'G="$(git rev-parse --git-dir)"',
    `NAME=${name}`,
    '{ printf "%s" "$NAME"; first=1; for a in "$@"; do',
    '  if [ -n "$first" ]; then a="$(basename "$a")"; first=; fi',
    '  printf " %s" "$a"; done; printf "\\n"; } >> "$G/hook.log"',
    messageDump,
    '[ "$NAME" = post-rewrite ] && cat >> "$G/hook.log"',
    '[ -e "$G/hook-stage-$NAME" ] && { echo z > z && git add z; }',
    '[ -e "$G/hook-empty-$NAME" ] && : > "$1"',
    '[ -e "$G/hook-rewrite-$NAME" ] && printf "rewritten by %s" "$NAME" > "$1"',
    '[ -e "$G/hook-append-$NAME" ] && printf \'\\n# a note\\nadded  \\n\\n\' >> "$1"',
    '[ -e "$G/hook-refuse-subject-$NAME" ] && [ "$(head -n1 "$1")" = "$(cat "$G/hook-refuse-subject-$NAME")" ] && exit 1',
    'if [ -e "$G/hook-fail-$NAME" ]; then',
    '  only="$(cat "$G/hook-fail-$NAME")"',
    '  if [ -z "$only" ] || [ "$only" = "$2" ]; then exit 1; fi',
    'fi',
    'exit 0',
    '',
  ].join('\n');
};

/** One logging hook per name: appends `<name> <args, first one basename'd>` (and the message file's size and text) to `<gitdir>/hook.log`. */
export const installHookLog = (dir: string, names: ReadonlyArray<string>): void => {
  for (const name of names) {
    writeFileSync(path.join(dir, '.git', 'hooks', name), hookScript(name), { mode: 0o755 });
  }
};

export const readHookLog = (dir: string): string => {
  const file = path.join(dir, '.git', HOOK_LOG);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

export const truncateHookLog = (dir: string): void => {
  writeFileSync(path.join(dir, '.git', HOOK_LOG), '');
};

export type HookFlag = 'fail' | 'rewrite' | 'stage' | 'empty' | 'append' | 'refuse-subject';

/** The 4th argument is the flag file's content: the source a `fail` matches (`prepare-commit-msg`'s 2nd argument), the subject a `refuse-subject` matches. */
export const setHookFlag = (dir: string, flag: HookFlag, name: string, onlySource = ''): void => {
  writeFileSync(path.join(dir, '.git', `hook-${flag}-${name}`), onlySource);
};

export const clearHookFlags = (dir: string): void => {
  const gitDir = path.join(dir, '.git');
  for (const entry of readdirSync(gitDir)) {
    if (entry.startsWith('hook-')) rmSync(path.join(gitDir, entry));
  }
};

const walkFiles = (base: string, rel = ''): ReadonlyArray<string> =>
  readdirSync(path.join(base, rel), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walkFiles(base, path.join(rel, entry.name))
      : [path.join(rel, entry.name)],
  );

/** Every file under `<gitdir>/<sub>` keyed by its relative path, with its text; empty when the directory is absent. */
export const readDirBytes = (dir: string, sub: string): Record<string, string> =>
  Object.fromEntries(
    existsSync(path.join(dir, '.git', sub))
      ? walkFiles(path.join(dir, '.git', sub)).map((f) => [
          f,
          readFileSync(path.join(dir, '.git', sub, f), 'utf8'),
        ])
      : [],
  );
