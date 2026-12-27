/**
 * Runtime-parity driver — Bun × Node adapter.
 *
 * Iterates every scenario in the shared `SCENARIOS` registry, runs it
 * against the Node adapter loaded from `dist/esm/index.node.js` (the
 * Node-conditional entry users get via `import '@scolladon/tsgit'`
 * on Bun's Node-compat surface), and asserts the result against the
 * scenario's golden. A divergence here is most likely Bun's
 * `node:fs` / `node:crypto` polyfill differing from Node's.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { openRepository } from '../../../dist/esm/index.node.js';
import { runScenario } from '../../parity/run-scenario.ts';
import { SCENARIOS } from '../../parity/scenarios/index.ts';
import type { ScenarioInputs } from '../../parity/scenarios/types.ts';

const stageFiles = async (rootDir: string, inputs: ScenarioInputs): Promise<void> => {
  for (const file of inputs.files) {
    const absolute = path.join(rootDir, file.path);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, file.content);
  }
};

const BUN_RUNTIME = 'bun';
const supported = SCENARIOS.filter((s) => !s.unsupportedRuntimes?.includes(BUN_RUNTIME));

describe.each(supported)('Given the $name scenario', (scenario) => {
  let tmpDir = '';

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-bun-node-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('When the Bun driver runs it against the Node adapter', () => {
    it('Then the result matches the scenario expected golden', async () => {
      // Arrange
      await stageFiles(tmpDir, scenario.inputs);
      const sut = await openRepository({ cwd: tmpDir, ...scenario.openOptions });

      // Act
      const result = await runScenario(sut, scenario);

      // Assert
      expect(result).toEqual(scenario.expected);
    });
  });
});

describe('Given a directory on disk', () => {
  let tmpDir = '';

  beforeEach(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-bun-name-')));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const nameCases = [
    { held: 'U+FFFD', bytes: Buffer.from('a\uFFFDb'), listed: 'a\uFFFDb', skipped: false },
    {
      held: 'a byte that is not UTF-8',
      bytes: Buffer.from('a\xE9b', 'latin1'),
      listed: 'a\uDCE9b',
      skipped: process.platform !== 'linux',
    },
  ];

  for (const { held, bytes, listed, skipped } of nameCases) {
    describe(`When the Node adapter lists a file whose name holds ${held}`, () => {
      it.skipIf(skipped)('Then both listings hold that name, typed as a file', async () => {
        // Arrange
        await writeFile(Buffer.concat([Buffer.from(`${tmpDir}/`), bytes]), 'x');
        const { ctx } = await openRepository({ cwd: tmpDir });
        const sut = ctx.fs;

        // Act
        const sorted = await sut.readdir(tmpDir);
        const inOsOrder = await sut.readdirInOsOrder?.(tmpDir);

        // Assert
        const expected = { name: listed, isFile: true, isDirectory: false, isSymbolicLink: false };
        expect(sorted).toEqual([expected]);
        expect(inOsOrder).toEqual([expected]);
      });
    });
  }

  describe('When the Node adapter writes, then removes, in a directory whose name is not UTF-8', () => {
    it.skipIf(process.platform !== 'linux')('Then only the file it names is touched', async () => {
      // Arrange
      const raw = Buffer.from(`${tmpDir}/d\xE9/`, 'latin1');
      const beside = path.join(tmpDir, 'd\uFFFD');
      await mkdir(raw);
      await mkdir(beside);
      await writeFile(path.join(beside, 'f'), 'kept');
      const { ctx } = await openRepository({ cwd: tmpDir });
      const sut = ctx.fs;

      // Act
      await sut.write(`${tmpDir}/d\uDCE9/f`, new Uint8Array([1]));
      const written = await readdir(raw);
      await sut.rm(`${tmpDir}/d\uDCE9/f`);

      // Assert
      expect(written).toEqual(['f']);
      expect(await readdir(raw)).toEqual([]);
      expect(await readdir(beside)).toEqual(['f']);
    });
  });

  describe('When the Node adapter reads a link whose target holds U+FFFD', () => {
    it('Then the target is the one written', async () => {
      // Arrange
      await symlink('t\uFFFD', path.join(tmpDir, 'link'));
      const { ctx } = await openRepository({ cwd: tmpDir });
      const sut = ctx.fs;

      // Act
      const result = await sut.readlink(path.join(tmpDir, 'link'));

      // Assert
      expect(result).toBe('t\uFFFD');
    });
  });
});
