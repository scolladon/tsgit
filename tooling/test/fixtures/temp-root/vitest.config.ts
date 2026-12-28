import * as path from 'node:path';

import { defineConfig } from 'vitest/config';

const project = (name: string) => ({
  extends: true as const,
  test: { name, include: ['*.test.ts'], env: { TEMP_ROOT_FIXTURE_MODE: name } },
});

/** Spawned by `vitest-temp-root.test.ts`; no config of the repository collects it. */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    // The results cache would land in the source tree, next to this file.
    cache: false,
    globalSetup: [path.resolve(import.meta.dirname, '../../../vitest-temp-root.setup.ts')],
    projects: [project('passing'), project('failing'), project('waiting')],
  },
});
