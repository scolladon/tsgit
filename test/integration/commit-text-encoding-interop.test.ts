/**
 * Cross-tool interop — commits whose text is not UTF-8, with an `encoding` header and without one.
 * git writes each object byte for byte; tsgit reads it and is compared with git.
 *
 * @proves
 *   surface:        commit
 *   bucket:         cross-tool-interop
 *   unique:         a commit holding bytes that are not UTF-8 keeps its id when read and written back
 *   interopSurface: commit
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import {
  amendRaw,
  amendWith,
  cleanHistory,
  commitBytes,
  commitOf,
  conflictHistory,
  editMsgOf,
  expectSameBytes,
  expectSameTextState,
  forkedAt,
  onMain,
  RAW_MESSAGE,
  RAW_NAME,
  type RawCommit,
  rawCommitBytes,
  rebaseBoth,
  runBoth,
  type Scenario,
  SOURCES,
  type Source,
  type Twins,
  textStateOf,
  utf8CleanHistory,
  writeRawObject,
} from './commit-text-fixtures.js';
import { GIT_AVAILABLE, runGit, tryRunGitWithExit } from './interop-helpers.js';
import { gitRebaseTodo, installHookLog, setHookFlag } from './rebase-hook-log.js';
import {
  buildTwins,
  commitAll,
  DATED_ENV,
  disposeStops,
  git,
  write,
} from './rebase-patch-fixtures.js';

const SETUP_TIMEOUT = 60_000;
const ROW_TIMEOUT = 60_000;

/** The message a caller passes for the bytes `caf e9`. */
const CALLER_MESSAGE = 'caf\uDCE9';

/** git's editor opens with the repaired text, which a tsgit caller passes back. */
const REWORDED = 'caf\u00E9\n\nb\u00E9\n';

const REWORD_FIRST =
  'sequence.editor=f() { LC_ALL=C sed \'1s/^pick/reword/\' "$1" > "$1.t" && mv "$1.t" "$1"; }; f';

const rewordFirst = (dir: string): void => {
  const { GIT_SEQUENCE_EDITOR: _ignored, ...env } = DATED_ENV;
  runGit(['-C', dir, '-c', REWORD_FIRST, 'rebase', '-q', '-i', 'main'], { env });
};

/** A git command that stops, whose exit code is therefore not zero. */
const stopGit = (dir: string, ...args: ReadonlyArray<string>): void => {
  expect(tryRunGitWithExit(['-C', dir, ...args], { env: DATED_ENV }).exitCode).not.toBe(0);
};

/** The caller's message as the file `git merge -F` reads, without a final line feed. */
const writeCallerMessage = (dir: string): string => {
  const name = path.join('.git', 'caller-message');
  write(dir, name, Buffer.from('caf\xE9', 'latin1'));
  return path.join(dir, name);
};

const mergeWithFile = (dir: string): void => {
  git(dir, 'merge', '-q', '-F', writeCallerMessage(dir), 'side');
};

const dirtied =
  (source: Source) =>
  (dir: string): void => {
    cleanHistory(source)(dir);
    write(dir, 'a', 'changed\n');
  };

const ASCII_PERSON = 'A <a@x> 1700000000 +0000';

/** A history whose side commit is Shift_JIS, two bytes making one character. */
const shiftJisSide = (dir: string): void => {
  forkedAt(dir, 'm', 'm\n');
  write(dir, 'z', 'z\n');
  commitAll(dir, 'z');
  write(dir, 'a', 'a\n');
  commitAll(dir, 'a');
  amendWith(dir, {
    headers: 'encoding Shift_JIS\n',
    message: '\x83\x65\n',
    person: ASCII_PERSON,
  });
};

const signedTagHistory = (dir: string): void => {
  onMain(cleanHistory('raw'))(dir);
  git(dir, 'config', 'gpg.program', 'false');
  const signature = '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n';
  const headers = [
    `object ${git(dir, 'rev-parse', 'side').trim()}`,
    'type commit',
    'tag sig',
    `tagger ${RAW_NAME} <a\xE9@x> 1700000000 +0000`,
  ].join('\n');
  const tag = [headers, '', 'caf\xE9', signature].join('\n');
  git(dir, 'update-ref', 'refs/tags/sig', writeRawObject(dir, 'tag', tag));
};

