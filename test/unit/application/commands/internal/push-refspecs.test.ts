import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  finalizePushRefspecs,
  type PushRefspecPlan,
  planPushRefspecs,
} from '../../../../../src/application/commands/internal/push-refspecs.js';
import type { ParsedRefspec } from '../../../../../src/application/commands/internal/refspec.js';
import type { ParsedConfig } from '../../../../../src/application/primitives/config-read.js';
import { readHeadRaw } from '../../../../../src/application/primitives/internal/repo-state.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import { ObjectId, RefName } from '../../../../../src/domain/objects/object-id.js';
import type { Advertisement } from '../../../../../src/domain/protocol/index.js';
import { seedRepo } from '../fixtures.js';

const EMPTY_ADVERTISEMENT: Advertisement = { refs: [], capabilities: [] };
const OID_A = ObjectId.from('a'.repeat(40));
const OID_B = ObjectId.from('b'.repeat(40));
const DEFAULT_MATCHING_PLAN = {
  kind: 'matching',
  force: 'normal',
  refspecs: [],
  written: [],
};

describe('Given push.default=current and an attached branch', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then the plan pushes the current branch to the same-named ref', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = { push: { default: 'current' } };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert
      expect(result).toEqual({
        kind: 'fixed',
        refspecs: [
          { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/main', isDelete: false },
        ],
        written: ['refs/heads/main:refs/heads/main'],
      });
    });
  });
});

describe('Given a detached HEAD with no explicit refspec', () => {
  describe('When planPushRefspecs runs under a push.default that requires an attached branch', () => {
    it.each([
      {
        pushDefault: 'current' as const,
        head: '1111111111111111111111111111111111111111',
        label: 'push.default=current throws PUSH_DETACHED_NO_REFSPEC',
      },
      {
        pushDefault: 'upstream' as const,
        head: '5555555555555555555555555555555555555555',
        label: 'push.default=upstream throws PUSH_DETACHED_NO_REFSPEC',
      },
      {
        pushDefault: 'simple' as const,
        head: '6666666666666666666666666666666666666666',
        label: 'push.default=simple throws PUSH_DETACHED_NO_REFSPEC',
      },
    ])('Then $label', async ({ pushDefault, head: detachedHead }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { head: detachedHead });
      const config: ParsedConfig = { push: { default: pushDefault } };
      const head = await readHeadRaw(ctx);

      // Act
      let caught: unknown;
      try {
        await planPushRefspecs(config, {}, head);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('PUSH_DETACHED_NO_REFSPEC');
    });
  });
});

describe('Given explicit refspecs and push.default=current with a detached HEAD', () => {
  describe('When planPushRefspecs runs', () => {
    it('Then the explicit refspecs win and push.default is never consulted', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { head: '2222222222222222222222222222222222222222' });
      const config: ParsedConfig = { push: { default: 'current' } };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(
        config,
        { refspecs: ['refs/heads/feature:refs/heads/feature'] },
        head,
      );

      // Assert
      expect(result).toEqual({
        kind: 'explicit',
        refspecs: [
          {
            force: 'normal',
            src: 'refs/heads/feature',
            dst: 'refs/heads/feature',
            isDelete: false,
          },
        ],
        written: ['refs/heads/feature:refs/heads/feature'],
      });
    });
  });
});

describe('Given an attached branch, a central remote, and no branch.merge configured', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it.each([
      {
        config: {} as ParsedConfig,
        label:
          'an unset push.default (simple is the default mode) throws NO_UPSTREAM_CONFIGURED, not the old unconditional current-branch push',
      },
      {
        config: {
          push: { default: 'upstream' },
          branch: new Map([['main', { remote: 'origin' }]]),
        } as ParsedConfig,
        label: 'push.default=upstream throws NO_UPSTREAM_CONFIGURED',
      },
      {
        config: {
          push: { default: 'simple' },
          branch: new Map([['main', { remote: 'origin' }]]),
        } as ParsedConfig,
        label: 'push.default=simple throws NO_UPSTREAM_CONFIGURED',
      },
    ])('Then $label', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const head = await readHeadRaw(ctx);

      // Act
      let caught: unknown;
      try {
        await planPushRefspecs(config, {}, head);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('NO_UPSTREAM_CONFIGURED');
      expect(data).toMatchObject({ branch: 'refs/heads/main' });
    });
  });
});

