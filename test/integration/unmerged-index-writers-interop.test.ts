/**
 * Cross-tool interop — the index writers over an unmerged path: mv, the sparse-checkout verbs
 * and submodule add keep every stage git keeps, a conflicted mv source refuses, and the
 * commands that already match are pinned beside them.
 *
 * @proves
 *   surface:        mv, sparseCheckout, submodule
 *   bucket:         cross-tool-interop
 *   unique:         mv, the sparse-checkout verbs and submodule add keep every stage of an unmerged path, as git does
 *   interopSurface: index
 */

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Repository } from '../../src/index.node.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { trackedRepositories } from './repository-lifecycle.js';
import {
  createStateRoot,
  EPOCH,
  gitRun,
  PEER_URL,
  refreshTwins,
  type StateName,
  type StateRoot,
  sparseWarning,
  stateDump,
  twinsOf,
} from './unmerged-state-fixtures.js';

const open = trackedRepositories();

interface WriterRow {
  readonly state: StateName;
  readonly label: string;
  readonly git: ReadonlyArray<string> | ((root: StateRoot) => ReadonlyArray<string>);
  readonly run: (repo: Repository) => Promise<unknown>;
  /** The error data tsgit must throw where git exits non-zero. */
  readonly refusal?: Readonly<Record<string, unknown>>;
  /** Opens tsgit against the fixture peer, for a command that fetches. */
  readonly reachesPeer?: boolean;
  /** The result lists the unmerged paths git warns about. */
  readonly listsUnmerged?: boolean;
}

const gitArgsOf = (row: WriterRow, root: StateRoot): ReadonlyArray<string> =>
  typeof row.git === 'function' ? row.git(root) : row.git;

const CONFLICTED_SOURCE = (source: string, destination: string) => ({
  code: 'MV_SOURCE_CONFLICTED',
  source,
  destination,
});

const mvRow = (
  state: StateName,
  label: string,
  git: ReadonlyArray<string>,
  run: (repo: Repository) => Promise<unknown>,
  refusal?: Readonly<Record<string, unknown>>,
): WriterRow => ({
  state,
  label,
  git: ['mv', ...git],
  run,
  ...(refusal === undefined ? {} : { refusal }),
});

const MV_ROWS: ReadonlyArray<WriterRow> = [
  mvRow('st', 'mv keep keep2', ['keep', 'keep2'], (repo) => repo.mv(['keep'], 'keep2', {})),
  mvRow('sts', 'mv keep keep2', ['keep', 'keep2'], (repo) => repo.mv(['keep'], 'keep2', {})),
  mvRow('stx', 'mv keep keep2', ['keep', 'keep2'], (repo) => repo.mv(['keep'], 'keep2', {})),
  mvRow('st', 'mv dir dir2', ['dir', 'dir2'], (repo) => repo.mv(['dir'], 'dir2', {})),
  mvRow(
    'st',
    'mv c c2',
    ['c', 'c2'],
    (repo) => repo.mv(['c'], 'c2', {}),
    CONFLICTED_SOURCE('c', 'c2'),
  ),
  mvRow(
    'stx',
    'mv other other2',
    ['other', 'other2'],
    (repo) => repo.mv(['other'], 'other2', {}),
    CONFLICTED_SOURCE('other/o2', 'other2/o2'),
  ),
  mvRow('st', 'mv -k c c2', ['-k', 'c', 'c2'], (repo) =>
    repo.mv(['c'], 'c2', { skipErrors: true }),
  ),
  mvRow('stx', 'mv -k other other2', ['-k', 'other', 'other2'], (repo) =>
    repo.mv(['other'], 'other2', { skipErrors: true }),
  ),
];

const SUBMODULE_ROWS: ReadonlyArray<WriterRow> = [
  {
    state: 'st',
    label: 'submodule add',
    git: (root) => [
      '-c',
      'protocol.file.allow=always',
      '-c',
      `url.${root.peerPath}.insteadOf=${PEER_URL}`,
      'submodule',
      'add',
      '-q',
      PEER_URL,
      'sub',
    ],
    run: (repo) => repo.submodule.add({ url: PEER_URL, path: 'sub' }),
    reachesPeer: true,
  },
];

const sparseRow = (
  state: StateName,
  label: string,
  git: ReadonlyArray<string>,
  run: (repo: Repository) => Promise<unknown>,
): WriterRow => ({ state, label, git: ['sparse-checkout', ...git], run, listsUnmerged: true });

const SPARSE_ROWS: ReadonlyArray<WriterRow> = [
  sparseRow('st', 'sparse-checkout set dir', ['set', 'dir'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['dir'] }),
  ),
  sparseRow('st', 'sparse-checkout disable', ['disable'], (repo) =>
    repo.sparseCheckout.disable({}),
  ),
  sparseRow('sts', 'sparse-checkout set other', ['set', 'other'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['other'] }),
  ),
  sparseRow('sts', 'sparse-checkout add other', ['add', 'other'], (repo) =>
    repo.sparseCheckout.add({ patterns: ['other'] }),
  ),
  sparseRow('sts', 'sparse-checkout reapply', ['reapply'], (repo) =>
    repo.sparseCheckout.reapply({}),
  ),
  sparseRow('sts', 'sparse-checkout disable', ['disable'], (repo) =>
    repo.sparseCheckout.disable({}),
  ),
  sparseRow('stx', 'sparse-checkout set dir', ['set', 'dir'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['dir'] }),
  ),
  sparseRow('stx', 'sparse-checkout set other', ['set', 'other'], (repo) =>
    repo.sparseCheckout.set({ patterns: ['other'] }),
  ),
  sparseRow('stx', 'sparse-checkout disable', ['disable'], (repo) =>
    repo.sparseCheckout.disable({}),
  ),
];

