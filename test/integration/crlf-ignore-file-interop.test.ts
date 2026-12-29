/**
 * Cross-tool interop — how a line of an ignore file is read: the final CR, a NUL, blanks and
 * trailing spaces, in the four places git reads ignore rules from. The verdict, the line number
 * and the pattern are compared with live `git check-ignore -v` and with the pinned answer.
 *
 * @proves
 *   surface:        isIgnored, status, checkout
 *   bucket:         cross-tool-interop
 *   unique:         a line of an ignore file that ends in CRLF, holds a NUL or holds only blanks is read as git reads it, in every ignore source
 *   interopSurface: isIgnored
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import type { FilePath } from '../../src/domain/objects/object-id.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  hashBlob,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';

const GITIGNORE = '.gitignore';
const DIRECTORY = 'dir';
const DIRECTORY_WITH_SLASH = `${DIRECTORY}/`;
const ROOT = '.';
/** The exit code of `git check-ignore` that answered and found no path ignored; above it, git failed. */
const NO_PATH_IGNORED = 1;
const LAST_CONTROL_CHARACTER = '\x1f';
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);
const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);

/** The last rule that matches a path, as git names it: a pattern in `!` leaves the path not ignored. */
interface Rule {
  readonly line: number;
  readonly pattern: string;
}

interface LineRow {
  readonly title: string;
  readonly text: string;
  readonly path: string;
  readonly rule: Rule | undefined;
}

const row = (title: string, text: string, asked: string, rule?: readonly [number, string]) => ({
  title,
  text,
  path: asked,
  rule: rule === undefined ? undefined : { line: rule[0], pattern: rule[1] },
});

/** The file that a line made only of `blank` names. */
const blankRow = (title: string, line: string, blank: string): LineRow =>
  row(title, `${line}\n`, blank, [1, blank]);

const LINE_ROWS: ReadonlyArray<LineRow> = [
  row('a final CR is cut', 'foo\r\n', 'foo', [1, 'foo']),
  row('a cut CR is not of the pattern', 'foo\r\n', 'foo\r'),
  row('the spaces before a final CR are cut', 'foo  \r\n', 'foo', [1, 'foo']),
  row('an escaped space before a final CR stays', 'foo\\ \r\n', 'foo ', [1, 'foo\\ ']),
  row('a CR before trailing spaces stays', 'foo\r  \n', 'foo\r', [1, 'foo\r']),
  row('one CR of two is cut', 'foo\r\r\n', 'foo\r', [1, 'foo\r']),
  row('two CRs are not both kept', 'foo\r\r\n', 'foo\r\r'),
  row('an escaped final CR is cut, plain name', 'foo\\\r\n', 'foo'),
  row('an escaped final CR is cut, name in CR', 'foo\\\r\n', 'foo\r'),
  row('an escaped final CR is cut, name in backslash', 'foo\\\r\n', 'foo\\'),
  row('an escaped CR before a final one stays', 'foo\\\r\r\n', 'foo\r', [1, 'foo\\\r']),
  row('a final CR with no LF after it is cut', 'bar\nfoo\r', 'foo', [2, 'foo']),
  row('an inner CR stays', 'fo\ro\n', 'fo\ro', [1, 'fo\ro']),
  row('a CR ends no line, second name', 'foo\rbar\r', 'foo'),
  row('a CR ends no line, whole text', 'foo\rbar\r', 'foo\rbar', [1, 'foo\rbar']),
  row('a directory pattern keeps its slash last', 'dir/\r\n', DIRECTORY, [1, 'dir/']),
  row('a negation is read in CRLF', '*\r\n!foo\r\n', 'foo', [2, '!foo']),
  row('a wildcard before a negation is read in CRLF', '*\r\n!foo\r\n', 'bar', [1, '*']),
  row('an anchored pattern matches at the root', '/foo\r\n', 'foo', [1, '/foo']),
  row('an anchored pattern matches nowhere else', '/foo\r\n', 'dir/foo'),
  row('a comment is skipped', '#foo\r\n', '#foo'),
  row('a line of one CR keeps its number', '\r\n\r\nfoo\r\n', 'foo', [3, 'foo']),
  row('a byte order mark is cut', `${BYTE_ORDER_MARK}foo\r\n`, 'foo', [1, 'foo']),
  row('a set holds a CR', 'foo[\r]\n', 'foo\r', [1, 'foo[\r]']),
  row('a question mark matches a CR', 'foo?\n', 'foo\r', [1, 'foo?']),
  row('a tab before a final CR stays', 'foo\t\r\n', 'foo\t', [1, 'foo\t']),
  blankRow('a tab alone is a pattern', '\t', '\t'),
  blankRow('a vertical tab alone is a pattern', '\v', '\v'),
  blankRow('a form feed alone is a pattern', '\f', '\f'),
  blankRow('a no-break space alone is a pattern', NO_BREAK_SPACE, NO_BREAK_SPACE),
  blankRow('a line separator alone is a pattern', LINE_SEPARATOR, LINE_SEPARATOR),
  blankRow('a CR before a space is a pattern', '\r ', '\r'),
  blankRow('a CR before a final CR is a pattern', '\r\r', '\r'),
  row('a NUL ends the line', 'foo\0x\n', 'foo', [1, 'foo']),
  row('a NUL ends the line in CRLF', 'foo\0x\r\n', 'foo', [1, 'foo']),
  row('the spaces before a NUL are cut', 'foo \0x\n', 'foo', [1, 'foo']),
  row('a CR before a NUL stays', 'foo\r\0x\r\n', 'foo\r', [1, 'foo\r']),
];

