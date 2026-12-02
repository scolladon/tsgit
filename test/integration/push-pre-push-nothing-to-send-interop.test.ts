/**
 * Cross-tool interop — what push does when nothing moves. git runs `pre-push`
 * (unless `--no-verify`) on every push past ref matching, with an empty stdin
 * when no ref is updated, then refuses a matching push to a peer holding no
 * ref, then applies the `--atomic` capability gate, and only then refreshes
 * the tracking refs. tsgit pushes from one clone to a peer served by
 * `git http-backend`, git from a second clone to a twin over a local path,
 * both seeded alike; each clone's hook logs its arguments and stdin.
 *
 * @proves
 *   surface:        push
 *   bucket:         cross-tool-interop
 *   unique:         push runs pre-push and the send gates when nothing moves and refuses a matching push to an empty peer, as git does
 */
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { type PushOptions, push } from '../../src/application/commands/push.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, runGit, tryRunGitWithExit } from './interop-helpers.js';

const PEER_URL = 'https://example.com/peer.git';
const URL_PLACEHOLDER = '<url>';
const URL_LINE = 1;
const POSIX = process.platform !== 'win32';
const TRACKING_REF = 'refs/remotes/origin/main';
const NO_REFS_IN_COMMON_LINE = 'No refs in common and none specified; doing nothing.';
const PASSING = 0;
const FAILING = 1;

let root: string;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-push-nothing-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

type GitArgs = ReadonlyArray<string>;

interface Seeding {
  /** The peers receive `main` (otherwise only the `other` branch, or nothing). */
  readonly peerBranches: ReadonlyArray<string>;
  readonly peerConfig?: GitArgs;
  readonly cloneConfig?: GitArgs;
}

interface Scene {
  readonly ours: string;
  readonly theirs: string;
  readonly peerRoot: string;
  readonly twin: string;
}

const hookLog = (clone: string): string => `${clone}.hook.log`;

const installHook = (clone: string, exitCode: number): void => {
  const hook = path.join(clone, '.git', 'hooks', 'pre-push');
  writeFileSync(
    hook,
    `#!/bin/sh\n{ printf '%s\\n' "$1" "$2"; cat; } > "${hookLog(clone)}"\nexit ${exitCode}\n`,
  );
  chmodSync(hook, 0o755);
};

const setUp = (slug: string, seeding: Seeding, hookExit: number): Scene => {
  const base = path.join(root, `${slug}-base`);
  runGit(['init', '-q', '-b', 'main', base]);
  runGit(['-C', base, 'commit', '-q', '--allow-empty', '-m', 'a']);
  runGit(['-C', base, 'branch', 'other']);
  const peerRoot = path.join(root, `${slug}-peer`);
  const twin = path.join(peerRoot, 'twin.git');
  for (const bare of ['peer.git', 'twin.git']) {
    const peer = path.join(peerRoot, bare);
    runGit(['init', '-q', '--bare', '-b', 'main', peer]);
    if (seeding.peerBranches.length > 0) {
      runGit(['-C', base, 'push', '-q', peer, ...seeding.peerBranches]);
    }
    for (const config of seeding.peerConfig === undefined ? [] : [seeding.peerConfig]) {
      runGit(['-C', peer, 'config', ...config]);
    }
  }
  runGit(['-C', path.join(peerRoot, 'peer.git'), 'config', 'http.receivepack', 'true']);
  const clones = ['ours', 'theirs'].map((name) => {
    const clone = path.join(root, `${slug}-${name}`);
    runGit(['clone', '-q', base, clone]);
    runGit(['-C', clone, 'config', 'push.default', 'simple']);
    if (seeding.cloneConfig !== undefined) runGit(['-C', clone, 'config', ...seeding.cloneConfig]);
    installHook(clone, hookExit);
    return clone;
  });
  const [ours, theirs] = clones as [string, string];
  runGit(['-C', ours, 'remote', 'set-url', 'origin', PEER_URL]);
  runGit(['-C', theirs, 'remote', 'set-url', 'origin', twin]);
  return { ours, theirs, peerRoot, twin };
};

const readHookLog = (clone: string): string | undefined => {
  try {
    const lines = readFileSync(hookLog(clone), 'utf8').split('\n');
    lines[URL_LINE] = URL_PLACEHOLDER;
    return lines.join('\n');
  } catch {
    return undefined;
  }
};

const peerRefs = (peerRoot: string, bare: string): string =>
  git(path.join(peerRoot, bare), 'for-each-ref', '--format=%(refname) %(objectname)');