const headCommit = (dir: string): Uint8Array => commitOf(dir);

const stashCommit = (dir: string): Uint8Array => commitOf(dir, 'refs/stash');

const mergeMsg = (dir: string): Uint8Array => readFileSync(path.join(dir, '.git', 'MERGE_MSG'));

interface Row extends Scenario {
  readonly label: string;
  readonly read: (dir: string) => Uint8Array;
}

const stoppedMergeLog = (source: Source): Row => ({
  label: `a merge --log of ${source} commits that stops`,
  build: onMain(conflictHistory(source)),
  theirs: (dir) => stopGit(dir, 'merge', '--no-edit', '--log', 'side'),
  ours: (repo) => repo.merge.run({ rev: 'side', log: true }),
  read: mergeMsg,
});

const mergeLog = (label: string, build: Scenario['build']): Row => ({
  label,
  build,
  theirs: (dir) => git(dir, 'merge', '-q', '--no-edit', '--log', 'side'),
  ours: (repo) => repo.merge.run({ rev: 'side', log: true }),
  read: headCommit,
});

const stash = (source: Source): Row => ({
  label: `a stash of a ${source} commit`,
  build: dirtied(source),
  theirs: (dir) => git(dir, 'stash', 'push', '-q'),
  ours: (repo) => repo.stash.push(),
  read: stashCommit,
});

const replayedRows = (source: Source): ReadonlyArray<Row> => [
  {
    label: `a clean rebase of ${source} commits`,
    build: cleanHistory(source),
    theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
    read: headCommit,
  },
  {
    label: `a fixup of ${source} commits`,
    build: cleanHistory(source),
    theirs: (dir, { first, second }) =>
      gitRebaseTodo(dir, 'main', [`pick ${first}`, `fixup ${second}`]),
    ours: (repo, { first, second }) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [
          { action: 'pick', oid: first },
          { action: 'fixup', oid: second },
        ],
      }),
    read: headCommit,
  },
  {
    label: `a reword of ${source} commits`,
    build: cleanHistory(source),
    theirs: rewordFirst,
    ours: (repo, { first, second }) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [
          { action: 'reword', oid: first, message: REWORDED },
          { action: 'pick', oid: second },
        ],
      }),
    read: headCommit,
  },
  {
    label: `a clean cherry-pick of ${source} commits`,
    build: onMain(cleanHistory(source)),
    theirs: (dir, { first, second }) => git(dir, 'cherry-pick', first, second),
    ours: (repo, { first, second }) => repo.cherryPick.run({ commits: [first, second] }),
    read: headCommit,
  },
  {
    label: `a clean revert of ${source} commits`,
    build: cleanHistory(source),
    theirs: (dir, { first }) => git(dir, 'revert', '--no-edit', first),
    ours: (repo, { first }) => repo.revert.run({ commits: [first] }),
    read: headCommit,
  },
];

const WRITTEN: ReadonlyArray<Row> = [
  ...replayedRows('raw'),
  ...replayedRows('header'),
  {
    label: 'a clean rebase of UTF-8 commits',
    build: utf8CleanHistory,
    theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
    read: headCommit,
  },
  stash('raw'),
  stash('header'),
  {
    label: 'a merge of a signed tag',
    build: signedTagHistory,
    theirs: (dir) => git(dir, 'merge', '-q', '--no-edit', 'sig'),
    ours: (repo) => repo.merge.run({ rev: 'sig' }),
    read: headCommit,
  },
  {
    label: 'a merge with a message holding an escape',
    build: onMain(cleanHistory('raw')),
    theirs: mergeWithFile,
    ours: (repo) => repo.merge.run({ rev: 'side', message: CALLER_MESSAGE }),
    read: headCommit,
  },
  mergeLog('a merge --log over raw commits', onMain(cleanHistory('raw'))),
  mergeLog('a merge --log over header commits', onMain(cleanHistory('header'))),
  mergeLog('a merge --log over a Shift_JIS commit', onMain(shiftJisSide)),
  {
    label: 'a clean cherry-pick of a Shift_JIS commit',
    build: onMain(shiftJisSide),
    theirs: (dir, { second }) => git(dir, 'cherry-pick', second),
    ours: (repo, { second }) => repo.cherryPick.run({ commits: [second] }),
    read: headCommit,
  },
  {
    label: 'a clean revert of a Shift_JIS commit',
    build: shiftJisSide,
    theirs: (dir, { second }) => git(dir, 'revert', '--no-edit', second),
    ours: (repo, { second }) => repo.revert.run({ commits: [second] }),
    read: headCommit,
  },
  {
    label: 'a stash over a Shift_JIS commit',
    build: (dir) => {
      shiftJisSide(dir);
      write(dir, 'a', 'changed\n');
    },
    theirs: (dir) => git(dir, 'stash', 'push', '-q'),
    ours: (repo) => repo.stash.push(),
    read: stashCommit,
  },
];