const CONTROL_ROWS: ReadonlyArray<WriterRow> = [
  { state: 'st', label: 'add -A', git: ['add', '-A'], run: (repo) => repo.add([], { all: true }) },
  { state: 'st', label: 'rm -q keep', git: ['rm', '-q', 'keep'], run: (repo) => repo.rm(['keep']) },
  {
    state: 'st',
    label: 'rm -q --cached keep',
    git: ['rm', '-q', '--cached', 'keep'],
    run: (repo) => repo.rm(['keep'], { cached: true }),
  },
  {
    state: 'st',
    label: 'reset -q',
    git: ['reset', '-q'],
    run: (repo) => repo.reset({ mode: 'mixed', rev: 'HEAD' }),
  },
  {
    state: 'st',
    label: 'reset -q --hard',
    git: ['reset', '-q', '--hard'],
    run: (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }),
  },
  {
    state: 'st',
    label: 'status --porcelain',
    git: ['status', '--porcelain'],
    run: (repo) => repo.status(),
  },
  {
    state: 'st',
    label: 'stash push -q',
    git: ['stash', 'push', '-q'],
    run: (repo) => repo.stash.push({}),
    refusal: { code: 'MERGE_HAS_CONFLICTS' },
  },
  {
    state: 'st',
    label: 'checkout ff',
    git: ['checkout', 'ff'],
    run: (repo) => repo.checkout({ rev: 'ff' }),
    refusal: { code: 'MERGE_HAS_CONFLICTS' },
  },
  {
    state: 'st',
    label: 'commit -qm x',
    git: ['commit', '-qm', 'x'],
    run: (repo) => repo.commit({ message: 'x' }),
    refusal: { code: 'MERGE_HAS_CONFLICTS' },
  },
  {
    state: 'st',
    label: 'reset -q --soft HEAD',
    git: ['reset', '-q', '--soft', 'HEAD'],
    run: (repo) => repo.reset({ mode: 'soft', rev: 'HEAD' }),
    refusal: { code: 'OPERATION_IN_PROGRESS', operation: 'merge' },
  },
  { state: 'stk', label: 'add keep', git: ['add', 'keep'], run: (repo) => repo.add(['keep']) },
  {
    state: 'stk',
    label: 'checkout -- keep',
    git: ['checkout', '--', 'keep'],
    run: (repo) => repo.checkout({ paths: ['keep'] }),
  },
  {
    state: 'stk',
    label: 'checkout HEAD -- keep',
    git: ['checkout', 'HEAD', '--', 'keep'],
    run: (repo) => repo.checkout({ paths: ['keep'], source: 'HEAD' }),
  },
];

const ROWS: ReadonlyArray<WriterRow> = [
  ...SPARSE_ROWS,
  ...MV_ROWS,
  ...SUBMODULE_ROWS,
  ...CONTROL_ROWS,
];

let stateRoot: StateRoot;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  stateRoot = createStateRoot('unmerged-index-writers', 'nested');
});

afterAll(() => {
  if (stateRoot !== undefined) rmSync(stateRoot.root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const outcomeOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return (error as { readonly data?: unknown }).data;
  }
  return 'returned';
};

const openerOf = (row: WriterRow) => (cwd: string) =>
  row.reachesPeer === true
    ? open({
        cwd,
        transport: backendTransport(stateRoot.peerRoot),
        allowInsecureHttp: true,
        config: {
          allowInsecure: true,
          allowPrivateNetworks: true,
          dnsResolver: async () => ['127.0.0.1'],
        },
      })
    : open({ cwd });

const NAMED_PAIR = /^fatal: conflicted, source=(.+), destination=(.+)$/m;

const expectSamePair = (stderr: string, refusal: Readonly<Record<string, unknown>>): void => {
  if (refusal.code !== 'MV_SOURCE_CONFLICTED') return;
  const [, source, destination] = NAMED_PAIR.exec(stderr) ?? [];
  expect({ source, destination }).toEqual({
    source: refusal.source,
    destination: refusal.destination,
  });
};

describe.skipIf(!GIT_AVAILABLE)(
  'index writers over unmerged files interop',
  { timeout: 60_000 },
  () => {
    describe.each(ROWS)('Given $state holds an unmerged path, and $label runs', (row) => {
      describe('When both tools run it', () => {
        it('Then tsgit ends as git does and leaves the same index, files and sparse config', async () => {
          // Arrange
          const twins = twinsOf(stateRoot, row.state, `${row.state}-${row.label}`);
          refreshTwins(twins);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const sut = row;

          // Act
          const peer = gitRun(twins.gitDir, gitArgsOf(sut, stateRoot));
          let result: { readonly unmerged?: ReadonlyArray<string> } = {};
          const outcome = await outcomeOf(async () => {
            result = (await sut.run(await openerOf(sut)(twins.tsDir))) as typeof result;
          });

          // Assert
          if (sut.refusal === undefined) {
            expect(peer.exitCode).toBe(0);
            expect(outcome).toBe('returned');
          } else {
            expect(peer.exitCode).not.toBe(0);
            expect(outcome).toMatchObject(sut.refusal);
            expectSamePair(peer.stderr, sut.refusal);
          }
          expect(stateDump(twins.tsDir)).toEqual(stateDump(twins.gitDir));
          if (sut.listsUnmerged === true) {
            expect(result.unmerged ?? []).toEqual(sparseWarning(peer.stderr));
          }
        });
      });
    });
  },
);
