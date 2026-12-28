import { mkdtemp, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

const MODE = process.env.TEMP_ROOT_FIXTURE_MODE ?? '';
const REPORT_DIR = process.env.TEMP_ROOT_REPORT_DIR ?? '';
// Long enough to be killed while waiting, short enough that the worker the kill
// orphans ends by itself.
const WAIT_MS = 20_000;
// Vitest's default would end the wait, and with it the run, after 5 s.
const TEST_TIMEOUT_MS = 2 * WAIT_MS;

describe('Given a test that never removes its temp directory', () => {
  describe('When it runs', () => {
    it(
      'Then it reports the directory it left, and fails only in the failing project',
      async () => {
        // Arrange
        const sut = mkdtemp;

        // Act
        const left = await sut(path.join(os.tmpdir(), 'tsgit-left-behind-'));
        await writeFile(path.join(REPORT_DIR, MODE), left);
        if (MODE === 'waiting') await sleep(WAIT_MS);

        // Assert
        expect(MODE).not.toBe('failing');
      },
      TEST_TIMEOUT_MS,
    );
  });
});