const leftByReplay = (source: Source): ReadonlyArray<Row> => [
  {
    label: `a cherry-pick -n of a ${source} commit`,
    build: onMain(cleanHistory(source)),
    theirs: (dir, { first }) => git(dir, 'cherry-pick', '-n', first),
    ours: (repo, { first }) => repo.cherryPick.run({ commits: [first], noCommit: true }),
    read: mergeMsg,
  },
  {
    label: `a revert of a ${source} commit that stops`,
    build: onMain(conflictHistory(source)),
    theirs: (dir, { first }) => stopGit(dir, 'revert', '--no-edit', first),
    ours: (repo, { first }) => repo.revert.run({ commits: [first] }),
    read: mergeMsg,
  },
];

const LEFT_IN_MERGE_MSG: ReadonlyArray<Row> = [
  {
    label: 'a merge with a message holding an escape that stops',
    build: onMain(conflictHistory('raw')),
    theirs: (dir) => stopGit(dir, 'merge', '-F', writeCallerMessage(dir), 'side'),
    ours: (repo) => repo.merge.run({ rev: 'side', message: CALLER_MESSAGE }),
    read: mergeMsg,
  },
  stoppedMergeLog('header'),
  stoppedMergeLog('raw'),
  ...leftByReplay('raw'),
  ...leftByReplay('header'),
];

/** `cleanHistory` under a `prepare-commit-msg` hook that appends to each message it is handed. */
const appendingSide =
  (source: Source) =>
  (dir: string): void => {
    cleanHistory(source)(dir);
    installHookLog(dir, ['prepare-commit-msg']);
    setHookFlag(dir, 'append', 'prepare-commit-msg');
  };

/** side merges a topic branch that is then deleted; only the merge's body holds a raw byte. */
const mergedSide =
  (source: Source) =>
  (dir: string): void => {
    forkedAt(dir, 'm', 'm\n');
    git(dir, 'checkout', '-q', '-b', 'topic');
    write(dir, 't', 't\n');
    commitAll(dir, 't');
    amendRaw(dir, source, 't\xE9\n');
    git(dir, 'checkout', '-q', 'side');
    write(dir, 'a', 'a\n');
    commitAll(dir, 'a');
    amendRaw(dir, source, RAW_MESSAGE);
    git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', 'topic');
    amendWith(dir, {
      headers: MERGE_HEADERS[source],
      message: "Merge branch 'topic'\n\nb\xE9\n",
      person: ASCII_PERSON,
    });
    git(dir, 'branch', '-q', '-D', 'topic');
  };

/** Merges a topic off base into side, then stores the merge again under `subject`, byte for byte. */
const mergeUnderSubject = (dir: string, topic: string, subject: string): void => {
  git(dir, 'checkout', '-q', '-b', topic, 'main~1');
  write(dir, topic, `${topic}\n`);
  commitAll(dir, topic);
  git(dir, 'checkout', '-q', 'side');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', topic);
  amendWith(dir, { headers: '', message: `${subject}\n`, person: ASCII_PERSON });
  git(dir, 'branch', '-q', '-D', topic);
};

/** side merges two deleted topics whose names differ by one byte that is not UTF-8. */
const twinSubjects = (dir: string): void => {
  forkedAt(dir, 'm', 'm\n');
  mergeUnderSubject(dir, 't1', "Merge branch 'caf\xE9'");
  mergeUnderSubject(dir, 't2', "Merge branch 'caf\xE8'");
};

