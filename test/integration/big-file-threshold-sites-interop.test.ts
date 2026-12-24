/**
 * Cross-tool interop — a malformed `core.bigFileThreshold` at git's data
 * sites. git reads the key lazily (last entry wins) only where it is about to
 * hash a regular working-tree file or weigh an object's content, so the same
 * command refuses or runs depending on the repository's state: a racy index
 * entry is hashed, a stat-clean one is not; a packed blob is streamed, a
 * loose one is not. Each row runs real git and tsgit on twin repositories and
 * rebuilds git's fatal line from tsgit's structured error data.
 *
 * @proves
 *   surface:        repo-state
 *   bucket:         cross-tool-interop
 *   unique:         a malformed core.bigFileThreshold refuses exactly where git reads it, per repository state
 *   interopSurface: add, archive, catFile, diff, maintenance, packObjects, show, status
 */
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository, type Repository, type TsgitErrorData } from '../../src/index.node.js';
import { GIT_AVAILABLE, revParseStdout, runGit, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 30_000;
const LONG_AGO = new Date('2000-01-01T00:00:00Z');
const MALFORMED = '[core]\n\tbigFileThreshold = x\n';

interface RepoState {
  /** The index file predates its entries, so git hashes every stat-matching file. */
  readonly racy: boolean;
  /** Every object lives in one pack instead of loose. */
  readonly packed: boolean;
}

let root: string;
let count = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-big-file-sites-')));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const commitFile = (dir: string, name: string): void => {
  writeFileSync(path.join(dir, name), `content ${name}\n`);
  runGit(['-C', dir, 'add', name]);
  runGit(['-C', dir, 'commit', '-qm', name]);
};

/** Two commits (`f1.txt`, then `f2.txt`), in `state`, under a malformed threshold. */
const repoIn = (state: RepoState): string => {
  count += 1;
  const dir = path.join(root, `repo-${count}`);
  runGit(['init', '-q', '-b', 'main', dir]);
  commitFile(dir, 'f1.txt');
  commitFile(dir, 'f2.txt');
  if (state.packed) runGit(['-C', dir, 'repack', '-adq']);
  if (state.packed) runGit(['-C', dir, 'prune-packed']);
  if (!state.racy) {
    for (const name of ['f1.txt', 'f2.txt']) utimesSync(path.join(dir, name), LONG_AGO, LONG_AGO);
    runGit(['-C', dir, 'update-index', '-q', '--really-refresh']);
  }
  if (state.racy) utimesSync(path.join(dir, '.git', 'index'), LONG_AGO, LONG_AGO);
  writeFileSync(path.join(dir, '.git', 'config'), MALFORMED, { flag: 'a' });
  return dir;
};

/** git's bad-numeric `fatal:` line, rebuilt from tsgit's refusal; `undefined` for any other. */
const numericFatal = (dir: string, data: TsgitErrorData | undefined): string | undefined => {
  if (data?.code !== 'CONFIG_BAD_NUMERIC_VALUE') return undefined;
  const source = path.relative(dir, data.source);
  return `fatal: bad numeric config value '${data.value}' for '${data.key}' in file ${source}: ${data.reason}\n`;
};

/** git's fatal line, rebuilt from tsgit's refusal; `undefined` when the command ran. */
const tsgitFatal = async (
  dir: string,
  op: (repo: Repository) => Promise<unknown>,
): Promise<string | undefined> => {
  const repo = await openRepository({ cwd: dir });
  try {
    await op(repo);
    return undefined;
  } catch (err) {
    const fatal = numericFatal(dir, (err as { readonly data?: TsgitErrorData }).data);
    if (fatal === undefined) throw err;
    return fatal;
  } finally {
    await repo.dispose();
  }
};

/** git's first `fatal:` line, newline-terminated; a wrapper's own lines follow it. */
const firstFatalLine = (stderr: string): string | undefined => {
  const line = stderr.split('\n').find((candidate) => candidate.startsWith('fatal: '));
  return line === undefined ? undefined : `${line}\n`;
};

interface Row {
  readonly name: string;
  readonly state: RepoState;
  readonly git: ReadonlyArray<string>;
  readonly input?: string;
  /** Working-tree edits applied to both twins before the command runs. */
  readonly prepare?: (dir: string) => void;
  readonly tsgit: (repo: Repository) => Promise<unknown>;
}

const RACY_LOOSE: RepoState = { racy: true, packed: false };
const CLEAN_LOOSE: RepoState = { racy: false, packed: false };
const RACY_PACKED: RepoState = { racy: true, packed: true };
const CLEAN_PACKED: RepoState = { racy: false, packed: true };