/** The index is left out: git skips a path that covers a tracked one, and the root covers all. */
const ROOT_ROWS: ReadonlyArray<LineRow> = [
  row('a line of one CR matches the root', '\r\n', ROOT, [1, '']),
  row('a line of spaces matches the root', '  \n', ROOT, [1, '']),
  row('a line of spaces and a CR matches the root', '  \r\n', ROOT, [1, '']),
  row('a line that starts with a NUL matches the root', '\0#\n', ROOT, [1, '']),
  row('the last empty pattern wins at the root', '*\r\n\r\n', ROOT, [2, '']),
  row('an empty pattern matches no name', '*\r\n\r\n', 'foo', [1, '*']),
  row('an empty negation wins at the root', '*\r\n!\r\n', ROOT, [2, '!']),
  row('an empty negation matches no name', '*\r\n!\r\n', 'foo', [1, '*']),
  row('an empty pattern matches a final slash', '\r\n', DIRECTORY_WITH_SLASH, [1, '']),
  row('an empty pattern matches no directory name', '\r\n', DIRECTORY),
  row('a leading directory decides before an empty negation', '*\r\n!\r\n', DIRECTORY_WITH_SLASH, [
    1,
    '*',
  ]),
];

interface Source {
  readonly source: string;
  readonly rows: ReadonlyArray<LineRow>;
  readonly write: (repo: string, text: string) => void;
}

const excludesPathOf = (repo: string): string => path.join(repo, '.git', 'global-excludes');

const SOURCES: ReadonlyArray<Source> = [
  {
    source: '.gitignore',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => writeFileSync(path.join(repo, GITIGNORE), text),
  },
  {
    source: 'info/exclude',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => writeFileSync(path.join(repo, '.git', 'info', 'exclude'), text),
  },
  {
    source: 'core.excludesFile',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => {
      writeFileSync(excludesPathOf(repo), text);
      git(repo, 'config', 'core.excludesFile', excludesPathOf(repo));
    },
  },
  {
    source: 'the index, for a skip-worktree .gitignore',
    rows: LINE_ROWS,
    write: (repo, text) => {
      const entry = `100644,${hashBlob(repo, text)},${GITIGNORE}`;
      git(repo, 'update-index', '--add', '--cacheinfo', entry);
      git(repo, 'update-index', '--skip-worktree', GITIGNORE);
    },
  },
];

/** Windows reads a backslash as a separator, and has no name with a control character or a final space. */
const isNameHere = (name: string): boolean =>
  POSIX ||
  !(name.endsWith(' ') || [...name].some((c) => c <= LAST_CONTROL_CHARACTER || c === '\\'));

/** `-v -n -z` prints the source, the line, the pattern and the path, each ended by a NUL, for every path asked. */
const gitRule = (repo: string, asked: string): Rule | undefined => {
  const { stdout, stderr, exitCode } = tryRunGitWithExit(
    ['-C', repo, 'check-ignore', '-v', '-n', '-z', '--stdin'],
    { input: `${asked}\0` },
  );
  const [file, line, pattern = '', answered] = stdout.split('\0');
  if (exitCode > NO_PATH_IGNORED || answered !== asked) {
    throw new Error(`git check-ignore gave no answer, exit ${exitCode}: ${stderr}`);
  }
  return file === '' ? undefined : { line: Number(line), pattern };
};

interface Verdict {
  readonly ignored: boolean;
  /** The rule that ignores the path; a negation is not reported. */
  readonly rule: Rule | undefined;
}

const verdictOf = (rule: Rule | undefined): Verdict =>
  rule === undefined || rule.pattern.startsWith('!')
    ? { ignored: false, rule: undefined }
    : { ignored: true, rule };

const DIRECTORIES: ReadonlyArray<string> = [ROOT, DIRECTORY, DIRECTORY_WITH_SLASH];

