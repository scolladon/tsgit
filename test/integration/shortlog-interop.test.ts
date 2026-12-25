/**
 * Cross-tool interop — `shortlog`. Builds one rich repository with canonical git
 * (deterministic dates, signing off), then reconstructs git's `shortlog`,
 * `shortlog -e`, and `shortlog -c` output from tsgit's structured
 * `ShortlogGroup[]` and asserts byte-equality with real `git`. Faithfulness is
 * pinned on the DATA (grouping by identity name, per-entry email, oldest-first
 * within a group, byte-wise group sort, and git's cleaned `[PATCH]` subject) —
 * the library emits no line of its own.
 *
 * @proves
 *   surface:        shortlog
 *   bucket:         cross-tool-interop
 *   unique:         tsgit's shortlog data reconstructs canonical `git shortlog`
 *   interopSurface: shortlog
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type ShortlogGroup,
  shortlog as shortlogCmd,
} from '../../src/application/commands/shortlog.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import { compareBytes } from '../../src/domain/objects/index.js';
import type { Context } from '../../src/ports/context.js';
import { amendWith, expectSameBytes, type RawCommit } from './commit-text-fixtures.js';
import { GIT_AVAILABLE, git, runGit, runGitBytes, runGitEnv } from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;

interface Ident {
  readonly name: string;
  readonly email: string;
}

const ANN: Ident = { name: 'Ann', email: 'ann@x' };
const BOB: Ident = { name: 'Bob', email: 'bob@x' };
const BOB_ALT: Ident = { name: 'Bob', email: 'bob2@x' };
const WRI: Ident = { name: 'Wri Ter', email: 'wri@x' };
const COM: Ident = { name: 'Com Mitter', email: 'com@x' };

const datedEnv = (epoch: number, author: Ident, committer: Ident): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_NAME: committer.name,
  GIT_COMMITTER_EMAIL: committer.email,
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

let clock = 1_700_000_000;

const commitAs = async (
  dir: string,
  file: string,
  message: string,
  author: Ident,
  committer: Ident = author,
): Promise<void> => {
  clock += 60;
  await writeFile(path.join(dir, `${file}.txt`), `${file}\n`);
  git(dir, 'add', '-A');
  runGit(['-C', dir, 'commit', '-q', '-m', message], { env: datedEnv(clock, author, committer) });
};

const indent = (subjects: ReadonlyArray<string>): string =>
  subjects.map((s) => `      ${s}\n`).join('');

/** Reconstruct git's default `shortlog` from name-keyed groups. */
const renderDefault = (groups: ReadonlyArray<ShortlogGroup>): string =>
  groups
    .map((g) => `${g.name} (${g.commits.length}):\n${indent(g.commits.map((c) => c.subject))}\n`)
    .join('');

interface EmailSub {
  readonly name: string;
  readonly email: string;
  readonly subjects: ReadonlyArray<string>;
}

/** Re-partition each name-group by email and byte-sort the `name <email>` keys. */
const toEmailSubgroups = (groups: ReadonlyArray<ShortlogGroup>): ReadonlyArray<EmailSub> => {
  const subs: EmailSub[] = [];
  for (const group of groups) {
    const byEmail = new Map<string, string[]>();
    for (const commit of group.commits) {
      const list = byEmail.get(commit.email);
      if (list === undefined) byEmail.set(commit.email, [commit.subject]);
      else list.push(commit.subject);
    }
    for (const [email, subjects] of byEmail) subs.push({ name: group.name, email, subjects });
  }
  return subs.sort((a, b) =>
    compareBytes(encodeEscaped(`${a.name} <${a.email}>`), encodeEscaped(`${b.name} <${b.email}>`)),
  );
};

/** Reconstruct git's `shortlog -e` (grouping by name+email). */
const renderEmail = (groups: ReadonlyArray<ShortlogGroup>): string =>
  toEmailSubgroups(groups)
    .map((s) => `${s.name} <${s.email}> (${s.subjects.length}):\n${indent(s.subjects)}\n`)
    .join('');

/** A commit given byte for byte, one character per byte. */
const rawCommit = (
  headers: string,
  name: string,
  subjectLine: string,
  email = 'a\xE9@x',
): RawCommit => ({
  headers,
  message: `${subjectLine}\n`,
  person: `${name} <${email}> 1700000000 +0000`,
});