/** main turns the file `d` into a directory; side edits `d` in a commit titled `caf e9`. */
const fileUnderDirectory = (dir: string): void => {
  write(dir, 'd', 'base\n');
  commitAll(dir, 'base');
  git(dir, 'branch', 'side');
  git(dir, 'rm', '-q', 'd');
  write(dir, 'd/x', 'x\n');
  commitAll(dir, 'main');
  git(dir, 'checkout', '-q', 'side');
  write(dir, 'd', 'side\n');
  commitAll(dir, 'side');
  amendRaw(dir, 'raw', 'caf\xE9\n');
};

const MOVED_ASIDE = /^d~[0-9a-f]+ \(caf\uFFFD\)$/;

const MERGE_HEADERS: Readonly<Record<Source, string>> = {
  header: 'encoding ISO-8859-1\n',
  raw: '',
};

/** A staged change, and the message file git reads for it. */
const stagedWithMessage = (dir: string): void => {
  dirtied('raw')(dir);
  git(dir, 'add', 'a');
  writeCallerMessage(dir);
};

interface Committed {
  readonly label: string;
  readonly source: Source;
  readonly run: () => Promise<Twins>;
}

/** side squashed into main, both of its commits listed in SQUASH_MSG. */
const squashMerge = (source: Source): Scenario => ({
  build: onMain(cleanHistory(source)),
  theirs: (dir) => git(dir, 'merge', '-q', '--squash', 'side'),
  ours: (repo) => repo.merge.run({ rev: 'side', squash: true }),
});

const squashMsg = (dir: string): Uint8Array => readFileSync(path.join(dir, '.git', 'SQUASH_MSG'));

/** side's commit is ISO-2022-JP, its author one character whose bytes hold a less-than sign. */
const jisAuthorSide = (dir: string): void => {
  forkedAt(dir, 'm', 'm\n');
  write(dir, 'a', 'a\n');
  commitAll(dir, 'a');
  const bytes = rawCommitBytes(dir, {
    headers: 'encoding ISO-2022-JP\n',
    message: 'subj\n',
    person: '\x1b$B<B\x1b(B <k@x> 1700000000 +0000',
  });
  // git's own checks refuse the line: its first less-than sign follows no space.
  const args = ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--literally', '--stdin'];
  git(dir, 'reset', '-q', '--hard', runGit(args, { input: Buffer.from(bytes, 'latin1') }).trim());
};

const jisAuthorSquash: Scenario = {
  build: onMain(jisAuthorSide),
  theirs: (dir) => git(dir, 'merge', '-q', '--squash', 'side'),
  ours: (repo) => repo.merge.run({ rev: 'side', squash: true }),
};

const committedSquashMerge = (source: Source): Committed => {
  const { build, theirs, ours } = squashMerge(source);
  return {
    label: `the commit of a squash merge of ${source} commits`,
    source,
    run: () =>
      runBoth({
        build,
        theirs: (dir, picked) => {
          theirs(dir, picked);
          git(dir, 'commit', '-q', '--no-edit');
        },
        ours: async (repo, picked) => {
          await ours(repo, picked);
          await repo.commit({ message: '' });
        },
      }),
  };
};

const squashSecond = async (source: Source): Promise<Twins> => {
  const twins = buildTwins(cleanHistory(source));
  await rebaseBoth(twins, [
    { action: 'pick', rev: 'side~1' },
    { action: 'squash', rev: 'side' },
  ]);
  return twins;
};

const replayedThroughEditMsg = (source: Source): ReadonlyArray<Committed> => [
  {
    label: `a rebase of ${source} commits whose picks a hook appends to`,
    source,
    run: () =>
      runBoth({
        build: appendingSide(source),
        theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
        ours: (repo) => repo.rebase.run({ upstream: 'main' }),
      }),
  },
  { label: `a squash of ${source} commits`, source, run: () => squashSecond(source) },
  {
    label: `a rebase of a merge of ${source} commits`,
    source,
    run: () =>
      runBoth({
        build: mergedSide(source),
        theirs: (dir) => git(dir, 'rebase', '-q', '-r', 'main'),
        ours: (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true }),
      }),
  },
];

const THROUGH_EDITMSG: ReadonlyArray<Committed> = [
  ...replayedThroughEditMsg('raw'),
  ...replayedThroughEditMsg('header'),
  committedSquashMerge('raw'),
  committedSquashMerge('header'),
  {
    label: 'a commit with a message holding an escape',
    source: 'raw',
    run: () =>
      runBoth({
        build: stagedWithMessage,
        theirs: (dir) => git(dir, 'commit', '-q', '-F', path.join(dir, '.git', 'caller-message')),
        ours: (repo) => repo.commit({ message: CALLER_MESSAGE }),
      }),
  },
];

