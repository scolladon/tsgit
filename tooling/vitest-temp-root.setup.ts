/**
 * Vitest `globalSetup`: gives the process one temp root, so whatever a test
 * leaves under `os.tmpdir()` goes away with the run. Every project inherits this
 * file; only the root project acts, which is what makes it one root per process.
 */
import * as os from 'node:os';
import type { TestProject } from 'vitest/node';

import {
  createRunRoot,
  redirectTempDir,
  removeRunRoot,
  sweepDeadRunRoots,
} from './temp-run-root.ts';

export default async (project: TestProject): Promise<(() => Promise<void>) | undefined> => {
  if (!project.isRootProject()) return undefined;
  const base = os.tmpdir();
  await sweepDeadRunRoots(base);
  const root = await createRunRoot(base);
  const restoreEnv = redirectTempDir(root);
  return async () => {
    // Restored first: a failed removal must not leave it naming a half-removed root.
    restoreEnv();
    await removeRunRoot(root);
  };
};
