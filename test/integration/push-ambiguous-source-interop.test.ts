/**
 * Cross-tool interop — how push matches a refspec's source. git's
 * `match_explicit_refs` resolves every source against the local refs before it
 * connects: a source two refs share (a branch and a tag) is refused, a source
 * no ref has is refused, a ref one level below `refs/` is no candidate, and a
 * refused push runs no `pre-push` hook and sends nothing. tsgit pushes to a
 * peer served by `git http-backend`, git to a twin over a local path, both
 * seeded alike, and the peers must agree afterwards.
 *
 * @proves
 *   surface:        push
 *   bucket:         cross-tool-interop
 *   unique:         push resolves every refspec source against the local refs before connecting, as git does
 */
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { push } from '../../src/application/commands/push.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, runGit, tryRunGitWithExit } from './interop-helpers.js';

const PEER_URL = 'https://example.com/peer.git';
const GIT_ERROR_PREFIX = 'error: ';
const SOURCE_CODE = 'PUSH_SRC_REFSPEC_UNMATCHED';
const HOOK_MARKER = 'hook-ran';
const POSIX = process.platform !== 'win32';

type GitArgs = ReadonlyArray<string>;

let root: string;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-push-source-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

interface Scene {
  readonly dir: string;
  readonly peerRoot: string;
}

/** A repository with `main` over two commits and two peers already holding `main`. */
const setUp = (slug: string, seeds: ReadonlyArray<GitArgs>, peerPushes: GitArgs = []): Scene => {
  const dir = path.join(root, slug);
  runGit(['init', '-q', '-b', 'main', dir]);
  runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'a']);
  runGit(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'b']);
  runGit(['-C', dir, 'remote', 'add', 'origin', PEER_URL]);
  const peerRoot = path.join(root, `${slug}-peer`);
  for (const bare of ['peer.git', 'twin.git']) {
    const peer = path.join(peerRoot, bare);
    runGit(['init', '-q', '--bare', '-b', 'main', peer]);
    runGit(['-C', dir, 'push', '-q', peer, 'main', ...peerPushes]);
  }
  runGit(['-C', path.join(peerRoot, 'peer.git'), 'config', 'http.receivepack', 'true']);
  for (const seed of seeds) runGit(['-C', dir, ...seed]);
  return { dir, peerRoot };
};

const peerRefs = (peerRoot: string, bare: string): string =>
  git(path.join(peerRoot, bare), 'for-each-ref', '--format=%(refname) %(objectname)');

const withHook = (dir: string): void => {
  const hook = path.join(dir, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, `#!/bin/sh\ntouch "${path.join(dir, HOOK_MARKER)}"\nexit 0\n`);
  chmodSync(hook, 0o755);
};

const gitErrorLines = (stderr: string): ReadonlyArray<string> =>
  stderr
    .split('\n')
    .filter((line) => line.startsWith(GIT_ERROR_PREFIX))
    .map((line) => line.slice(GIT_ERROR_PREFIX.length));

interface RefusalRow {
  readonly label: string;
  readonly seeds: ReadonlyArray<GitArgs>;
  readonly peerPushes?: GitArgs;
  readonly refspecs: ReadonlyArray<string>;
}

const BRANCH_AND_TAG: ReadonlyArray<GitArgs> = [
  ['branch', 'dup'],
  ['tag', 'dup'],
];

const REFUSAL_ROWS: ReadonlyArray<RefusalRow> = [
  { label: 'a source naming a branch and a tag', seeds: BRANCH_AND_TAG, refspecs: ['dup:x'] },
  { label: 'a bare source naming a branch and a tag', seeds: BRANCH_AND_TAG, refspecs: ['dup'] },
  {
    label: 'a missing source before an ambiguous one',
    seeds: BRANCH_AND_TAG,
    refspecs: ['nope:x', 'dup:y'],
  },
  {
    label: 'an ambiguous source before a missing one',
    seeds: BRANCH_AND_TAG,
    refspecs: ['dup:y', 'nope:x'],
  },
  {
    label: 'an ambiguous source beside a destination the remote holds twice',
    seeds: [
      ['branch', 'd2'],
      ['tag', 'd2'],
    ],
    peerPushes: ['main:refs/heads/dup', 'main:refs/tags/dup'],
    refspecs: ['main:dup', 'd2:x'],
  },
  {
    label: 'a source named HEAD held by a branch and a tag',
    seeds: [
      ['update-ref', 'refs/heads/HEAD', 'HEAD~1'],
      ['update-ref', 'refs/tags/HEAD', 'HEAD~1'],
    ],
    refspecs: ['HEAD:refs/heads/v'],
  },
  {
    label: 'a source naming only a dangling symref',
    seeds: [['symbolic-ref', 'refs/heads/dang', 'refs/heads/gone']],
    refspecs: ['dang:refs/heads/y'],
  },
];

