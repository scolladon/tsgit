/**
 * Runtime-parity driver — Deno × Node adapter.
 *
 * Iterates every scenario in the shared `SCENARIOS` registry, runs it
 * against the Node adapter loaded from `dist/esm/index.node.js` (the
 * Node-conditional entry users get via `import '@scolladon/tsgit'` on
 * Deno's Node-compat surface), and asserts the result against the
 * scenario's golden. A divergence here is most likely Deno's
 * `node:fs` / `node:crypto` polyfill differing from V8 + libuv.
 *
 * Titles use the project's 2-level GWT shortcut (Given+When in the
 * outer label, Then in the inner `t.step`) because `Deno.test` has no
 * `describe.each` analogue.
 */

import { assertEquals } from 'jsr:@std/assert@1';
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

const DENO_RUNTIME = 'deno';
const supported = SCENARIOS.filter((s) => !s.unsupportedRuntimes?.includes(DENO_RUNTIME));

for (const scenario of supported) {
  Deno.test(`Given the ${scenario.name} scenario, When the Deno driver runs it against the Node adapter`, async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-deno-node-'));
    try {
      await t.step('Then the result matches the scenario expected golden', async () => {
        // Arrange
        await stageFiles(tmpDir, scenario.inputs);
        const sut = await openRepository({ cwd: tmpDir, ...scenario.openOptions });

        // Act
        const result = await runScenario(sut, scenario);

        // Assert
        assertEquals(result, scenario.expected);
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
}

Deno.test('Given a file whose name holds U+FFFD, When the Node adapter lists its directory', async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-deno-name-')));
  try {
    await t.step('Then both listings hold that name, typed as a file', async () => {
      // Arrange
      await writeFile(path.join(tmpDir, 'a\uFFFDb'), 'x');
      const { ctx } = await openRepository({ cwd: tmpDir });
      const sut = ctx.fs;

      // Act
      const sorted = await sut.readdir(tmpDir);
      const inOsOrder = await sut.readdirInOsOrder?.(tmpDir);

      // Assert
      const expected = [
        { name: 'a\uFFFDb', isFile: true, isDirectory: false, isSymbolicLink: false },
      ];
      assertEquals(sorted, expected);
      assertEquals(inOsOrder, expected);
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

Deno.test('Given a path with a byte that is not UTF-8, When the Node adapter writes it', async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-deno-raw-')));
  try {
    await t.step('Then it is refused and no file lands under another name', async () => {
      // Arrange
      const { ctx } = await openRepository({ cwd: tmpDir });
      const sut = ctx.fs;

      // Act
      const refusal = await sut.write(`${tmpDir}/a\uDCE9b`, new Uint8Array([1])).then(
        () => undefined,
        (error) => error.data.code,
      );

      // Assert
      assertEquals(refusal, 'UNSUPPORTED_OPERATION');
      assertEquals(await readdir(tmpDir), []);
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

Deno.test('Given a link whose target holds U+FFFD, When the Node adapter reads it', async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-parity-deno-link-')));
  try {
    await t.step('Then the target is the one written', async () => {
      // Arrange
      await symlink('t\uFFFD', path.join(tmpDir, 'link'));
      const { ctx } = await openRepository({ cwd: tmpDir });
      const sut = ctx.fs;

      // Act
      const result = await sut.readlink(path.join(tmpDir, 'link'));

      // Assert
      assertEquals(result, 't\uFFFD');
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
