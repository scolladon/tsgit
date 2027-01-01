/**
 * What a move of a submodule writes lies in the superproject or in the git directory the moved
 * `.git` file names. A `commondir` in that directory may name any repository on disk: it is read,
 * never written, whatever links the nested submodules hold.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  connectedRepository,
  createSubmoduleMover,
} from '../../../../../src/application/commands/internal/submodule-move.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';
import { withNestedSubmodule, withSubmodule, workPath } from '../submodule-fixtures.js';
import { type ConfinedDisk, confinedDisk } from './confined-fs.js';

const NUM_RUNS = 100;
const SUB = 'sub' as FilePath;
const ACTIVE = '[submodule "in"]\n\turl = ../up\n';

/** Where a link the attacker leaves points, inside the repository outside. */
type Place = 'config' | 'HEAD' | 'new' | '';

/** What the moved submodule holds; `there` is the shape git itself writes. */
interface Layout {
  readonly commondir: 'absent' | 'absolute' | 'relative';
  readonly dotGit: 'there' | Place;
  readonly path: 'there' | Place;
  readonly config: 'there' | Place;
  readonly module: 'there' | 'missing' | Place;
  readonly nestedConfig: 'there' | Place;
  readonly depth: 'same' | 'deeper';
}

const PLAIN: Layout = {
  commondir: 'absolute',
  dotGit: 'there',
  path: 'there',
  config: 'there',
  module: 'there',
  nestedConfig: 'there',
  depth: 'same',
};

// Mostly as git writes it: the first link met can end the call, so most layouts hold one at most.
const placeArb = fc.oneof(
  { weight: 9, arbitrary: fc.constant<'there' | Place>('there') },
  { weight: 1, arbitrary: fc.constantFrom<'there' | Place>('config', 'HEAD', 'new', '') },
);

const layoutArb: fc.Arbitrary<Layout> = fc.record({
  commondir: fc.constantFrom<Layout['commondir']>('absent', 'absolute', 'relative'),
  dotGit: placeArb,
  path: placeArb,
  config: placeArb,
  module: fc.oneof(
    { weight: 9, arbitrary: placeArb },
    { weight: 1, arbitrary: fc.constant<Layout['module']>('missing') },
  ),
  nestedConfig: placeArb,
  depth: fc.constantFrom<Layout['depth']>('same', 'deeper'),
});

const appended = async (fs: FileSystem, file: string, text: string): Promise<void> =>
  fs.writeUtf8(file, `${await fs.readUtf8(file)}${text}`);

const replacedByLink = async (fs: FileSystem, at: string, target: string): Promise<void> => {
  await fs.rmRecursive(at);
  await fs.symlink(target, at);
};

/** `sub` holding the active submodule `in`, then what the layout puts in place of its parts. */
const layOut = async (
  { open, outside }: ConfinedDisk,
  { commondir, dotGit, path, config, module, nestedConfig }: Layout,
): Promise<void> => {
  const fixture = await withSubmodule('sub', 'sub', open);
  await withNestedSubmodule(fixture);
  const { fs, layout } = open;
  const named = `${layout.gitDir}/modules/sub`;
  await appended(fs, `${named}/config`, ACTIVE);
  const victim = outside('victim/.git');
  await fs.mkdir(`${victim}/objects`);
  await fs.mkdir(`${victim}/refs`);
  await fs.writeUtf8(`${victim}/HEAD`, 'ref: refs/heads/main\n');
  await fs.writeUtf8(`${victim}/config`, `[core]\n\tbare = false\n${ACTIVE}`);
  if (commondir === 'absolute') await fs.writeUtf8(`${named}/commondir`, `${victim}\n`);
  if (commondir === 'relative') {
    await fs.writeUtf8(`${named}/commondir`, '../../../../victim/.git\n');
  }
  const link = (at: string, part: 'there' | 'missing' | Place): Promise<void> =>
    part === 'there' || part === 'missing'
      ? Promise.resolve()
      : replacedByLink(fs, at, `${victim}/${part}`);
  await link(workPath(open, 'sub/in/.git'), dotGit);
  await link(`${named}/modules/in/config`, nestedConfig);
  await link(workPath(open, 'sub/in'), path);
  await link(`${named}/modules/in`, module);
  if (module === 'missing') await fs.rmRecursive(`${named}/modules/in`);
  await link(`${named}/config`, config);
};

const listing = async (fs: FileSystem, directory: string): Promise<ReadonlyArray<string>> => {
  const lines: string[] = [];
  for (const { name, isDirectory, isSymbolicLink } of await fs.readdir(directory)) {
    const at = `${directory}/${name}`;
    if (isDirectory) lines.push(`${at}/`, ...(await listing(fs, at)));
    else lines.push(`${at} ${isSymbolicLink ? await fs.readlink(at) : await fs.readUtf8(at)}`);
  }
  return lines.sort();
};

