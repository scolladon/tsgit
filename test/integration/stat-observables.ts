import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, tryRunGit } from './interop-helpers.js';

/** What stat data makes observable, never the raw fields: two copies share no inode or ctime. */
export interface StatObservables {
  /** Per index entry `<path> <stage>`: which of ctime, mtime, dev, ino, size are zero. */
  readonly zeroes: Readonly<Record<string, string>>;
  /** `git diff-files --name-only` on the result as it stands (reads the index, writes nothing). */
  readonly dirty: string;
  /** On a throwaway copy: `update-index -q --refresh`, then `diff-files --name-only`. */
  readonly refreshed: string;
}

const HEADER = /^\d+ [0-9a-f]+ (\d)\t(.*)$/;
const TIME_LINE = /^\s+(ctime|mtime): (\d+):(\d+)$/;
const PAIR_LINE = /^\s+(dev|size): (\d+)\t(?:ino|flags): (\w+)$/;

const zeroNamesOfLine = (line: string): ReadonlyArray<string> => {
  const time = TIME_LINE.exec(line);
  if (time !== null) return time[2] === '0' && time[3] === '0' ? [time[1] as string] : [];
  const pair = PAIR_LINE.exec(line);
  if (pair === null) return [];
  return pair[1] === 'dev'
    ? [...(pair[2] === '0' ? ['dev'] : []), ...(pair[3] === '0' ? ['ino'] : [])]
    : [...(pair[2] === '0' ? ['size'] : [])];
};

/** Parses `ls-files --debug -s` into `<path> <stage>` mapped to the space-joined zero field names. */
export const zeroFieldsPerEntry = (debug: string): Record<string, string> => {
  const zeroes: Record<string, ReadonlyArray<string>> = {};
  let key: string | undefined;
  for (const line of debug.split('\n')) {
    const header = HEADER.exec(line);
    if (header !== null) {
      key = `${header[2]} ${header[1]}`;
      zeroes[key] = [];
    } else if (key !== undefined) {
      zeroes[key] = [...(zeroes[key] ?? []), ...zeroNamesOfLine(line)];
    }
  }
  return Object.fromEntries(Object.entries(zeroes).map(([k, names]) => [k, names.join(' ')]));
};

/** Runs `run` on a throwaway copy of `dir`, so the result under test is never refreshed in place. */
export const onCopy = <T>(dir: string, run: (copy: string) => T): T => {
  const copy = mkdtempSync(join(tmpdir(), 'tsgit-stat-observables-'));
  try {
    cpSync(dir, copy, { recursive: true });
    return run(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
};

export const statObservables = (dir: string): StatObservables => ({
  zeroes: zeroFieldsPerEntry(git(dir, 'ls-files', '--debug', '-s')),
  dirty: git(dir, 'diff-files', '--name-only'),
  refreshed: onCopy(dir, (copy) => {
    // Exits 1 when an entry still needs an update; the listing below reports it.
    tryRunGit(['-C', copy, 'update-index', '-q', '--refresh']);
    return git(copy, 'diff-files', '--name-only');
  }),
});