/** Engages a required clean driver on every `.txt`, which git streams through. */
const underRequiredDriver = (dir: string): void => {
  writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=d\n');
  writeFileSync(
    path.join(dir, '.git', 'config'),
    '[filter "d"]\n\tclean = cat\n\trequired = true\n',
    {
      flag: 'a',
    },
  );
};

const REQUIRED_DRIVER_ROWS: ReadonlyArray<Row> = [
  {
    name: 'status, racy, under a required clean driver',
    state: RACY_LOOSE,
    prepare: underRequiredDriver,
    git: ['status', '--porcelain'],
    tsgit: (r) => r.status(),
  },
  {
    name: 'add, racy, under a required clean driver',
    state: RACY_LOOSE,
    prepare: underRequiredDriver,
    git: ['add', 'f1.txt'],
    tsgit: (r) => r.add(['f1.txt']),
  },
];

/** Marks every `.txt` with `attribute`, its driver configured by `driver`. */
const underDiffAttribute =
  (attribute: string, driver: string) =>
  (dir: string): void => {
    writeFileSync(path.join(dir, '.git', 'info', 'attributes'), `*.txt ${attribute}\n`);
    writeFileSync(path.join(dir, '.git', 'config'), driver, { flag: 'a' });
  };

const TEXTCONV_DRIVER = '[diff "d"]\n\ttextconv = cat\n';
const DEFAULT_BINARY = '[diff "default"]\n\tbinary = true\n';

