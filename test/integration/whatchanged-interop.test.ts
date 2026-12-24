/**
 * Cross-tool interop — `whatchanged`. Builds one repository with canonical git
 * (deterministic dates, signing off) containing a root, a modify+add, a rename,
 * an empty commit, and a `--no-ff` merge, then opens the SAME repo through
 * `openRepository` and proves `repo.whatchanged` is byte-faithful to
 * `git whatchanged` (≡ `git log --raw --no-merges`):
 *
 *   1. walk + no-merges  — the emitted oids equal `git log --no-merges --format=%H`
 *      (merge dropped, side-branch ancestor kept);
 *   2. raw lines          — each entry's structured `changes` reconstructs git's
 *      `:<mode> <mode> <sha> <sha> <status>\t<path>` raw lines byte-for-byte
 *      (root vs empty tree, modify+add, exact rename `R100`, empty change set);
 *   3. first-parent       — `order: 'first-parent'` equals
 *      `git log --first-parent --no-merges --format=%H`.
 *
 * The library emits no raw line — faithfulness is reconstructed here from the
 * structured fields and compared to real `git`.
 *
 * @proves
 *   surface:        whatchanged
 *   bucket:         cross-tool-interop
 *   unique:         whatchanged data reconstructs git log --raw --no-merges
 *   interopSurface: whatchanged
 */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiffChange } from '../../src/domain/diff/index.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import { openRepository } from '../../src/index.node.js';
import {
  amendWith,
  cleanHistory,
  expectSameBytes,
  utf8CleanHistory,
} from './commit-text-fixtures.js';
import { GIT_AVAILABLE, git, runGit, runGitBytes, runGitEnv } from './interop-helpers.js';
import { buildTwins, disposeStops } from './rebase-patch-fixtures.js';

const SETUP_TIMEOUT = 60_000;
const ZERO_OID = '0'.repeat(40);

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Ada',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
} as const;

