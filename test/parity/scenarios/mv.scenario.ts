/**
 * State-mutating command scenario — `mv` renames a tracked file, moves another
 * into an existing directory and renames a directory to a new name written with
 * a final slash, then commits the reshaped tree. Locks
 * both the per-move report (`moved`) and the resulting commit id so every
 * adapter (Node / Memory / Browser) produces the byte-identical tree.
 *
 * Surfaces closed: commands: mv
 */
import { AUTHOR, FILES, MESSAGES } from '../fixtures.ts';
import type { Scenario } from './types.ts';

interface MvScenarioResult {
  readonly renameMoved: ReadonlyArray<{ from: string; to: string }>;
  readonly intoDirMoved: ReadonlyArray<{ from: string; to: string }>;
  readonly slashMoved: ReadonlyArray<{ from: string; to: string }>;
  readonly commitId: string;
  readonly clean: boolean;
}

export const mvScenario: Scenario<MvScenarioResult> = {
  name: 'mv',
  inputs: {
    files: [
      FILES.helloA,
      FILES.helloB,
      { path: 'dir/keep.txt', content: 'keep\n' },
      { path: 'dir2/one.txt', content: 'one\n' },
    ],
    author: AUTHOR,
    message: MESSAGES.seed,
  },
  expected: {
    renameMoved: [{ from: 'a.txt', to: 'renamed.txt' }],
    intoDirMoved: [{ from: 'b.txt', to: 'dir/b.txt' }],
    slashMoved: [{ from: 'dir2/one.txt', to: 'fresh/one.txt' }],
    // 40-hex golden — Node baseline. Memory and Browser drivers assert the same
    // value; divergence proves a parity bug in the index repath or tree build.
    // The mv'd *tree* is pinned byte-identical to canonical `git mv` by
    // `test/integration/mv-interop.test.ts`; this commit id is the cross-adapter baseline.
    commitId: '16b36fd4d92a82f61a527c4d3d1410d97e7e2a0f',
    clean: true,
  },
  run: async (repo, inputs) => {
    await repo.init();
    await repo.add(inputs.files.map((file) => file.path));
    await repo.commit({ message: inputs.message, author: inputs.author });

    const rename = await repo.mv(['a.txt'], 'renamed.txt');
    const intoDir = await repo.mv(['b.txt'], 'dir');
    const slash = await repo.mv(['dir2'], 'fresh/');
    const commit = await repo.commit({ message: 'after mv', author: inputs.author });
    const status = await repo.status();

    return {
      renameMoved: rename.moved.map((move) => ({ from: move.from, to: move.to })),
      intoDirMoved: intoDir.moved.map((move) => ({ from: move.from, to: move.to })),
      slashMoved: slash.moved.map((move) => ({ from: move.from, to: move.to })),
      commitId: commit.id,
      clean: status.clean,
    };
  },
};