describe.skipIf(!GIT_AVAILABLE)('push source matching interop', () => {
  describe.each(REFUSAL_ROWS)('Given $label', ({ seeds, peerPushes, refspecs }) => {
    describe('When both tools push', () => {
      it("Then both refuse with git's lines, send nothing and leave the peers alike", async () => {
        // Arrange
        const { dir, peerRoot } = setUp(
          `refusal-${refspecs.join('_').replaceAll(/\W/g, '-')}`,
          seeds,
          peerPushes,
        );
        const before = peerRefs(peerRoot, 'peer.git');
        const errors: string[] = [];
        const ctx = {
          ...createNodeContext({ workDir: dir }),
          transport: backendTransport(peerRoot),
          logger: { error: (text: string) => errors.push(text) },
        };
        const sut = push;

        // Act
        const caught = await sut(ctx, { remote: 'origin', refspecs }).catch((err: unknown) => err);

        // Assert
        const twin = path.join(peerRoot, 'twin.git');
        const theirs = tryRunGitWithExit(['-C', dir, 'push', '--porcelain', twin, ...refspecs]);
        expect(theirs.exitCode).toBe(1);
        expect((caught as { data?: { code?: string } }).data?.code).toBe(SOURCE_CODE);
        expect([...errors, `failed to push some refs to '${twin}'`]).toEqual(
          gitErrorLines(theirs.stderr),
        );
        expect(peerRefs(peerRoot, 'peer.git')).toBe(before);
        expect(peerRefs(peerRoot, 'twin.git')).toBe(before);
      });
    });
  });

  describe('Given a source no ref matches', () => {
    describe('When both tools push', () => {
      it("Then both refuse with git's line", async () => {
        // Arrange
        const { dir, peerRoot } = setUp('missing-source', []);
        const errors: string[] = [];
        const ctx = {
          ...createNodeContext({ workDir: dir }),
          transport: backendTransport(peerRoot),
          logger: { error: (text: string) => errors.push(text) },
        };
        const refspecs = ['nope:x'];
        const sut = push;

        // Act
        const caught = await sut(ctx, { remote: 'origin', refspecs }).catch((err: unknown) => err);

        // Assert
        const twin = path.join(peerRoot, 'twin.git');
        const theirs = tryRunGitWithExit(['-C', dir, 'push', '--porcelain', twin, ...refspecs]);
        expect(theirs.exitCode).toBe(1);
        expect((caught as { data?: { code?: string } }).data?.code).toBe(SOURCE_CODE);
        expect([...errors, `failed to push some refs to '${twin}'`]).toEqual(
          gitErrorLines(theirs.stderr),
        );
      });
    });
  });

  describe('Given push.default=current and a peer holding the branch name twice', () => {
    describe('When both tools push without a refspec', () => {
      it("Then both refuse the destination with git's lines and leave the peers alike", async () => {
        // Arrange
        const { dir, peerRoot } = setUp(
          'default-push-destination',
          [['config', 'push.default', 'current']],
          ['main:refs/heads/refs/heads/main'],
        );
        const before = peerRefs(peerRoot, 'peer.git');
        const errors: string[] = [];
        const ctx = {
          ...createNodeContext({ workDir: dir }),
          transport: backendTransport(peerRoot),
          logger: { error: (text: string) => errors.push(text) },
        };
        const sut = push;

        // Act
        const caught = await sut(ctx, { remote: 'origin' }).catch((err: unknown) => err);

        // Assert
        const twin = path.join(peerRoot, 'twin.git');
        const theirs = tryRunGitWithExit(['-C', dir, 'push', '--porcelain', twin]);
        expect(theirs.exitCode).toBe(1);
        expect((caught as { data?: unknown }).data).toEqual({
          code: 'PUSH_REFSPEC_UNMATCHED',
          url: PEER_URL,
          unmatched: [{ dst: 'refs/heads/main', reason: 'ambiguous' }],
        });
        expect([...errors, `failed to push some refs to '${twin}'`]).toEqual(
          gitErrorLines(theirs.stderr),
        );
        expect(peerRefs(peerRoot, 'peer.git')).toBe(before);
        expect(peerRefs(peerRoot, 'twin.git')).toBe(before);
      });
    });
  });

  describe.skipIf(!POSIX)(
    'Given a pre-push hook and an ambiguous source beside a valid one',
    () => {
      describe('When both tools push', () => {
        it('Then both refuse before the hook runs and leave the peers alike', async () => {
          // Arrange
          const { dir, peerRoot } = setUp('hook-refusal', BRANCH_AND_TAG);
          withHook(dir);
          const before = peerRefs(peerRoot, 'peer.git');
          const ctx = {
            ...createNodeContext({ workDir: dir }),
            transport: backendTransport(peerRoot),
          };
          const refspecs = ['dup:x', 'main:y'];
          const sut = push;

          // Act
          const caught = await sut(ctx, { remote: 'origin', refspecs }).catch(
            (err: unknown) => err,
          );

          // Assert
          const twin = path.join(peerRoot, 'twin.git');
          const theirs = tryRunGitWithExit(['-C', dir, 'push', '--porcelain', twin, ...refspecs]);
          expect(theirs.exitCode).toBe(1);
          expect((caught as { data?: { code?: string } }).data?.code).toBe(SOURCE_CODE);
          expect(existsSync(path.join(dir, HOOK_MARKER))).toBe(false);
          expect(peerRefs(peerRoot, 'peer.git')).toBe(before);
          expect(peerRefs(peerRoot, 'twin.git')).toBe(before);
        });
      });
    },
  );

  interface PushRow {
    readonly label: string;
    readonly seeds: ReadonlyArray<GitArgs>;
    readonly refspecs: ReadonlyArray<string>;
  }

  const PUSH_ROWS: ReadonlyArray<PushRow> = [
    {
      label: 'a one-level ref and a tag of one name',
      seeds: [
        ['update-ref', 'refs/dup2', 'HEAD'],
        ['tag', 'dup2', 'HEAD~1'],
      ],
      refspecs: ['dup2:refs/heads/q'],
    },
    {
      label: 'a one-level ref and a remote-tracking ref of one name',
      seeds: [
        ['update-ref', 'refs/dup', 'HEAD'],
        ['update-ref', 'refs/remotes/dup', 'HEAD~1'],
      ],
      refspecs: ['dup:refs/heads/x'],
    },
    {
      label: 'a full name where a branch and a tag share a short one',
      seeds: BRANCH_AND_TAG,
      refspecs: ['refs/heads/dup:x'],
    },
    {
      label: 'a branch and a one-level ref of one name',
      seeds: [
        ['branch', 'dup', 'HEAD~1'],
        ['update-ref', 'refs/dup', 'HEAD'],
      ],
      refspecs: ['dup:refs/heads/y'],
    },
    {
      label: 'a branch named stash beside the stash ref',
      seeds: [
        ['branch', 'stash', 'HEAD~1'],
        ['update-ref', 'refs/stash', 'HEAD'],
      ],
      refspecs: ['stash:refs/heads/s'],
    },
    {
      label: 'only the stash ref',
      seeds: [['update-ref', 'refs/stash', 'HEAD']],
      refspecs: ['stash:refs/heads/t'],
    },
    {
      label: 'a dangling symref branch and a tag of one name',
      seeds: [
        ['tag', 'dup', 'HEAD~1'],
        ['symbolic-ref', 'refs/heads/dup', 'refs/heads/gone'],
      ],
      refspecs: ['dup:refs/heads/z'],
    },
    {
      label: 'a symref branch five hops from a branch and a tag of one name',
      seeds: [
        ['tag', 'c5', 'HEAD~1'],
        ['symbolic-ref', 'refs/heads/h4', 'refs/heads/main'],
        ['symbolic-ref', 'refs/heads/h3', 'refs/heads/h4'],
        ['symbolic-ref', 'refs/heads/h2', 'refs/heads/h3'],
        ['symbolic-ref', 'refs/heads/h1', 'refs/heads/h2'],
        ['symbolic-ref', 'refs/heads/c5', 'refs/heads/h1'],
      ],
      refspecs: ['c5:refs/heads/f'],
    },
  ];

  describe.each(PUSH_ROWS)('Given $label', ({ seeds, refspecs }) => {
    describe('When both tools push', () => {
      it('Then both push the same ref and the peers agree', async () => {
        // Arrange
        const { dir, peerRoot } = setUp(`push-${refspecs.join('_').replaceAll(/\W/g, '-')}`, seeds);
        const ctx = {
          ...createNodeContext({ workDir: dir }),
          transport: backendTransport(peerRoot),
        };
        const sut = push;

        // Act
        const result = await sut(ctx, { remote: 'origin', refspecs });

        // Assert
        const twin = path.join(peerRoot, 'twin.git');
        const theirs = tryRunGitWithExit(['-C', dir, 'push', '--porcelain', twin, ...refspecs]);
        expect(theirs.exitCode).toBe(0);
        expect(result.pushedRefs.map((ref) => ref.status)).toEqual(['ok']);
        expect(peerRefs(peerRoot, 'peer.git')).toBe(peerRefs(peerRoot, 'twin.git'));
      });
    });
  });
});