describe('Given an attached branch on a central remote with two branch.merge values', () => {
  describe.each(['upstream', 'simple'] as const)(
    'When planPushRefspecs runs under push.default=%s',
    (pushDefault) => {
      it('Then it refuses to push with PUSH_MULTIPLE_UPSTREAMS', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const merges = ['refs/heads/main', 'refs/heads/two'];
        const tracking = { remote: 'origin', merge: 'refs/heads/main', merges };
        const config: ParsedConfig = {
          push: { default: pushDefault },
          branch: new Map([['main', tracking]]),
        };
        const head = await readHeadRaw(ctx);
        const sut = planPushRefspecs;

        // Act
        const result = await sut(config, {}, head).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'PUSH_MULTIPLE_UPSTREAMS',
          branch: 'refs/heads/main',
        });
      });
    },
  );
});

describe('Given an attached branch with branch.merge but no branch.remote', () => {
  describe.each(['upstream', 'simple'] as const)(
    'When planPushRefspecs runs under push.default=%s',
    (pushDefault) => {
      it('Then it refuses with NO_UPSTREAM_CONFIGURED', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const tracking = { merge: 'refs/heads/main', merges: ['refs/heads/main'] };
        const config: ParsedConfig = {
          push: { default: pushDefault },
          branch: new Map([['main', tracking]]),
        };
        const head = await readHeadRaw(ctx);
        const sut = planPushRefspecs;

        // Act
        const result = await sut(config, {}, head).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'NO_UPSTREAM_CONFIGURED',
          branch: 'refs/heads/main',
        });
      });
    },
  );
});

describe('Given push.default=matching and an attached branch', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then it returns a deferred matching plan, without resolving any refspec yet', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = { push: { default: 'matching' } };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert
      expect(result).toEqual(DEFAULT_MATCHING_PLAN);
    });
  });
});

describe('Given push.default=matching and a detached HEAD', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then it still returns a deferred matching plan, proving matching is HEAD-independent', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { head: '3333333333333333333333333333333333333333' });
      const config: ParsedConfig = { push: { default: 'matching' } };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert — no detached refusal, unlike current/upstream/simple/nothing.
      expect(result).toEqual(DEFAULT_MATCHING_PLAN);
    });
  });
});

describe('Given push.default=nothing', () => {
  describe('When planPushRefspecs runs with no usable explicit refspec', () => {
    it.each([
      {
        head: undefined,
        opts: {},
        label: 'an attached branch with no explicit refspec throws PUSH_DEFAULT_NOTHING',
      },
      {
        head: '4444444444444444444444444444444444444444',
        opts: {},
        label: 'a detached HEAD with no explicit refspec throws PUSH_DEFAULT_NOTHING',
      },
      {
        head: undefined,
        opts: { refspecs: [] },
        label:
          'an empty explicit refspecs array falls through to push.default and throws PUSH_DEFAULT_NOTHING (opts.refspecs.length > 0 is load-bearing)',
      },
    ])('Then $label', async ({ head: detachedHead, opts }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, detachedHead === undefined ? {} : { head: detachedHead });
      const config: ParsedConfig = { push: { default: 'nothing' } };
      const head = await readHeadRaw(ctx);

      // Act
      let caught: unknown;
      try {
        await planPushRefspecs(config, opts, head);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('PUSH_DEFAULT_NOTHING');
    });
  });
});

describe('Given explicit refspecs and push.default=nothing', () => {
  describe('When planPushRefspecs runs', () => {
    it('Then the explicit refspecs win and push.default is never consulted', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = { push: { default: 'nothing' } };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(
        config,
        { refspecs: ['refs/heads/feature:refs/heads/feature'] },
        head,
      );

      // Assert
      expect(result).toEqual({
        kind: 'explicit',
        refspecs: [
          {
            force: 'normal',
            src: 'refs/heads/feature',
            dst: 'refs/heads/feature',
            isDelete: false,
          },
        ],
        written: ['refs/heads/feature:refs/heads/feature'],
      });
    });
  });
});

