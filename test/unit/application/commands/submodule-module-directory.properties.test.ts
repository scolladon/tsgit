import { describe, expect, it } from 'vitest';
import { submoduleAdd, submoduleUpdate } from '../../../../src/application/commands/submodule.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { ObjectId } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { recordGitlink } from './submodule-fixtures.js';
import { buildSubmoduleRemote } from './submodule-network-fixture.js';

const SUB_URL = 'https://remote.example/sub.git';
const NAMES = ['a', 'a/b', 'a/b/c', 'a/d', 'b'] as const;
const HEAD_TEXT = 'ref: refs/heads/own\n';

const isAnswered = (answers: boolean, transport: Context['transport']): Context['transport'] =>
  answers
    ? transport
    : {
        // A status the transport does not retry: a fault would wait for its delays.
        request: async () => ({
          statusCode: 404,
          headers: {},
          body: new ReadableStream({ start: (controller) => controller.close() }),
        }),
      };

interface Scene {
  readonly present: ReadonlyArray<string>;
  readonly name: string;
  readonly answers: boolean;
  readonly verb: 'add' | 'update';
}

/** Every set of one to three names. */
const PRESENT = Array.from({ length: 2 ** NAMES.length }, (_, chosen) =>
  NAMES.filter((_name, bit) => Math.floor(chosen / 2 ** bit) % 2 === 1),
).filter(({ length }) => length >= 1 && length <= 3);

const SCENES: ReadonlyArray<Scene> = PRESENT.flatMap((present) =>
  NAMES.flatMap((name) =>
    [true, false].flatMap((answers) =>
      (['add', 'update'] as const).map((verb) => ({ present, name, answers, verb })),
    ),
  ),
);

const moduleDirOf = (ctx: Context, name: string): string => `${ctx.layout.gitDir}/modules/${name}`;

/** A superproject with a repository for each present name, one gitlink and its row. */
const seedScene = async ({ present, name, answers, verb }: Scene): Promise<Context> => {
  const base = await buildSeededContext();
  const { transport, commits } = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  for (const one of present) {
    await base.fs.writeUtf8(`${moduleDirOf(base, one)}/HEAD`, HEAD_TEXT);
    await base.fs.writeUtf8(`${moduleDirOf(base, one)}/objects/own`, `${one}\n`);
  }
  if (verb === 'update') {
    await base.fs.writeUtf8(
      `${base.layout.workDir}/.gitmodules`,
      `[submodule "${name}"]\n\tpath = at\n\turl = ${SUB_URL}\n`,
    );
    await recordGitlink(base, 'at', commits.get('main') as ObjectId, []);
  }
  return { ...base, transport: isAnswered(answers, transport) };
};

const run = (ctx: Context, { name, verb }: Scene): Promise<unknown> =>
  verb === 'add'
    ? submoduleAdd(ctx, { url: SUB_URL, path: 'at', name })
    : submoduleUpdate(ctx, { init: true });

const settled = async (attempt: Promise<unknown>): Promise<void> => {
  try {
    await attempt;
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
  }
};

const ownFiles = (
  ctx: Context,
  names: ReadonlyArray<string>,
): Promise<ReadonlyArray<ReadonlyArray<string>>> =>
  Promise.all(
    names.map((name) =>
      Promise.all([
        ctx.fs.readUtf8(`${moduleDirOf(ctx, name)}/HEAD`),
        ctx.fs.readUtf8(`${moduleDirOf(ctx, name)}/objects/own`),
      ]),
    ),
  );

describe('Given repositories under .git/modules that a command did not make', () => {
  describe('When add or update runs for a name, and its remote answers or not', () => {
    it('Then each of them is there afterwards, as it was', async () => {
      // Arrange
      const sut = run;
      for (const scene of SCENES) {
        const ctx = await seedScene(scene);
        const before = await ownFiles(ctx, scene.present);

        // Act
        await settled(sut(ctx, scene));

        // Assert
        expect(await ownFiles(ctx, scene.present), JSON.stringify(scene)).toEqual(before);
      }
    });
  });
});
