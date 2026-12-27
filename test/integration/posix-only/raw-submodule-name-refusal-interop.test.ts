/**
 * Cross-tool interop — a submodule whose name the host cannot store.
 *
 * APFS refuses a name that is not UTF-8, so the row runs on macOS alone.
 *
 * @proves
 *   surface:        submodule.update
 *   bucket:         cross-tool-interop
 *   unique:         a host that cannot name the git directory of a submodule refuses it, with git's state
 *   interopSurface: submodule
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { submoduleUpdate } from '../../../src/application/commands/submodule.js';
import { TsgitError } from '../../../src/domain/error.js';
import { GIT_AVAILABLE } from '../interop-helpers.js';
import {
  contextOf,
  freshClone,
  gitExitOf,
  removeSites,
  seedSuperproject,
  stateOf,
} from '../raw-submodule-name-fixtures.js';

const ROW_TIMEOUT = 60_000;

beforeAll(() => {
  if (GIT_AVAILABLE) seedSuperproject();
}, ROW_TIMEOUT);

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'darwin')(
  'raw submodule name interop, on a host that cannot name it',
  () => {
    describe('Given a submodule that nothing has cloned', () => {
      describe('When submodule.update with init runs', () => {
        it(
          'Then it is refused, as git refuses it, with the name registered',
          async () => {
            // Arrange
            const peer = freshClone();
            const own = freshClone();
            const gitExit = gitExitOf(peer, 'submodule', '-q', 'update', '--init');
            const sut = submoduleUpdate;

            // Act
            let result: unknown;
            try {
              await sut(contextOf(own), { init: true });
              expect.unreachable();
            } catch (error) {
              if (!(error instanceof TsgitError)) throw error;
              result = error.data;
            }

            // Assert
            expect(gitExit).toBe(1);
            expect(result).toStrictEqual({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'reach the git directory of a submodule',
              reason: 'the submodule name holds a byte that is not UTF-8',
            });
            expect(stateOf(own)).toStrictEqual(stateOf(peer));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