interface Rewritten {
  readonly label: string;
  readonly commit: RawCommit;
}

const raw = (label: string, message: string, headers = ''): Rewritten => ({
  label,
  commit: { headers, message, person: ASCII_PERSON },
});

/** Text git keeps as it is. These come first, so that no rewritten parent reaches them. */
const KEPT: ReadonlyArray<Rewritten> = [
  raw('a literal replacement character', '\xEF\xBF\xBD\n'),
  raw('the character after the non-character block', '\xEF\xB7\xB0\n'),
  raw('plain UTF-8', '\xC3\xA9\n'),
  raw('plain UTF-8 under a UTF-8 header', '\xC3\xA9\n', 'encoding UTF-8\n'),
];

/**
 * The iconv of macOS refuses a label with spaces around it, so git keeps the text raw there, as
 * tsgit does on every host. git on Linux converts under the same label.
 */
const SPACED_LABEL = raw('a label with spaces', '\x83\x65\n', 'encoding  Shift_JIS \n');
const HOST_ICONV_REFUSES_SPACED_LABEL = process.platform === 'darwin';

const REPAIRED: ReadonlyArray<Rewritten> = [
  raw('an unknown label', '\xE9\n', 'encoding X-NOPE\n'),
  raw('a UTF-8 label over a byte that is not UTF-8', '\xE9\n', 'encoding UTF-8\n'),
  raw('a US-ASCII label over a high byte', '\x80\n', 'encoding US-ASCII\n'),
  raw('a truncated Shift_JIS character', '\xE9\n', 'encoding Shift_JIS\n'),
  raw('a bad Shift_JIS byte in another header', '\x83\x65\n', 'encoding Shift_JIS\nx-note \x81\n'),
  ...(HOST_ICONV_REFUSES_SPACED_LABEL ? [SPACED_LABEL] : []),
  raw('a lone lead byte', '\xE9\n'),
  raw('an overlong two-byte form', '\xC0\x80\n'),
  raw('an overlong three-byte form', '\xE0\x80\x80\n'),
  raw('a surrogate', '\xED\xA0\x80\n'),
  raw('a code point above the range', '\xF4\x90\x80\x80\n'),
  raw('a non-character of the first block', '\xEF\xB7\x90\n'),
  raw('a non-character ending the plane', '\xEF\xBF\xBE\n'),
  raw('a non-character of a higher plane', '\xF0\x9F\xBF\xBE\n'),
  raw('a bad byte between good sequences', '\xC3\xA9\xE9\xC3\xA9\n'),
];

const REWRITTEN: ReadonlyArray<Rewritten> = [...KEPT, ...REPAIRED];

/** Text git converts to UTF-8, through labels other than the ISO-8859-1 of the fixtures. */
const CONVERTED: ReadonlyArray<Rewritten> = [
  raw('a Shift_JIS character', '\x83\x65\n', 'encoding Shift_JIS\n'),
  raw('a EUC-JP character', '\xA5\xC6\n', 'encoding EUC-JP\n'),
  raw('an ISO-2022-JP character', '\x1B$B%F\x1B(B\n', 'encoding ISO-2022-JP\n'),
  raw('a windows-1252 euro sign', '\x80\n', 'encoding windows-1252\n'),
  raw(
    'a windows-1252 message that opens with the last byte',
    '\xFF\xE9\n',
    'encoding windows-1252\n',
  ),
  raw('a cp1252 message that opens with the last byte', '\xFFa\n', 'encoding cp1252\n'),
  raw('a latin1 label over a control byte', '\x80\xE9\n', 'encoding latin1\n'),
  raw('a latin-1 label', '\xE9\n', 'encoding latin-1\n'),
  raw('the first of two labels', '\x83\x65\n', 'encoding Shift_JIS\nencoding ISO-8859-1\n'),
];

/** One commit on side per row, so that one rebase rewrites them all. */
const rowsSide =
  (rows: ReadonlyArray<Rewritten>) =>
  (dir: string): void => {
    forkedAt(dir, 'm', 'm\n');
    rows.forEach(({ commit }, index) => {
      write(dir, `r${index}`, 'r\n');
      commitAll(dir, 'row');
      amendWith(dir, commit);
    });
  };

