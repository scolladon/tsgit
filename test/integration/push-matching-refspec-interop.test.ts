/**
 * Cross-tool interop — the matching refspec (`:` / `+:`) given to push. tsgit
 * pushes from one clone to a peer served by `git http-backend`, git from a
 * second clone to a twin over a local path, both seeded alike; each clone's
 * hook logs its arguments and stdin. The refs, the tracking reflogs, the
 * peers and the hook log must agree.
 *
 * @proves
 *   surface:        push
 *   bucket:         cross-tool-interop
 *   unique:         push accepts the matching refspec alone or beside explicit refspecs and leaves the refs, tracking reflogs, peers and pre-push log git leaves
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { type PushedRef, push } from '../../src/application/commands/push.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, runGit, tryRunGitWithExit } from './interop-helpers.js';

const PEER_URL = 'https://example.com/peer.git';
const URL_PLACEHOLDER = '<url>';
const URL_LINE = 1;
const POSIX = process.platform !== 'win32';
const NO_REFS_IN_COMMON_LINE = 'No refs in common and none specified; doing nothing.';
const PASSING = 0;
const FAILING = 1;
const REFLOG_ID_WIDTH = 81;
const ZERO_ID = '0'.repeat(40);

let root: string;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-push-matching-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

type GitArgs = ReadonlyArray<string>;

interface Row {
  readonly label: string;
  readonly peerPushes: GitArgs;
  readonly cloneSeeds?: ReadonlyArray<GitArgs>;
  readonly refspecs: ReadonlyArray<string>;
  readonly force?: true;
  readonly noVerify?: true;
  readonly atomic?: true;
  readonly hookExit?: number;
  readonly tsgitCode?: string;
}

interface Scene {
  readonly ours: string;
  readonly theirs: string;
  readonly peerRoot: string;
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

const buildBase = (slug: string): string => {
  const base = path.join(root, `${slug}-base`);
  runGit(['init', '-q', '-b', 'main', base]);
  runGit(['-C', base, 'commit', '-q', '--allow-empty', '-m', 'c1']);
  runGit(['-C', base, 'commit', '-q', '--allow-empty', '-m', 'c2']);
  runGit(['-C', base, 'branch', 'other', 'main~1']);
  runGit(['-C', base, 'checkout', '-q', '-b', 'diverged', 'main~1']);
  runGit(['-C', base, 'commit', '-q', '--allow-empty', '-m', 'c3']);
  runGit(['-C', base, 'checkout', '-q', 'main']);
  return base;
};

const buildPeers = (slug: string, base: string, peerPushes: GitArgs): string => {
  const peerRoot = path.join(root, `${slug}-peer`);
  for (const bare of ['peer.git', 'twin.git']) {
    const peer = path.join(peerRoot, bare);
    runGit(['init', '-q', '--bare', '-b', 'main', peer]);
    if (peerPushes.length > 0) runGit(['-C', base, 'push', '-q', peer, ...peerPushes]);
  }
  runGit(['-C', path.join(peerRoot, 'peer.git'), 'config', 'http.receivepack', 'true']);
  return peerRoot;
};

const buildClone = (slug: string, name: string, base: string, row: Row): string => {
  const clone = path.join(root, `${slug}-${name}`);
  runGit(['clone', '-q', base, clone]);
  runGit(['-C', clone, 'config', 'push.default', 'simple']);
  for (const seed of row.cloneSeeds ?? []) runGit(['-C', clone, ...seed]);
  installHook(clone, row.hookExit ?? PASSING);
  return clone;
};

const setUp = (slug: string, row: Row): Scene => {
  const base = buildBase(slug);
  const peerRoot = buildPeers(slug, base, row.peerPushes);
  const ours = buildClone(slug, 'ours', base, row);
  const theirs = buildClone(slug, 'theirs', base, row);
  runGit(['-C', ours, 'remote', 'set-url', 'origin', PEER_URL]);
  runGit(['-C', theirs, 'remote', 'set-url', 'origin', path.join(peerRoot, 'twin.git')]);
  return { ours, theirs, peerRoot };
};

const readHookLog = (clone: string): string | undefined => {
  if (!existsSync(hookLog(clone))) return undefined;
  const lines = readFileSync(hookLog(clone), 'utf8').split('\n');
  lines[URL_LINE] = URL_PLACEHOLDER;
  return lines.join('\n');
};

const peerRefs = (peerRoot: string, bare: string): string =>
  git(path.join(peerRoot, bare), 'for-each-ref', '--format=%(refname) %(objectname)');

const reflogLines = (clone: string, ref: string): ReadonlyArray<string> => {
  const file = path.join(clone, '.git', 'logs', ...ref.split('/'));
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => `${line.slice(0, REFLOG_ID_WIDTH)} ${line.split('\t')[1]}`);
};

const snapshot = (clone: string) => {
  const refs = git(
    clone,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    'refs/heads',
    'refs/tags',
    'refs/remotes/origin',
  );
  const tracking = git(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin')
    .split('\n')
    .filter((ref) => ref !== '');
  const reflogs = Object.fromEntries(tracking.map((ref) => [ref, reflogLines(clone, ref)]));
  return { refs, reflogs, hook: readHookLog(clone) };
};

const caughtCode = (caught: unknown): string | undefined =>
  (caught as { data?: { code?: string } }).data?.code;

const MISSING_DELETE_WARNING = 'deleting a non-existent ref';

const rejectionText = (ref: PushedRef): string | undefined =>
  ref.rejection === 'remote' ? ref.reason : ref.rejection;

const gitMarkers = (ref: PushedRef): ReadonlyArray<string> => {
  if (ref.oldId === ZERO_ID && ref.newId === ZERO_ID) return [MISSING_DELETE_WARNING];
  const short = ref.name.replace(/^refs\/(heads|tags)\//, '');
  const markers = [ref.newId === ZERO_ID ? short : `-> ${short}`];
  if (ref.status === 'rejected') markers.push(`(${rejectionText(ref)})`);
  if (ref.forcedUpdate === true) markers.push('(forced update)');
  if (ref.status === 'rejected') return markers;
  if (ref.oldId === ZERO_ID) markers.push('[new branch]');
  if (ref.newId === ZERO_ID) markers.push('[deleted]');
  return markers;
};

const gitFlagsOf = (row: Row): GitArgs => [
  ...(row.force === true ? ['--force'] : []),
  ...(row.noVerify === true ? ['--no-verify'] : []),
  ...(row.atomic === true ? ['--atomic'] : []),
];

const DIVERGE_MAIN: ReadonlyArray<GitArgs> = [['update-ref', 'refs/heads/main', 'origin/diverged']];

const ROWS: ReadonlyArray<Row> = [
  { label: 'main up to date', peerPushes: ['main'], refspecs: [':'] },
  {
    label: 'main up to date, its tracking ref deleted',
    peerPushes: ['main'],
    cloneSeeds: [['update-ref', '-d', 'refs/remotes/origin/main']],
    refspecs: [':'],
  },
  { label: 'peers hold only other, local only main', peerPushes: ['other'], refspecs: [':'] },
  {
    label: 'empty peers',
    peerPushes: [],
    refspecs: [':'],
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
  },
  {
    label: 'empty peers, no-verify',
    peerPushes: [],
    refspecs: [':'],
    noVerify: true,
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
  },
  {
    label: 'empty peers, forced matching',
    peerPushes: [],
    refspecs: ['+:'],
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
  },
  {
    label: 'empty peers, failing hook',
    peerPushes: [],
    refspecs: [':'],
    hookExit: FAILING,
    tsgitCode: 'HOOK_FAILED',
  },
  {
    label: 'main behind, other equal, solo local only',
    peerPushes: ['main~1:refs/heads/main', 'other'],
    cloneSeeds: [
      ['branch', 'other', 'origin/other'],
      ['branch', 'solo', 'origin/other'],
    ],
    refspecs: [':'],
  },
  { label: 'main diverged', peerPushes: ['main'], cloneSeeds: DIVERGE_MAIN, refspecs: [':'] },
  {
    label: 'main diverged, forced matching',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: ['+:'],
  },
  {
    label: 'main diverged, force option',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: [':'],
    force: true,
  },
  {
    label: 'main diverged, other ahead',
    peerPushes: ['main', 'other'],
    cloneSeeds: [['branch', 'other', 'main'], ...DIVERGE_MAIN],
    refspecs: [':'],
  },
  {
    label: 'main diverged, plain then forced matching',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: [':', '+:'],
  },
  {
    label: 'peers tag behind local tag',
    peerPushes: ['main', 'main~1:refs/tags/v1'],
    cloneSeeds: [['tag', 'v1', 'main']],
    refspecs: [':'],
  },
  {
    label: 'detached HEAD, main ahead',
    peerPushes: ['main~1:refs/heads/main'],
    cloneSeeds: [['checkout', '-q', '--detach']],
    refspecs: [':'],
  },
  {
    label: 'push.default nothing',
    peerPushes: ['main~1:refs/heads/main'],
    cloneSeeds: [['config', 'push.default', 'nothing']],
    refspecs: [':'],
  },
  {
    label: 'empty peers, matching beside a new branch',
    peerPushes: [],
    refspecs: [':', 'main:refs/heads/y'],
  },
  {
    label: 'main behind, matching beside a new branch',
    peerPushes: ['main~1:refs/heads/main'],
    refspecs: [':', 'main:refs/heads/y'],
  },
  {
    label: 'empty peers, matching beside a delete of a missing ref',
    peerPushes: [],
    refspecs: [':', ':refs/heads/nope'],
  },
  {
    label: 'other pushed onto main beside matching',
    peerPushes: ['main', 'other'],
    cloneSeeds: [['branch', 'other', 'origin/other']],
    refspecs: [':', 'other:refs/heads/main'],
  },
  {
    label: 'matching beside a delete of other, main tracking deleted',
    peerPushes: ['main', 'other'],
    cloneSeeds: [
      ['branch', 'other', 'main'],
      ['update-ref', '-d', 'refs/remotes/origin/main'],
    ],
    refspecs: [':', ':refs/heads/other'],
  },
  {
    label: 'matching beside a destination the peers hold as branch and tag',
    peerPushes: ['main', 'main:refs/tags/main'],
    refspecs: [':', 'main:main'],
    tsgitCode: 'PUSH_REFSPEC_UNMATCHED',
  },
  {
    label: 'empty peers, matching written twice',
    peerPushes: [],
    refspecs: [':', ':'],
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
  },
  {
    label: 'empty peers, atomic matching',
    peerPushes: [],
    refspecs: [':'],
    atomic: true,
    tsgitCode: 'PUSH_NO_REFS_IN_COMMON',
  },
  {
    label: 'main diverged, forced then plain matching',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: ['+:', ':'],
  },
  {
    label: 'main diverged, forced matching beside an unforced main',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: ['+:', 'main'],
  },
  {
    label: 'main diverged, an unforced main beside forced matching',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: ['main', '+:'],
  },
  {
    label: 'main diverged, matching beside a forced main',
    peerPushes: ['main'],
    cloneSeeds: DIVERGE_MAIN,
    refspecs: [':', '+main'],
  },
  {
    label: 'peers hold only a tag behind the local tag',
    peerPushes: ['main~1:refs/tags/v1'],
    cloneSeeds: [['tag', 'v1', 'main']],
    refspecs: [':'],
  },
  {
    label: 'two branches ahead, matched in advertisement order',
    peerPushes: ['main~1:refs/heads/a', 'main~1:refs/heads/main'],
    cloneSeeds: [['branch', 'a', 'main']],
    refspecs: [':'],
  },
  {
    label: 'main behind, matching beside main',
    peerPushes: ['main~1:refs/heads/main'],
    refspecs: [':', 'main'],
  },
  {
    label: 'main behind, a new branch written before matching',
    peerPushes: ['main~1:refs/heads/main'],
    refspecs: ['main:refs/heads/y', ':'],
  },
  {
    label: 'other pushed onto main written before matching',
    peerPushes: ['main', 'other'],
    cloneSeeds: [['branch', 'other', 'origin/other']],
    refspecs: ['other:refs/heads/main', ':'],
  },
  {
    label: 'matching beside a delete of the peers current branch',
    peerPushes: ['main~1:refs/heads/main'],
    refspecs: [':', ':refs/heads/main'],
  },
  {
    label: 'a delete of the peers current branch beside matching',
    peerPushes: ['main~1:refs/heads/main'],
    refspecs: [':refs/heads/main', ':'],
  },
  {
    label: 'main up to date, matching beside a delete of the peers current branch',
    peerPushes: ['main'],
    refspecs: [':', ':refs/heads/main'],
  },
];

describe.skipIf(!GIT_AVAILABLE || !POSIX)('push the matching refspec interop', () => {
  describe.each(ROWS)('Given $label', (row) => {
    describe('When both tools push', () => {
      it('Then both agree on the refs, tracking reflogs, peers and hook log', async () => {
        // Arrange
        const { ours, theirs, peerRoot } = setUp(row.label.replaceAll(/\W/g, '-'), row);
        const ctx = {
          ...createNodeContext({ workDir: ours }),
          transport: backendTransport(peerRoot),
        };
        const sut = push;

        // Act
        const outcome = await sut(ctx, {
          remote: 'origin',
          refspecs: row.refspecs,
          ...(row.force === true ? { force: true } : {}),
          ...(row.noVerify === true ? { noVerify: true } : {}),
          ...(row.atomic === true ? { atomic: true } : {}),
        }).catch((err: unknown) => err);
        const theirResult = tryRunGitWithExit([
          '-C',
          theirs,
          'push',
          ...gitFlagsOf(row),
          'origin',
          ...row.refspecs,
        ]);

        // Assert
        expect(caughtCode(outcome)).toBe(row.tsgitCode);
        expect(snapshot(ours)).toEqual(snapshot(theirs));
        expect(peerRefs(peerRoot, 'peer.git')).toBe(peerRefs(peerRoot, 'twin.git'));
        if (row.tsgitCode === undefined) {
          const pushedRefs = (outcome as { pushedRefs: ReadonlyArray<PushedRef> }).pushedRefs;
          const rejected = pushedRefs.some((ref) => ref.status === 'rejected');
          expect(theirResult.exitCode).toBe(rejected ? 1 : 0);
          for (const ref of pushedRefs) {
            for (const marker of gitMarkers(ref)) expect(theirResult.stderr).toContain(marker);
          }
        } else {
          expect(theirResult.exitCode).toBe(1);
        }
        if (row.tsgitCode === 'PUSH_NO_REFS_IN_COMMON') {
          expect(theirResult.stderr).toContain(NO_REFS_IN_COMMON_LINE);
        }
        if (row.tsgitCode === 'HOOK_FAILED') {
          expect(theirResult.stderr).not.toContain(NO_REFS_IN_COMMON_LINE);
        }
      });
    });
  });
});
