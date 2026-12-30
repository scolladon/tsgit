import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { clone } from '../../../../src/application/commands/clone.js';
import { init } from '../../../../src/application/commands/init.js';
import { TsgitError } from '../../../../src/domain/index.js';
import type { Context } from '../../../../src/ports/context.js';
import type { HttpTransport } from '../../../../src/ports/http-transport.js';
import { buildSubmoduleRemote } from './submodule-network-fixture.js';

const URL = 'https://remote.example/r.git';

const refusing: HttpTransport = {
  request: async () => ({
    statusCode: 404,
    headers: {},
    body: new ReadableStream({ start: (controller) => controller.close() }),
  }),
};

const RIVALS = {
  clone: (ctx: Context): Promise<unknown> => clone(ctx, { url: URL }),
  init: (ctx: Context): Promise<unknown> => init(ctx),
} as const;
const TARGETS = ['missing', 'an empty git directory'] as const;
const MOMENTS = ['before', 'as its first file is made', 'request 1', 'request 2'] as const;

interface Scene {
  readonly rival: keyof typeof RIVALS;
  readonly target: (typeof TARGETS)[number];
  readonly moment: (typeof MOMENTS)[number];
  readonly answers: boolean;
}

const SCENES: ReadonlyArray<Scene> = (['clone', 'init'] as const).flatMap((rival) =>
  TARGETS.flatMap((target) =>
    MOMENTS.flatMap((moment) =>
      [true, false].map((answers) => ({ rival, target, moment, answers })),
    ),
  ),
);

/** Every file below `dir` with its bytes; none where there is no directory. */
const filesIn = async (ctx: Context, dir: string): Promise<ReadonlyArray<string>> => {
  if (!(await ctx.fs.exists(dir))) return [];
  const found: string[] = [];
  for (const { name, isDirectory } of await ctx.fs.readdir(dir)) {
    const at = `${dir}/${name}`;
    if (isDirectory) found.push(...(await filesIn(ctx, at)));
    else found.push(`${at} ${Buffer.from(await ctx.fs.read(at)).toString('hex')}`);
  }
  return found.sort();
};

const servedBy = async (ctx: Context, content: string): Promise<HttpTransport> => {
  const branches = [{ name: 'main', file: 'f', content }];
  return (await buildSubmoduleRemote(ctx, { branches, head: 'main' })).transport;
};

/** Whether the command answered; anything but a refusal goes through. */
const isAnswered = async (command: Promise<unknown>): Promise<boolean> => {
  try {
    await command;
    return true;
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return false;
  }
};

/** A clone met at `moment` by a rival for its place, and the files of a rival that got it. */
const arrange = async ({ rival, target, moment, answers }: Scene) => {
  const base = createMemoryContext();
  if (target !== 'missing') await base.fs.mkdir(base.layout.gitDir);
  const theirs = { ...base, transport: await servedBy(base, 'theirs\n') } as Context;
  let owned: ReadonlyArray<string> | undefined;
  const meet = async (now: string): Promise<void> => {
    if (now !== moment || !(await isAnswered(RIVALS[rival](theirs)))) return;
    owned = await filesIn(base, base.layout.gitDir);
  };
  const peer = answers ? await servedBy(base, 'ours\n') : refusing;
  let requests = 0;
  const transport: HttpTransport = {
    request: async (request) => {
      requests += 1;
      await meet(`request ${requests}`);
      return peer.request(request);
    },
  };
  const fs = Object.assign(Object.create(base.fs) as typeof base.fs, {
    writeExclusive: async (file: string, data: Uint8Array): Promise<void> => {
      if (file.endsWith('/HEAD')) await meet('as its first file is made');
      await base.fs.writeExclusive(file, data);
    },
  });
  await meet('before');
  return { ctx: { ...base, fs, transport } as Context, ownedByRival: () => owned };
};

describe('Given a clone and a rival for its place', () => {
  describe('When the rival comes before it, as it starts or while it waits, and its peer answers or not', () => {
    it('Then a repository the rival has made is there afterwards, as it was', async () => {
      // Arrange
      const sut = clone;
      let made = 0;
      for (const scene of SCENES) {
        const { ctx, ownedByRival } = await arrange(scene);

        // Act
        const result = await isAnswered(sut(ctx, { url: URL }));

        // Assert
        const owned = ownedByRival();
        const shown = JSON.stringify(scene);
        if (owned === undefined) {
          expect(result, shown).toBe(scene.answers);
          continue;
        }
        made += 1;
        expect(result, shown).toBe(false);
        expect(await filesIn(ctx, ctx.layout.gitDir), shown).toEqual(owned);
      }
      expect(made).toBeGreaterThan(0);
    });
  });
});