const REBASED = [
  { text: 'kept and of repaired', rows: REWRITTEN },
  { text: 'converted', rows: CONVERTED },
];

const buildBase = (dir: string): void => {
  write(dir, 'f', 'a\n');
  commitAll(dir, 'base');
};

/** The bytes of an annotated tag of HEAD, one character per byte. */
const tagBytes = (dir: string): string => {
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  return `object ${head}\ntype commit\ntag raw\ntagger ${RAW_NAME} <a\xE9@x> 1700000000 +0000\n\n${RAW_MESSAGE}`;
};

/** The bytes of a bundle ahead of its first blank line: magic, prerequisites and refs. */
const headerOf = (bundle: Uint8Array): Uint8Array =>
  bundle.subarray(0, Buffer.from(bundle).indexOf('\n\n'));

/** The header of a bundle of side's last commit, as each tool writes it. */
const bundleHeaders = async (
  source: Source,
): Promise<{ readonly ours: Uint8Array; readonly theirs: Uint8Array }> => {
  let created = new Uint8Array();
  const twins = await runBoth({
    build: cleanHistory(source),
    theirs: (dir) => git(dir, 'bundle', 'create', '-q', 'x.bundle', 'side~1..side'),
    ours: async (repo) => {
      const { bytes } = await repo.bundle.create({ revs: [{ range: ['side~1', 'side'] }] });
      created = new Uint8Array(bytes);
    },
  });
  const written = readFileSync(path.join(twins.theirs, 'x.bundle'));
  return { ours: headerOf(created), theirs: headerOf(written) };
};