const hasTrackingRef = (clone: string): boolean =>
  git(clone, 'for-each-ref', TRACKING_REF).trim() !== '';

const caughtCode = (caught: unknown): string | undefined =>
  (caught as { data?: { code?: string } }).data?.code;

interface Row {
  readonly label: string;
  readonly seeding: Seeding;
  readonly opts: Omit<PushOptions, 'remote'>;
  readonly gitFlags: GitArgs;
  readonly hookExit: number;
  readonly dropTracking?: true;
  readonly tsgitCode?: string;
  readonly gitExit: number;
  readonly gitStderr?: string;
  readonly hookLogged: boolean;
}

const UP_TO_DATE_LOG = `origin\n${URL_PLACEHOLDER}\n`;

const ROWS: ReadonlyArray<Row> = [
  {
    label: 'main up to date and a passing hook',
    seeding: { peerBranches: ['main'] },
    opts: {},
    gitFlags: [],
    hookExit: PASSING,
    gitExit: 0,
    hookLogged: true,
  },
  {
    label: 'main up to date, its tracking ref missing and a failing hook',
    seeding: { peerBranches: ['main'] },
    opts: {},
    gitFlags: [],
    hookExit: FAILING,
    dropTracking: true,
    tsgitCode: 'HOOK_FAILED',
    gitExit: 1,
    hookLogged: true,
  },
  {
    label: 'a matching push to peers holding only another branch',
    seeding: { peerBranches: ['other'], cloneConfig: ['push.default', 'matching'] },
    opts: {},
    gitFlags: [],
    hookExit: PASSING,
    gitExit: 0,
    hookLogged: true,
  },
  {
    label: 'an atomic push to peers without the atomic capability',
    seeding: { peerBranches: ['main'], peerConfig: ['receive.advertiseAtomic', 'false'] },
    opts: { atomic: true },
    gitFlags: ['--atomic'],
    hookExit: PASSING,
    dropTracking: true,
    tsgitCode: 'ATOMIC_PUSH_UNSUPPORTED',
    gitExit: 128,
    hookLogged: true,
  },
  {
    label: 'a matching push to empty peers',
    seeding: { peerBranches: [], cloneConfig: ['push.default', 'matching'] },
    opts: {},
    gitFlags: [],
    hookExit: PASSING,
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
    gitExit: 1,
    gitStderr: NO_REFS_IN_COMMON_LINE,
    hookLogged: true,
  },
  {
    label: 'a failing hook and no-verify',
    seeding: { peerBranches: ['main'] },
    opts: { noVerify: true },
    gitFlags: ['--no-verify'],
    hookExit: FAILING,
    gitExit: 0,
    hookLogged: false,
  },
];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('push when nothing moves interop', () => {
  describe.each(ROWS)('Given $label', (row) => {
    describe('When both tools push', () => {
      it('Then both agree on the hook, the outcome, the tracking ref and the peers', async () => {
        // Arrange
        const { ours, theirs, peerRoot } = setUp(
          row.label.replaceAll(/\W/g, '-'),
          row.seeding,
          row.hookExit,
        );
        if (row.dropTracking) {
          for (const clone of [ours, theirs])
            runGit(['-C', clone, 'update-ref', '-d', TRACKING_REF]);
        }
        const before = peerRefs(peerRoot, 'peer.git');
        const ctx = {
          ...createNodeContext({ workDir: ours }),
          transport: backendTransport(peerRoot),
        };
        const sut = push;

        // Act
        const caught = await sut(ctx, { remote: 'origin', ...row.opts }).catch(
          (err: unknown) => err,
        );

        // Assert
        const theirResult = tryRunGitWithExit(['-C', theirs, 'push', ...row.gitFlags, 'origin']);
        expect(theirResult.exitCode).toBe(row.gitExit);
        expect(caughtCode(caught)).toBe(row.tsgitCode);
        if (row.tsgitCode === undefined) {
          expect((caught as { pushedRefs: ReadonlyArray<unknown> }).pushedRefs).toEqual([]);
        }
        if (row.gitStderr !== undefined) expect(theirResult.stderr).toContain(row.gitStderr);
        const expectedLog = row.hookLogged ? UP_TO_DATE_LOG : undefined;
        expect(readHookLog(ours)).toBe(expectedLog);
        expect(readHookLog(theirs)).toBe(expectedLog);
        expect(hasTrackingRef(ours)).toBe(hasTrackingRef(theirs));
        expect(peerRefs(peerRoot, 'peer.git')).toBe(before);
        expect(peerRefs(peerRoot, 'twin.git')).toBe(before);
      });
    });
  });
});