describe('Given push.default=upstream with a triangular remote', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it.each([
      {
        config: {
          push: { default: 'upstream' },
          remotePushDefault: 'pushdef',
          branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/main' }]]),
        } as ParsedConfig,
        opts: {},
        expectedRemote: 'pushdef',
        label:
          'branch.merge set: throws PUSH_REMOTE_NOT_UPSTREAM even though an upstream is configured',
      },
      {
        config: {
          push: { default: 'upstream' },
          remotePushDefault: 'pushdef',
          branch: new Map([['main', { remote: 'origin' }]]),
        } as ParsedConfig,
        opts: {},
        expectedRemote: 'pushdef',
        label:
          'no branch.merge configured: throws PUSH_REMOTE_NOT_UPSTREAM, not NO_UPSTREAM_CONFIGURED (triangular dominates)',
      },
      {
        config: {
          push: { default: 'upstream' },
          branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/main' }]]),
        } as ParsedConfig,
        opts: { remote: 'other-remote' },
        expectedRemote: 'other-remote',
        label:
          'an explicit opts.remote overriding a central branch.remote is treated as the push remote for the triangular check',
      },
    ])('Then $label', async ({ config, opts, expectedRemote }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const head = await readHeadRaw(ctx);

      // Act
      let caught: unknown;
      try {
        await planPushRefspecs(config, opts, head);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('PUSH_REMOTE_NOT_UPSTREAM');
      expect(data).toMatchObject({ remote: expectedRemote, branch: 'refs/heads/main' });
    });
  });
});

describe('Given push.default=upstream with a central remote and branch.merge set to a different name', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then the plan pushes the current branch to the configured upstream ref', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = {
        push: { default: 'upstream' },
        branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/other' }]]),
      };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert
      expect(result).toEqual({
        kind: 'fixed',
        refspecs: [
          { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/other', isDelete: false },
        ],
        written: ['refs/heads/main:refs/heads/other'],
      });
    });
  });
});

describe('Given push.default=simple with a triangular remote and branch.merge set to a different name', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then the plan pushes the current branch to the same-named ref, bypassing the name-mismatch check', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = {
        push: { default: 'simple' },
        remotePushDefault: 'pushdef',
        branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/other' }]]),
      };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert
      expect(result).toEqual({
        kind: 'fixed',
        refspecs: [
          { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/main', isDelete: false },
        ],
        written: ['refs/heads/main:refs/heads/main'],
      });
    });
  });
});

describe('Given push.default=simple with a central remote and branch.merge set to a different name', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then it throws PUSH_UPSTREAM_NAME_MISMATCH', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = {
        push: { default: 'simple' },
        branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/other' }]]),
      };
      const head = await readHeadRaw(ctx);

      // Act
      let caught: unknown;
      try {
        await planPushRefspecs(config, {}, head);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('PUSH_UPSTREAM_NAME_MISMATCH');
      expect(data).toMatchObject({ branch: 'refs/heads/main', upstream: 'refs/heads/other' });
    });
  });
});

describe('Given push.default=simple with a central remote and branch.merge set to the same name', () => {
  describe('When planPushRefspecs runs with no explicit refspec', () => {
    it('Then the plan pushes the current branch to the configured upstream ref', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const config: ParsedConfig = {
        push: { default: 'simple' },
        branch: new Map([['main', { remote: 'origin', merge: 'refs/heads/main' }]]),
      };
      const head = await readHeadRaw(ctx);

      // Act
      const result = await planPushRefspecs(config, {}, head);

      // Assert
      expect(result).toEqual({
        kind: 'fixed',
        refspecs: [
          { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/main', isDelete: false },
        ],
        written: ['refs/heads/main:refs/heads/main'],
      });
    });
  });
});