describe.skipIf(!GIT_AVAILABLE)('integration — commit text that is not UTF-8 against git', () => {
  let repo = '';

  beforeAll(() => {
    repo = buildTwins(buildBase).ours;
  }, SETUP_TIMEOUT);

  afterAll(() => {
    disposeStops();
  });

  describe.each(SOURCES)('Given a %s commit git wrote', (source) => {
    describe('When tsgit reads it and writes it back', () => {
      it('Then the id is the one git gave it', async () => {
        // Arrange
        const id = writeRawObject(repo, 'commit', commitBytes(repo, source, RAW_MESSAGE));
        const sut = await openRepository({ cwd: repo });

        try {
          // Act
          const object = await sut.primitives.readObject(id);
          const result = await sut.primitives.writeObject(object);

          // Assert
          expect(result).toBe(id);
        } finally {
          await sut.dispose();
        }
      });
    });
  });

  describe('Given a tag git wrote holding a byte that is not UTF-8', () => {
    describe('When tsgit reads it and writes it back', () => {
      it('Then the id is the one git gave it', async () => {
        // Arrange
        const id = writeRawObject(repo, 'tag', tagBytes(repo));
        git(repo, 'update-ref', 'refs/tags/raw', id);
        const sut = await openRepository({ cwd: repo });

        try {
          // Act
          const object = await sut.primitives.readObject(id);
          const result = await sut.primitives.writeObject(object);

          // Assert
          expect(result).toBe(id);
        } finally {
          await sut.dispose();
        }
      });
    });
  });

  describe.each(WRITTEN)('Given $label', ({ build, theirs, ours, read }) => {
    describe('When git and tsgit each run it', () => {
      it(
        'Then tsgit writes the bytes git writes',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut({ build, theirs, ours });

          // Assert
          expectSameBytes(read(result.ours), read(result.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(LEFT_IN_MERGE_MSG)('Given $label', ({ build, theirs, ours, read }) => {
    describe('When git and tsgit each run it', () => {
      it(
        'Then tsgit leaves the MERGE_MSG git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut({ build, theirs, ours });

          // Assert
          expectSameBytes(read(result.ours), read(result.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(SOURCES)('Given a squash merge of %s commits', (source) => {
    describe('When git and tsgit each run it', () => {
      it(
        'Then tsgit leaves the SQUASH_MSG git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(squashMerge(source));

          // Assert
          expectSameBytes(squashMsg(result.ours), squashMsg(result.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a squash merge of a commit whose author bytes hold a less-than sign inside one character', () => {
    describe('When git and tsgit each run it', () => {
      it(
        'Then tsgit leaves the SQUASH_MSG git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(jisAuthorSquash);

          // Assert
          expectSameBytes(squashMsg(result.ours), squashMsg(result.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(THROUGH_EDITMSG)('Given $label', ({ source, run }) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = run;

      // Act
      twins = await sut();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each run it', () => {
      it('Then tsgit writes the commit git writes', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = commitOf(ours);

        // Assert
        expectSameBytes(result, commitOf(theirs));
      });

      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = textStateOf(ours, source);

        // Assert
        expect(result).toEqual(textStateOf(theirs, source));
      });

      it('Then tsgit leaves the COMMIT_EDITMSG git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = editMsgOf(ours);

        // Assert
        expect(result).toBe(editMsgOf(theirs));
      });
    });
  });

  describe.each(REBASED)('Given one rebase over commits of $text text', ({ rows }) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = runBoth;

      // Act
      twins = await sut({
        build: rowsSide(rows),
        theirs: (dir) => git(dir, 'rebase', '-q', 'main'),
        ours: (repo) => repo.rebase.run({ upstream: 'main' }),
      });
    }, SETUP_TIMEOUT);

    describe('When the two rewritten commits of a row are compared', () => {
      it.each(rows.map(({ label }, index) => ({ label, back: rows.length - 1 - index })))(
        'Then they are the same for $label',
        ({ back }) => {
          // Arrange
          const { ours, theirs } = twins;

          // Act
          const result = commitOf(ours, `side~${back}`);

          // Assert
          expectSameBytes(result, commitOf(theirs, `side~${back}`));
        },
      );
    });
  });

  describe.each(SOURCES)('Given a bundle whose prerequisite is a %s commit', (source) => {
    describe('When git and tsgit each create it', () => {
      it(
        'Then tsgit writes the header git writes',
        async () => {
          // Arrange
          const sut = bundleHeaders;

          // Act
          const result = await sut(source);

          // Assert
          expectSameBytes(result.ours, result.theirs);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(SOURCES)('Given a stash push of a %s commit', (source) => {
    describe('When git and tsgit each run it', () => {
      it(
        'Then tsgit leaves the state git leaves',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(stash(source));

          // Assert
          expectSameTextState(result, source);
        },
        ROW_TIMEOUT,
      );
    });
  });

  // git cannot create the moved file where the file system refuses its name, so only tsgit runs.
  describe('Given a file edited in a commit titled with a byte that is not UTF-8, under a directory on main', () => {
    describe('When tsgit rebases the commit and stops on the conflict', () => {
      it(
        'Then the file moved aside is on disk under the name the index holds',
        async () => {
          // Arrange
          const { ours } = buildTwins(fileUnderDirectory);
          const repo = await openRepository({ cwd: ours });
          const sut = repo.rebase;

          // Act
          const result = await sut.run({ upstream: 'main' });
          await repo.dispose();

          // Assert
          expect(result.kind).toBe('conflict');
          const moved = readdirSync(ours).filter((name) => MOVED_ASIDE.test(name));
          expect(moved).toHaveLength(1);
          expect(readFileSync(path.join(ours, moved[0] as string), 'utf8')).toBe('side\n');
          expect(git(ours, '-c', 'core.quotePath=false', 'ls-files', '-u')).toContain(
            `\t${moved[0]}\n`,
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  // git stops at the first label where the file system refuses its name, so only tsgit runs here.
  describe('Given two merges whose subjects differ by one byte that is not UTF-8', () => {
    describe('When tsgit rebases them with their merges', () => {
      it(
        'Then both merges and both merged files are kept',
        async () => {
          // Arrange
          const { ours } = buildTwins(twinSubjects);
          const repo = await openRepository({ cwd: ours });
          const sut = repo.rebase;

          // Act
          const result = await sut.run({ upstream: 'main', rebaseMerges: true });
          await repo.dispose();

          // Assert
          expect(result.kind).toBe('rebased');
          expect(git(ours, 'ls-tree', '--name-only', 'HEAD')).toBe('c\nm\nt1\nt2\n');
          expect(git(ours, 'rev-list', '--merges', '--count', 'main..HEAD')).toBe('2\n');
        },
        ROW_TIMEOUT,
      );
    });
  });
});