/** Oldest first. The last name is UTF-8 and reads as the third once that one is converted. */
const fourNames = (headers: string): ReadonlyArray<RawCommit> => [
  rawCommit(headers, 'J\x80', 'caf\xE9 80'),
  rawCommit(headers, 'J\xE8', 'caf\xE9 e8'),
  rawCommit(headers, 'J\xE9', 'caf\xE9 e9'),
  rawCommit('', 'J\xC3\xA9', 'caf\xC3\xA9 c3a9'),
];

const utf8Commit = (name: string, subjectLine: string): RawCommit =>
  rawCommit('', name, subjectLine, 'a\xC3\xA9@x');

const NAME_HISTORIES = [
  { label: 'four names whose bytes are not all UTF-8', commits: fourNames('') },
  {
    label: 'the same names, three of them under an ISO-8859-1 header',
    commits: fourNames('encoding ISO-8859-1\n'),
  },
  {
    label: 'names, emails and subjects in UTF-8',
    commits: [
      utf8Commit('J\xC3\xA9', 'caf\xC3\xA9 one'),
      utf8Commit('J\xC2\x80', 'caf\xC3\xA9 two'),
      utf8Commit('J\xC3\xA9', 'caf\xC3\xA9 three'),
    ],
  },
];

/** A linear history of exactly `commits`. */
const buildHistory = async (dir: string, commits: ReadonlyArray<RawCommit>): Promise<void> => {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [index, commit] of commits.entries()) {
    await commitAs(dir, `f${index}`, 'placeholder', ANN);
    amendWith(dir, commit);
  }
};

describe.skipIf(!GIT_AVAILABLE)('shortlog interop', () => {
  let dir = '';
  let ctx: Context;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-shortlog-'));
    git(dir, 'init', '-q', '-b', 'main');
    await commitAs(dir, 'r', 'ann root', ANN);
    git(dir, 'checkout', '-q', '-b', 'side');
    await commitAs(dir, 's1', '[PATCH] bob patch', BOB);
    await commitAs(dir, 's2', 'bob side again', BOB_ALT);
    await commitAs(dir, 's3', 'distinct identities', WRI, COM);
    git(dir, 'checkout', '-q', 'main');
    await commitAs(dir, 'm1', 'ann on main', ANN);
    clock += 60;
    runGit(['-C', dir, 'merge', '--no-ff', 'side', '-m', 'merge side branch'], {
      env: datedEnv(clock, ANN, ANN),
    });
    ctx = createNodeContext({ workDir: dir });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('Given a repo with [PATCH]-prefixed commits, distinct author identities, and a merge', () => {
    describe('When getting the default shortlog summary', () => {
      it('Then the default summary matches git shortlog (grouping, order, [PATCH], merge)', async () => {
        // Arrange & Act
        const groups = await shortlogCmd(ctx);

        // Assert
        expect(renderDefault(groups)).toBe(git(dir, 'shortlog', 'HEAD'));
      });
    });

    describe('When getting the per-email shortlog summary', () => {
      it('Then the per-email reconstruction matches git shortlog -e', async () => {
        // Arrange & Act
        const groups = await shortlogCmd(ctx);

        // Assert
        expect(renderEmail(groups)).toBe(git(dir, 'shortlog', '-e', 'HEAD'));
      });
    });

    describe('When grouping by committer', () => {
      it('Then grouping by committer matches git shortlog -c', async () => {
        // Arrange & Act
        const groups = await shortlogCmd(ctx, { by: 'committer' });

        // Assert
        expect(renderDefault(groups)).toBe(git(dir, 'shortlog', '-c', 'HEAD'));
      });
    });
  });

  describe.each(NAME_HISTORIES)('Given $label', ({ commits }) => {
    let history = '';

    beforeAll(async () => {
      history = await mkdtemp(path.join(os.tmpdir(), 'tsgit-shortlog-text-'));
      await buildHistory(history, commits);
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      await rm(history, { recursive: true, force: true });
    });

    describe('When getting the shortlog summary', () => {
      it.each([
        { flags: [], render: renderDefault, label: 'the default summary' },
        { flags: ['-e'], render: renderEmail, label: 'the per-email summary' },
      ])('Then $label rebuilds the bytes git prints', async ({ flags, render }) => {
        // Arrange
        const sut = shortlogCmd;

        // Act
        const result = await sut(createNodeContext({ workDir: history }));

        // Assert
        expectSameBytes(
          encodeEscaped(render(result)),
          runGitBytes(['-C', history, 'shortlog', ...flags, 'HEAD']),
        );
      });
    });
  });
});