const DIFF_ATTRIBUTE_ROWS: ReadonlyArray<Row> = [
  {
    name: 'diff -w --raw between commits, binary attribute',
    state: CLEAN_LOOSE,
    prepare: underDiffAttribute('binary', ''),
    git: ['diff', '-w', '--raw', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', ignoreWhitespace: 'all' }),
  },
  {
    name: 'diff -w --raw between commits, textconv driver',
    state: CLEAN_LOOSE,
    prepare: underDiffAttribute('diff=d', TEXTCONV_DRIVER),
    git: ['diff', '-w', '--raw', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', ignoreWhitespace: 'all' }),
  },
  {
    name: 'diff --stat between commits, textconv driver',
    state: CLEAN_LOOSE,
    prepare: underDiffAttribute('diff=d', TEXTCONV_DRIVER),
    git: ['diff', '--stat', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', withStat: true }),
  },
  ...['text', 'diff=unknown'].flatMap(
    (attribute): ReadonlyArray<Row> => [
      {
        name: `diff --stat between commits, ${attribute} under diff.default.binary`,
        state: CLEAN_LOOSE,
        prepare: underDiffAttribute(attribute, DEFAULT_BINARY),
        git: ['diff', '--stat', 'HEAD~1', 'HEAD'],
        tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', withStat: true }),
      },
      {
        name: `diff -w --raw between commits, ${attribute} under diff.default.binary`,
        state: CLEAN_LOOSE,
        prepare: underDiffAttribute(attribute, DEFAULT_BINARY),
        git: ['diff', '-w', '--raw', 'HEAD~1', 'HEAD'],
        tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', ignoreWhitespace: 'all' }),
      },
    ],
  ),
];

const ROWS: ReadonlyArray<Row> = [
  {
    name: 'status, racy',
    state: RACY_LOOSE,
    git: ['status', '--porcelain'],
    tsgit: (r) => r.status(),
  },
  {
    name: 'status, stat-clean',
    state: CLEAN_LOOSE,
    git: ['status', '--porcelain'],
    tsgit: (r) => r.status(),
  },
  {
    name: 'status, racy packed',
    state: RACY_PACKED,
    git: ['status', '--porcelain'],
    tsgit: (r) => r.status(),
  },
  {
    name: 'status, stat-clean packed',
    state: CLEAN_PACKED,
    git: ['status', '--porcelain'],
    tsgit: (r) => r.status(),
  },
  { name: 'add, racy', state: RACY_LOOSE, git: ['add', 'f1.txt'], tsgit: (r) => r.add(['f1.txt']) },
  {
    name: 'add, stat-clean',
    state: CLEAN_LOOSE,
    git: ['add', 'f1.txt'],
    tsgit: (r) => r.add(['f1.txt']),
  },
  {
    name: 'diff --stat between commits',
    state: CLEAN_LOOSE,
    git: ['diff', '--stat', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', withStat: true }),
  },
  {
    name: 'diff --raw between commits',
    state: CLEAN_LOOSE,
    git: ['diff', '--raw', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD' }),
  },
  {
    name: 'diff -w --raw between commits',
    state: CLEAN_LOOSE,
    git: ['diff', '-w', '--raw', 'HEAD~1', 'HEAD'],
    tsgit: (r) => r.diff({ from: 'HEAD~1', to: 'HEAD', ignoreWhitespace: 'all' }),
  },
  {
    name: 'show --stat',
    state: CLEAN_LOOSE,
    git: ['show', '--stat', 'HEAD'],
    tsgit: (r) => r.show('HEAD', { withStat: true }),
  },
  {
    name: 'show --raw',
    state: CLEAN_LOOSE,
    git: ['show', '--raw', 'HEAD'],
    tsgit: (r) => r.show('HEAD'),
  },
  {
    name: 'archive',
    state: CLEAN_LOOSE,
    git: ['archive', 'HEAD'],
    tsgit: async (r) => {
      for await (const _entry of (await r.archive({ treeish: 'HEAD' })).entries) {
        // draining reads every entry's content
      }
    },
  },
  {
    name: 'pack-objects',
    state: CLEAN_LOOSE,
    git: ['pack-objects', '--revs', '--stdout'],
    input: 'HEAD\n',
    tsgit: (r) => r.packObjects({ wants: ['HEAD'] }),
  },
  ...REQUIRED_DRIVER_ROWS,
  ...DIFF_ATTRIBUTE_ROWS,
  ...[CLEAN_LOOSE, CLEAN_PACKED].flatMap((state): ReadonlyArray<Row> => {
    const where = state.packed ? 'packed' : 'loose';
    return [
      {
        name: `cat-file --batch on a ${where} blob`,
        state,
        git: ['cat-file', '--batch'],
        input: 'HEAD:f1.txt\n',
        tsgit: async (r) => r.catFile({ ids: [revParseStdout(await r.revParse('HEAD:f1.txt'))] }),
      },
      {
        name: `show on a ${where} blob`,
        state,
        git: ['show', 'HEAD:f1.txt'],
        tsgit: (r) => r.show('HEAD:f1.txt'),
      },
      {
        name: `checkout of a deleted path held by a ${where} blob`,
        state,
        prepare: (dir) => rmSync(path.join(dir, 'f1.txt')),
        git: ['checkout', '--', 'f1.txt'],
        tsgit: (r) => r.checkout({ paths: ['f1.txt'] }),
      },
    ];
  }),
];

describe.skipIf(!GIT_AVAILABLE)(
  'interop — malformed core.bigFileThreshold at git data sites',
  () => {
    describe.each(ROWS)('Given $name', ({ state, git, input, prepare, tsgit }) => {
      describe('When git and tsgit run the command', () => {
        it(
          'Then both refuse with the same fatal line, or both run',
          async () => {
            // Arrange
            const gitDir = repoIn(state);
            const dir = repoIn(state);
            prepare?.(gitDir);
            prepare?.(dir);
            const gitRun = tryRunGitWithExit(['-C', gitDir, ...git], { input: input ?? '' });
            const sut = tsgitFatal;

            // Act
            const result = await sut(dir, tsgit);

            // Assert
            expect(result).toBe(firstFatalLine(gitRun.stderr));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

describe.skipIf(!GIT_AVAILABLE)('interop — malformed core.bigFileThreshold in the gc task', () => {
  describe('Given a malformed core.bigFileThreshold', () => {
    describe('When git maintenance and tsgit run the gc task', () => {
      it(
        'Then the gc child refuses and both report the task failed',
        async () => {
          // Arrange
          const gitDir = repoIn(CLEAN_LOOSE);
          const dir = repoIn(CLEAN_LOOSE);
          const gitRun = tryRunGitWithExit(['-C', gitDir, 'maintenance', 'run', '--task=gc']);
          const repo = await openRepository({ cwd: dir });
          const sut = repo.maintenance;

          // Act
          const result = await sut({ tasks: ['gc'] }).finally(() => repo.dispose());

          // Assert
          expect(gitRun.exitCode).toBe(1);
          expect(gitRun.stderr.endsWith("error: task 'gc' failed\n")).toBe(true);
          expect(result.tasksFailed.map(({ task }) => task)).toEqual(['gc']);
          expect(numericFatal(dir, result.tasksFailed[0]?.data)).toBe(
            firstFatalLine(gitRun.stderr),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});