describe('Given an explicit or fixed refspec plan', () => {
  describe('When finalizePushRefspecs resolves it against an advertisement', () => {
    it('Then it passes the refspecs through unchanged', () => {
      // Arrange
      const plan: PushRefspecPlan = {
        kind: 'fixed',
        refspecs: [
          { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/main', isDelete: false },
        ],
        written: ['refs/heads/main:refs/heads/main'],
      };

      const explicit: ReadonlyArray<ParsedRefspec> = [
        { force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/main', isDelete: false },
      ];

      // Act
      const result = finalizePushRefspecs(plan, explicit, EMPTY_ADVERTISEMENT, []);

      // Assert
      expect(result).toBe(explicit);
    });
  });
});

describe('Given a matching refspec plan', () => {
  const plan: PushRefspecPlan = {
    kind: 'matching',
    force: 'normal',
    refspecs: [],
    written: [],
  };
  const MAIN = RefName.from('refs/heads/main');
  const FEATURE = RefName.from('refs/heads/feature');

  describe('When finalizePushRefspecs resolves it against an advertisement with only some local branches present', () => {
    it('Then it pushes only the locally-present branches that the remote also advertises', () => {
      // Arrange
      const adv: Advertisement = {
        capabilities: [],
        refs: [{ name: 'refs/heads/main', id: OID_A }],
      };

      // Act
      const result = finalizePushRefspecs(plan, [], adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([
        {
          force: 'normal',
          src: 'refs/heads/main',
          dst: 'refs/heads/main',
          isDelete: false,
          origin: 'listed',
        },
      ]);
    });
  });

  describe('When finalizePushRefspecs resolves it against an advertisement carrying every local branch', () => {
    it('Then it pushes every local branch, one refspec per name', () => {
      // Arrange
      const adv: Advertisement = {
        capabilities: [],
        refs: [
          { name: 'refs/heads/main', id: OID_A },
          { name: 'refs/heads/feature', id: OID_B },
        ],
      };

      // Act
      const result = finalizePushRefspecs(plan, [], adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([
        {
          force: 'normal',
          src: 'refs/heads/main',
          dst: 'refs/heads/main',
          isDelete: false,
          origin: 'listed',
        },
        {
          force: 'normal',
          src: 'refs/heads/feature',
          dst: 'refs/heads/feature',
          isDelete: false,
          origin: 'listed',
        },
      ]);
    });
  });

  describe('When finalizePushRefspecs resolves it against an advertisement that shares no branch name with any local branch', () => {
    it('Then it returns an empty refspec list, a no-op push', () => {
      // Arrange
      const adv: Advertisement = {
        capabilities: [],
        refs: [{ name: 'refs/heads/unrelated', id: OID_A }],
      };

      // Act
      const result = finalizePushRefspecs(plan, [], adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([]);
    });
  });
});

describe('Given a forced matching refspec plan', () => {
  const MAIN = RefName.from('refs/heads/main');
  const FEATURE = RefName.from('refs/heads/feature');
  const plan: PushRefspecPlan = { kind: 'matching', force: 'force', refspecs: [], written: [] };
  const adv: Advertisement = {
    capabilities: [],
    refs: [
      { name: 'refs/heads/main', id: OID_A },
      { name: 'refs/heads/feature', id: OID_B },
    ],
  };

  describe('When finalizePushRefspecs expands it', () => {
    it('Then every expansion carries the forced flag', () => {
      // Arrange
      const sut = finalizePushRefspecs;

      // Act
      const result = sut(plan, [], adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([
        {
          force: 'force',
          src: 'refs/heads/main',
          dst: 'refs/heads/main',
          isDelete: false,
          origin: 'listed',
        },
        {
          force: 'force',
          src: 'refs/heads/feature',
          dst: 'refs/heads/feature',
          isDelete: false,
          origin: 'listed',
        },
      ]);
    });
  });
});

describe('Given a matching refspec plan and explicit entries claiming destinations', () => {
  const MAIN = RefName.from('refs/heads/main');
  const FEATURE = RefName.from('refs/heads/feature');
  const plan: PushRefspecPlan = { kind: 'matching', force: 'normal', refspecs: [], written: [] };
  const adv: Advertisement = {
    capabilities: [],
    refs: [
      { name: 'refs/heads/main', id: OID_A },
      { name: 'refs/heads/feature', id: OID_B },
    ],
  };

  describe('When an explicit refspec targets an advertised branch', () => {
    it('Then that branch is not expanded again and the explicit entry comes first', () => {
      // Arrange
      const explicit: ReadonlyArray<ParsedRefspec> = [
        { force: 'normal', src: 'refs/heads/other', dst: 'refs/heads/main', isDelete: false },
      ];
      const sut = finalizePushRefspecs;

      // Act
      const result = sut(plan, explicit, adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([
        ...explicit,
        {
          force: 'normal',
          src: 'refs/heads/feature',
          dst: 'refs/heads/feature',
          isDelete: false,
          origin: 'listed',
        },
      ]);
    });
  });

  describe('When an explicit delete targets an advertised branch', () => {
    it('Then that branch is not expanded and the delete comes first', () => {
      // Arrange
      const explicit: ReadonlyArray<ParsedRefspec> = [
        { force: 'normal', src: '', dst: 'refs/heads/main', isDelete: true },
      ];
      const sut = finalizePushRefspecs;

      // Act
      const result = sut(plan, explicit, adv, [MAIN, FEATURE]);

      // Assert
      expect(result).toEqual([
        ...explicit,
        {
          force: 'normal',
          src: 'refs/heads/feature',
          dst: 'refs/heads/feature',
          isDelete: false,
          origin: 'listed',
        },
      ]);
    });
  });

  describe('When the peer advertises a tag named like a local branch and no such head', () => {
    it('Then the branch is not expanded', () => {
      // Arrange
      const tagOnly: Advertisement = {
        capabilities: [],
        refs: [{ name: 'refs/tags/main', id: OID_A }],
      };
      const sut = finalizePushRefspecs;

      // Act
      const result = sut(plan, [], tagOnly, [MAIN]);

      // Assert
      expect(result).toEqual([]);
    });
  });
});

type PlannerRow = {
  readonly refspecs: ReadonlyArray<string>;
  readonly force: 'force' | 'normal';
};

const MATCHING_ROWS: ReadonlyArray<PlannerRow> = [
  { refspecs: [':'], force: 'normal' },
  { refspecs: ['+:'], force: 'force' },
  { refspecs: [':', '+:'], force: 'force' },
  { refspecs: ['+:', ':'], force: 'force' },
  { refspecs: [':', ':'], force: 'normal' },
];

describe('Given explicit refspecs made only of the matching refspec', () => {
  describe.each(MATCHING_ROWS)(
    'When planPushRefspecs runs with $refspecs',
    ({ refspecs, force }) => {
      it('Then it returns a matching plan carrying the written force', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const head = await readHeadRaw(ctx);
        const sut = planPushRefspecs;

        // Act
        const result = await sut({}, { refspecs }, head);

        // Assert
        expect(result).toEqual({ kind: 'matching', force, refspecs: [], written: [] });
      });
    },
  );

  describe('When push.default is nothing', () => {
    it('Then the matching plan is returned without refusing', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const head = await readHeadRaw(ctx);
      const sut = planPushRefspecs;

      // Act
      const result = await sut({ push: { default: 'nothing' } }, { refspecs: [':'] }, head);

      // Assert
      expect(result).toEqual(DEFAULT_MATCHING_PLAN);
    });
  });

  describe('When HEAD is detached', () => {
    it('Then the matching plan is returned without refusing', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { head: '3333333333333333333333333333333333333333' });
      const head = await readHeadRaw(ctx);
      const sut = planPushRefspecs;

      // Act
      const result = await sut({}, { refspecs: [':'] }, head);

      // Assert
      expect(result).toEqual(DEFAULT_MATCHING_PLAN);
    });
  });
});

const parsedEntry = (dst: string, isDelete: boolean): ParsedRefspec =>
  ({
    force: 'normal',
    src: isDelete ? '' : 'refs/heads/main',
    dst,
    isDelete,
  }) as ParsedRefspec;

type MixedRow = {
  readonly refspecs: ReadonlyArray<string>;
  readonly force: 'force' | 'normal';
  readonly entries: ReadonlyArray<ParsedRefspec>;
  readonly written: ReadonlyArray<string>;
};

const MIXED_ROWS: ReadonlyArray<MixedRow> = [
  {
    refspecs: [':', 'main:refs/heads/y'],
    force: 'normal',
    entries: [parsedEntry('refs/heads/y', false)],
    written: ['main:refs/heads/y'],
  },
  {
    refspecs: ['main:refs/heads/y', '+:'],
    force: 'force',
    entries: [parsedEntry('refs/heads/y', false)],
    written: ['main:refs/heads/y'],
  },
  {
    refspecs: [':', ':refs/heads/x'],
    force: 'normal',
    entries: [parsedEntry('refs/heads/x', true)],
    written: [':refs/heads/x'],
  },
];

describe('Given the matching refspec written beside explicit refspecs', () => {
  describe.each(MIXED_ROWS)(
    'When planPushRefspecs runs with $refspecs',
    ({ refspecs, force, entries, written }) => {
      it('Then it returns a matching plan carrying the explicit entries', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const head = await readHeadRaw(ctx);
        const sut = planPushRefspecs;

        // Act
        const result = await sut({}, { refspecs }, head);

        // Assert
        expect(result).toEqual({ kind: 'matching', force, refspecs: entries, written });
      });
    },
  );

  describe('When a sibling refspec is malformed', () => {
    it('Then it refuses with the sibling raw text', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, {});
      const head = await readHeadRaw(ctx);
      const sut = planPushRefspecs;

      // Act
      const caught = await sut({}, { refspecs: [':', 'a:b:c'] }, head).catch((e: unknown) => e);

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'REFSPEC_INVALID',
        raw: 'a:b:c',
        reason: 'refspec must contain at most one colon',
      });
    });
  });
});