const tsgitVerdict = async (repo: Repository, asked: string): Promise<Verdict> => {
  const isDirectory = DIRECTORIES.includes(asked);
  const [match] = await repo.primitives.isIgnored([{ path: asked as FilePath, isDirectory }]);
  if (match === undefined) throw new Error('isIgnored gave no answer');
  const { ignored, source } = match;
  return { ignored, rule: source && { line: source.line, pattern: source.pattern } };
};

const withRepository = async <T>(
  dir: string,
  act: (repo: Repository) => Promise<T>,
): Promise<T> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await act(repo);
  } finally {
    await repo.dispose();
  }
};

const checkoutOtherThenStatus = async (repo: Repository) => {
  await repo.checkout({ rev: 'other' });
  return repo.status();
};

const refusalOfCheckout = async (repo: Repository): Promise<unknown> => {
  try {
    await repo.checkout({ rev: 'other' });
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  return expect.unreachable('checkout did not refuse');
};

describe.skipIf(!GIT_AVAILABLE)('the lines of an ignore file, interop', () => {
  let root = '';
  const pairs: PeerPair[] = [];

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-interop-ignore-lines-')));
  });

  afterEach(async () => {
    await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe.each(SOURCES)('Given rules in $source', ({ rows, write }) => {
    let repo = '';

    beforeAll(async () => {
      repo = await mkdtemp(path.join(root, 'repo-'));
      runGit(['init', '-q', '-b', 'main', repo]);
      mkdirSync(path.join(repo, DIRECTORY));
      mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    });

    describe('When isIgnored is asked about a path', () => {
      it.each(rows.filter(({ path: asked }) => isNameHere(asked)))(
        'Then $title, as git check-ignore reports',
        async ({ text, path: asked, rule }) => {
          // Arrange
          write(repo, text);
          const sut = tsgitVerdict;

          // Act
          const result = await withRepository(repo, (opened) => sut(opened, asked));

          // Assert
          expect(gitRule(repo, asked)).toEqual(rule);
          expect(result).toEqual(verdictOf(rule));
        },
      );
    });
  });

  const makeTwins = async (prepare: (dir: string) => void): Promise<PeerPair> => {
    const pair = await makePeerPair('ignore-lines');
    pairs.push(pair);
    initBothRepos(pair.peer, pair.ours);
    for (const dir of [pair.peer, pair.ours]) prepare(dir);
    return pair;
  };

  const commitFile = (dir: string, name: string, text: string): void => {
    writeFileSync(path.join(dir, name), text);
    git(dir, 'add', '-f', '--', name);
    git(dir, 'commit', '-qm', name);
  };

  /** main holds `keep`; `other` holds one file more. */
  const seedOther = (dir: string, name: string, text: string): void => {
    commitFile(dir, 'keep', 'k\n');
    git(dir, 'checkout', '-q', '-b', 'other');
    commitFile(dir, name, text);
    git(dir, 'checkout', '-q', 'main');
  };

  describe('Given core.autocrlf and a branch that adds a .gitignore', () => {
    describe('When checkout writes that file and status runs', () => {
      it('Then the file holds CRs and still ignores what git ignores', async () => {
        // Arrange
        const { peer, ours } = await makeTwins((dir) => {
          seedOther(dir, GITIGNORE, '*.tmp\n');
          git(dir, 'config', 'core.autocrlf', 'true');
          writeFileSync(path.join(dir, 'a.tmp'), 'a\n');
        });
        const sut = checkoutOtherThenStatus;

        // Act
        const result = await withRepository(ours, sut);

        // Assert
        git(peer, 'checkout', '-q', 'other');
        expect(git(peer, 'status', '--porcelain', '-uall')).toBe('');
        expect(result.untracked).toEqual([]);
        for (const dir of [peer, ours]) {
          expect(readFileSync(path.join(dir, GITIGNORE), 'utf8')).toBe('*.tmp\r\n');
        }
      });
    });
  });

  describe.skipIf(!POSIX)('Given an untracked file whose name ends in a CR', () => {
    describe('When checkout brings that name and info/exclude names it without the CR', () => {
      it('Then the checkout is refused and the file is kept, as in git', async () => {
        // Arrange
        const name = 'a.tmp\r';
        const { peer, ours } = await makeTwins((dir) => {
          seedOther(dir, name, 'tracked\n');
          writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'a.tmp\r\n');
          writeFileSync(path.join(dir, name), 'mine\n');
        });
        const sut = refusalOfCheckout;

        // Act
        const result = await withRepository(ours, sut);

        // Assert
        expect(tryRunGitWithExit(['-C', peer, 'checkout', '-q', 'other']).exitCode).toBe(1);
        expect(result).toMatchObject({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: [name],
        });
        for (const dir of [peer, ours]) {
          expect(readFileSync(path.join(dir, name), 'utf8')).toBe('mine\n');
        }
      });
    });
  });
});