/** Moves `sub`, and answers the refusal of the move if there is one. */
const moved = async (
  { open, confined }: ConfinedDisk,
  depth: Layout['depth'],
): Promise<unknown> => {
  const to = (depth === 'same' ? 'sub2' : 'e/sub') as FilePath;
  const repository = await connectedRepository(confined, SUB);
  const { entries } = await readIndex(open);
  const source = { workDir: open.layout.workDir as string, entries };
  await open.fs.mkdir(workPath(open, 'e'));
  await open.fs.rename(workPath(open, 'sub'), workPath(open, to));
  const sut = createSubmoduleMover(confined, source).follow;
  try {
    await sut({ from: SUB, to, repository });
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  return undefined;
};

const nestedPointer = (open: Context): Promise<string> =>
  open.fs.readUtf8(workPath(open, 'e/sub/in/.git'));

const LINKED_INTO_THE_REPOSITORY: ReadonlyArray<{
  readonly given: string;
  readonly layout: Partial<Layout>;
}> = [
  { given: 'whose nested .git is a link to its config', layout: { dotGit: 'config' } },
  { given: 'whose nested path is a link to it', layout: { path: '' } },
  { given: 'whose own config is a link to its config', layout: { config: 'config' } },
];

describe('createSubmoduleMover beside a repository its commondir names', () => {
  describe('Given an arbitrary layout of a moved submodule', () => {
    describe('When it follows the move', () => {
      it('Then nothing outside the superproject changes', async () => {
        await fc.assert(
          fc.asyncProperty(layoutArb, async (layout) => {
            // Arrange
            const disk = confinedDisk();
            await layOut(disk, layout);
            const before = await listing(disk.open.fs, disk.outside('victim'));

            // Act
            await moved(disk, layout.depth);

            // Assert
            expect(await listing(disk.open.fs, disk.outside('victim'))).toEqual(before);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });

  describe.each(LINKED_INTO_THE_REPOSITORY)(
    'Given a submodule with a commondir, $given',
    ({ layout }) => {
      describe('When it follows the move', () => {
        it('Then it throws PERMISSION_DENIED and the repository keeps every byte', async () => {
          // Arrange
          const disk = confinedDisk();
          await layOut(disk, { ...PLAIN, ...layout });
          const before = await listing(disk.open.fs, disk.outside('victim'));

          // Act
          const result = await moved(disk, 'same');

          // Assert
          expect(result).toMatchObject({ code: 'PERMISSION_DENIED' });
          expect(await listing(disk.open.fs, disk.outside('victim'))).toEqual(before);
        });
      });
    },
  );

  describe('Given a submodule whose git directory holds a commondir and no objects', () => {
    describe('When it follows the move', () => {
      it('Then the nested one is followed, and core.worktree stays in the named directory', async () => {
        // Arrange
        const disk = confinedDisk();
        await layOut(disk, PLAIN);
        const { open } = disk;
        const named = `${open.layout.gitDir}/modules/sub`;
        await open.fs.rmRecursive(`${named}/objects`);
        await open.fs.rmRecursive(`${named}/refs`);
        await open.fs.writeUtf8(`${named}/config`, '');
        const before = await listing(open.fs, disk.outside('victim'));

        // Act
        const result = await moved(disk, 'deeper');

        // Assert
        expect(result).toBeUndefined();
        expect(await open.fs.readUtf8(workPath(open, 'e/sub/in/.git'))).toBe(
          'gitdir: ../../../.git/modules/sub/modules/in\n',
        );
        expect(await open.fs.readUtf8(`${named}/config`)).toBe(
          '[core]\n\tworktree = ../../../e/sub\n',
        );
        expect(await open.fs.readUtf8(`${named}/modules/in/config`)).toContain(
          'worktree = ../../../../../e/sub/in',
        );
        expect(await listing(open.fs, disk.outside('victim'))).toEqual(before);
      });
    });
  });

  describe('Given a nested submodule active in the named directory alone', () => {
    describe('When it follows the move', () => {
      it('Then it is left as it is: the config is the one commondir names', async () => {
        // Arrange
        const disk = confinedDisk();
        await layOut(disk, PLAIN);
        await disk.open.fs.writeUtf8(`${disk.outside('victim/.git')}/config`, '');
        const before = await disk.open.fs.readUtf8(workPath(disk.open, 'sub/in/.git'));

        // Act
        const result = await moved(disk, 'deeper');

        // Assert
        expect(result).toBeUndefined();
        expect(await nestedPointer(disk.open)).toBe(before);
      });
    });
  });
});