const dateEnv = (epoch: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  ...IDENTITY,
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

const nonEmptyLines = (out: string): ReadonlyArray<string> =>
  out.split('\n').filter((line) => line.length > 0);

/** Reconstruct git's `--raw` line for one structured change. */
const rawLine = (c: DiffChange): string => {
  switch (c.type) {
    case 'add':
      return `:000000 ${c.newMode} ${ZERO_OID} ${c.newId} A\t${c.newPath}`;
    case 'delete':
      return `:${c.oldMode} 000000 ${c.oldId} ${ZERO_OID} D\t${c.oldPath}`;
    case 'modify':
      return `:${c.oldMode} ${c.newMode} ${c.oldId} ${c.newId} M\t${c.path}`;
    case 'type-change':
      return `:${c.oldMode} ${c.newMode} ${c.oldId} ${c.newId} T\t${c.path}`;
    case 'rename':
      return `:${c.oldMode} ${c.newMode} ${c.oldId} ${c.newId} R100\t${c.oldPath}\t${c.newPath}`;
    case 'copy':
      return `:${c.oldMode} ${c.newMode} ${c.oldId} ${c.newId} C100\t${c.oldPath}\t${c.newPath}`;
  }
};

/** git's own raw lines for a single commit (recursive, rename-aware, full oids). */
const gitRawLines = (dir: string, oid: string): ReadonlyArray<string> =>
  nonEmptyLines(git(dir, 'diff-tree', '-r', '-M', '--root', '--no-commit-id', '--abbrev=40', oid));

/** `cleanHistory` whose tip is Shift_JIS: its bytes `83 65` are the one character U+30C6. */
const shiftJisTip = (dir: string): void => {
  cleanHistory('raw')(dir);
  amendWith(dir, {
    headers: 'encoding Shift_JIS\n',
    message: '\x83\x65\n',
    person: 'A <a@x> 1700000000 +0000',
  });
};

/** `utf8CleanHistory` whose tip also names its encoding. */
const utf8HeaderTip = (dir: string): void => {
  utf8CleanHistory(dir);
  amendWith(dir, {
    headers: 'encoding UTF-8\n',
    message: 'caf\xC3\xA9\n',
    person: 'J\xC3\xA9 <a\xC3\xA9@x> 1700000000 +0000',
  });
};

const TEXT_HISTORIES = [
  { label: 'two commits with an ISO-8859-1 header', build: cleanHistory('header') },
  { label: 'a commit with a Shift_JIS header', build: shiftJisTip },
  { label: 'raw commits that are not UTF-8', build: cleanHistory('raw') },
  { label: 'UTF-8 commits without an encoding header', build: utf8CleanHistory },
  { label: 'a commit with a UTF-8 header', build: utf8HeaderTip },
];

const TEXT_ARGS = ['log', '--raw', '--no-merges', '--no-abbrev', '--format=%an%n%B'] as const;

/** What git prints for `TEXT_ARGS`, rebuilt from the entries `whatchanged` returns. */
const rebuiltText = async (dir: string): Promise<Uint8Array> => {
  const repo = await openRepository({ cwd: dir });
  try {
    const entries = await repo.whatchanged();
    return encodeEscaped(
      entries
        .map(({ author, message, changes }) => {
          const lines = changes.changes.map((change) => `${rawLine(change)}\n`).join('');
          return `${author.name}\n${message}\n\n${lines}`;
        })
        .join(''),
    );
  } finally {
    await repo.dispose();
  }
};

let dir = '';
let repo: Awaited<ReturnType<typeof openRepository>>;

describe.skipIf(!GIT_AVAILABLE)('whatchanged interop', () => {
  afterAll(disposeStops);

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-whatchanged-')));
    runGit(['init', '-q', '-b', 'main', dir]);

    const commit = async (epoch: number, message: string): Promise<void> => {
      git(dir, 'add', '-A');
      runGit(['-C', dir, 'commit', '-q', '-m', message], { env: dateEnv(epoch) });
    };

    await writeFile(path.join(dir, 'a.txt'), 'a\n');
    await commit(1_700_000_001, 'root');
    await writeFile(path.join(dir, 'a.txt'), 'a2\n');
    await writeFile(path.join(dir, 'b.txt'), 'b\n');
    await commit(1_700_000_002, 'modify a, add b');
    git(dir, 'mv', 'a.txt', 'c.txt');
    await commit(1_700_000_003, 'rename a to c');
    runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'empty'], {
      env: dateEnv(1_700_000_004),
    });
    runGit(['-C', dir, 'checkout', '-q', '-b', 'side', 'HEAD~3']);
    await writeFile(path.join(dir, 's.txt'), 's\n');
    await commit(1_700_000_005, 'side');
    git(dir, 'checkout', '-q', 'main');
    runGit(['-C', dir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side'], {
      env: dateEnv(1_700_000_006),
    });

    repo = await openRepository({ cwd: dir });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await repo.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  describe('Given a repository with a root, a modify+add, a rename, an empty commit, and a merge', () => {
    describe('When walking commits with no-merges', () => {
      it('Then the emitted oids equal git log --no-merges (merge dropped, ancestors kept)', async () => {
        // Arrange
        const peer = nonEmptyLines(git(dir, 'log', '--no-merges', '--format=%H'));

        // Act
        const ours = (await repo.whatchanged()).map((e) => e.id);

        // Assert
        expect(ours).toEqual(peer);
      });
    });

    describe('When reconstructing each raw line from the structured changes', () => {
      it('Then each entry reconstructs git whatchanged raw lines byte-for-byte', async () => {
        // Arrange & Act
        const entries = await repo.whatchanged();

        // Assert — every commit's structured changes equal git's raw lines
        for (const entry of entries) {
          expect(entry.changes.changes.map(rawLine)).toEqual(gitRawLines(dir, entry.id));
        }
      });
    });

    describe('When walking commits in first-parent order', () => {
      it('Then the first-parent walk equals git log --first-parent --no-merges', async () => {
        // Arrange
        const peer = nonEmptyLines(git(dir, 'log', '--first-parent', '--no-merges', '--format=%H'));

        // Act
        const ours = (await repo.whatchanged({ order: 'first-parent' })).map((e) => e.id);

        // Assert
        expect(ours).toEqual(peer);
      });
    });
  });

  describe.each(TEXT_HISTORIES)('Given $label', ({ build }) => {
    describe('When whatchanged reads the history', () => {
      it('Then the entry fields rebuild the bytes git log --raw prints', async () => {
        // Arrange
        const textDir = buildTwins(build).ours;
        const peer = runGitBytes(['-C', textDir, ...TEXT_ARGS]);
        const sut = rebuiltText;

        // Act
        const result = await sut(textDir);

        // Assert
        expectSameBytes(result, peer);
      });
    });
  });
});
