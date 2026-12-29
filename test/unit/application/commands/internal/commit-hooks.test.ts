import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../../src/adapters/memory/memory-hook-runner.js';
import {
  applyCommitMessageHooks,
  applyEditorMessageHook,
  applyPickMessageHook,
  cleanEditorMessage,
  runPreCommitHook,
  sequencerCleanup,
} from '../../../../../src/application/commands/internal/commit-hooks.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { HookName } from '../../../../../src/domain/hooks/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { HookRunner } from '../../../../../src/ports/hook-runner.js';
import { scriptedHookRunner } from '../fixtures.js';

/**
 * Build a memory Context whose message hooks optionally overwrite
 * `.git/COMMIT_EDITMSG` with the given replacement — the only way to simulate a
 * message-rewriting hook, since a hook signals a rewrite via the file. A
 * rewrite map keyed by hook name lets a test compose prepare-commit-msg and
 * commit-msg edits in order.
 */
const hookedContext = (
  rewrites: Partial<Record<HookName, string>> = {},
  seen: { readonly name: HookName; readonly text: string }[] = [],
): Context => {
  let ctx!: Context;
  const runner: HookRunner = {
    run: async (request) => {
      const messagePath = request.args?.[0] as string;
      seen.push({ name: request.name, text: await ctx.fs.readUtf8(messagePath) });
      const replacement = rewrites[request.name];
      if (replacement !== undefined) {
        await ctx.fs.writeUtf8(messagePath, replacement);
      }
      return { kind: 'ran', exitCode: 0, stdout: '', stderr: '' };
    },
  };
  ctx = createMemoryContext({ hooks: runner });
  return ctx;
};

const CUT = '# ------------------------ >8 ------------------------\n';

const opts = { noVerify: false, allowEmptyMessage: false, source: 'message' as const };

/** The bytes of `caf`, a byte outside UTF-8 and a line feed; the escape is its text form. */
const ESCAPED = 'caf\uDCE9\n';
const ESCAPED_BYTES = Uint8Array.of(0x63, 0x61, 0x66, 0xe9, 0x0a);
const EDITED = 'th\uDCE9\n';
const EDITED_BYTES = Uint8Array.of(0x74, 0x68, 0xe9, 0x0a);

/** A memory Context whose hooks record the bytes of the message file they are handed. */
const byteReadingContext = (seen: Uint8Array[]): Context => {
  let ctx!: Context;
  const runner: HookRunner = {
    run: async (request) => {
      seen.push(await ctx.fs.read(request.args?.[0] as string));
      return { kind: 'ran', exitCode: 0, stdout: '', stderr: '' };
    },
  };
  ctx = createMemoryContext({ hooks: runner });
  return ctx;
};

describe('commands/internal commit-hooks runPreCommitHook', () => {
  describe('Given noVerify true', () => {
    describe('When runPreCommitHook', () => {
      it('Then it is a no-op despite a failing hook', async () => {
        // Arrange
        const ctx = createMemoryContext({
          hooks: new MemoryHookRunner({
            'pre-commit': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'lint' },
          }),
        });

        // Act & Assert
        await expect(runPreCommitHook(ctx, true)).resolves.toBe(false);
      });
    });
  });

  describe('Given noVerify false and a pre-commit hook that fails', () => {
    describe('When runPreCommitHook', () => {
      it('Then it throws HOOK_FAILED', async () => {
        // Arrange
        const ctx = createMemoryContext({
          hooks: new MemoryHookRunner({
            'pre-commit': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'lint' },
          }),
        });

        // Act
        let caught: unknown;
        try {
          await runPreCommitHook(ctx, false);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'pre-commit',
          exitCode: 1,
          stderr: 'lint',
        });
      });
    });
  });

  describe('Given noVerify false and no hook', () => {
    describe('When runPreCommitHook', () => {
      it('Then it reports the hook did not run', async () => {
        // Arrange
        const ctx = createMemoryContext({ hooks: new MemoryHookRunner() });

        // Act & Assert
        await expect(runPreCommitHook(ctx, false)).resolves.toBe(false);
      });
    });
  });

  describe('Given noVerify true', () => {
    describe('When runPreCommitHook', () => {
      it('Then the runner is not called', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'pre-commit': { kind: 'ran', exitCode: 0, stdout: '', stderr: '' },
        });
        const ctx = createMemoryContext({ hooks: runner });

        // Act
        await runPreCommitHook(ctx, true);

        // Assert
        expect(runner.calls).toEqual([]);
      });
    });
  });

  describe('Given a pre-commit hook that exits 0', () => {
    describe('When runPreCommitHook', () => {
      it('Then it reports the hook ran', async () => {
        // Arrange
        const ctx = createMemoryContext({
          hooks: new MemoryHookRunner({
            'pre-commit': { kind: 'ran', exitCode: 0, stdout: '', stderr: '' },
          }),
        });

        // Act & Assert
        await expect(runPreCommitHook(ctx, false)).resolves.toBe(true);
      });
    });
  });

  describe('Given no hook runner', () => {
    describe('When runPreCommitHook', () => {
      it('Then it reports the hook did not run', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act & Assert
        await expect(runPreCommitHook(ctx, false)).resolves.toBe(false);
      });
    });
  });
});

describe('commands/internal commit-hooks applyCommitMessageHooks', () => {
  describe('Given a runner and source message', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then prepare-commit-msg fires before commit-msg with the editmsg path and source', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

        // Act
        await applyCommitMessageHooks(ctx, 'msg', opts);

        // Assert
        expect(runner.calls.map((c) => c.name)).toEqual(['prepare-commit-msg', 'commit-msg']);
        expect(runner.calls[0]?.args).toEqual([editMsg, 'message']);
        expect(runner.calls[1]?.args).toEqual([editMsg]);
      });
    });
  });

  describe('Given source merge', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then prepare-commit-msg receives the merge source', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });

        // Act
        await applyCommitMessageHooks(ctx, 'msg', { ...opts, source: 'merge' });

        // Assert
        expect(runner.calls[0]?.args).toEqual([`${ctx.layout.gitDir}/COMMIT_EDITMSG`, 'merge']);
      });
    });
  });

  describe('Given noVerify true and a runner', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then prepare-commit-msg still fires, commit-msg does not, and COMMIT_EDITMSG is written', async () => {
        // Arrange — git's --no-verify bypasses only pre-commit + commit-msg;
        // prepare-commit-msg runs regardless.
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });

        // Act
        await applyCommitMessageHooks(ctx, 'msg', { ...opts, noVerify: true });

        // Assert
        expect(runner.calls.map((c) => c.name)).toEqual(['prepare-commit-msg']);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(true);
      });
    });
  });

  describe('Given no hook runner', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then it returns the message unchanged without writing the editmsg file', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await applyCommitMessageHooks(ctx, 'original', opts);

        // Assert — no runner ⇒ the round-trip is skipped entirely.
        expect(result).toBe('original');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(false);
      });
    });
  });

  describe('Given source commit', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then prepare-commit-msg receives the commit source and HEAD', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        const sut = applyCommitMessageHooks;

        // Act
        await sut(ctx, 'msg', { ...opts, source: 'commit' });

        // Assert
        expect(runner.calls[0]?.args).toEqual([
          `${ctx.layout.gitDir}/COMMIT_EDITMSG`,
          'commit',
          'HEAD',
        ]);
      });
    });
  });

  describe('Given file MERGE_MSG', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then both hooks get the MERGE_MSG path and COMMIT_EDITMSG is not created', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        const mergeMsg = `${ctx.layout.gitDir}/MERGE_MSG`;
        const sut = applyCommitMessageHooks;

        // Act
        await sut(ctx, 'msg', { ...opts, file: 'MERGE_MSG' });

        // Assert
        expect(runner.calls[0]?.args).toEqual([mergeMsg, 'message']);
        expect(runner.calls[1]?.args).toEqual([mergeMsg]);
        expect(await ctx.fs.readUtf8(mergeMsg)).toBe('msg');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(false);
      });
    });
  });

  describe('Given cleanup absent and a hook that rewrites the message keeping a comment line', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then the comment line is kept', async () => {
        // Arrange
        const ctx = hookedContext({ 'commit-msg': 'subject\n# kept\n' });
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original', opts);

        // Assert
        expect(result).toBe('subject\n# kept\n');
      });
    });
  });

  describe('Given an edited text', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then prepare-commit-msg sees the original and commit-msg sees the edited text', async () => {
        // Arrange
        const seen: { readonly name: HookName; readonly text: string }[] = [];
        const ctx = hookedContext({}, seen);
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original', { ...opts, edited: 'new subject' });

        // Assert
        expect(seen).toEqual([
          { name: 'prepare-commit-msg', text: 'original' },
          { name: 'commit-msg', text: 'new subject' },
        ]);
        expect(result).toBe('new subject\n');
      });
    });
  });

  describe('Given no edited text and a prepare-commit-msg rewrite', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then commit-msg sees the rewrite and the result carries it', async () => {
        // Arrange
        const seen: { readonly name: HookName; readonly text: string }[] = [];
        const ctx = hookedContext({ 'prepare-commit-msg': 'from prepare' }, seen);
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original', opts);

        // Assert
        expect(seen[1]).toEqual({ name: 'commit-msg', text: 'from prepare' });
        expect(result).toBe('from prepare\n');
      });
    });
  });

  describe('Given cleanup strip', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then comment lines are dropped from the re-read text', async () => {
        // Arrange
        const ctx = hookedContext();
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'subject\n# note\nbody', { ...opts, cleanup: 'strip' });

        // Assert
        expect(result).toBe('subject\nbody\n');
      });
    });
  });

  describe('Given no hook runner and an edited text', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then the edited text is returned', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original', { ...opts, edited: 'new subject' });

        // Assert
        expect(result).toBe('new subject');
      });
    });
  });

  describe('Given a cleanup mode of the editor', () => {
    describe('When applyCommitMessageHooks', () => {
      it.each([
        ['whitespace', 'a\n# n\n'],
        ['verbatim', `a  \n# n\n${CUT}gone\n`],
        ['scissors', 'a\n# n\n'],
      ] as const)(
        'Then %s cleans the text with a runner and without one',
        async (cleanup, kept) => {
          // Arrange
          const text = cleanup === 'whitespace' ? 'a  \n# n\n\n' : `a  \n# n\n${CUT}gone\n`;
          const sut = applyCommitMessageHooks;

          // Act
          const hooked = await sut(hookedContext(), text, { ...opts, cleanup });
          const bare = await sut(createMemoryContext(), text, { ...opts, cleanup });

          // Assert
          expect({ hooked, bare }).toEqual({ hooked: kept, bare: kept });
        },
      );
    });

    describe('When applyCommitMessageHooks cuts at the cut line of another comment string', () => {
      it('Then the text below it goes', async () => {
        // Arrange
        const text = `a\n${CUT}b\n${CUT.replace('#', ';')}gone\n`;
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(createMemoryContext(), text, {
          ...opts,
          cleanup: 'scissors',
          comment: ';',
        });

        // Assert
        expect(result).toBe(`a\n${CUT}b\n`);
      });
    });
  });

  describe('Given no hook runner and cleanup strip', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then comment lines are stripped from the returned text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original\n# note', {
          ...opts,
          edited: 'new\n# note',
          cleanup: 'strip',
        });

        // Assert
        expect(result).toBe('new\n');
      });
    });
  });

  describe('Given a runner that may rewrite COMMIT_EDITMSG', () => {
    describe('When applyCommitMessageHooks resolves the final message', () => {
      it.each([
        {
          rewrites: {},
          message: '  spaced  ',
          expected: '  spaced\n',
          label:
            'a hook that does not touch the file returns the sanitised message (stripspace round-trip)',
        },
        {
          rewrites: { 'commit-msg': 'rewritten by hook' },
          message: 'original',
          expected: 'rewritten by hook\n',
          label: 'a commit-msg hook that rewrites COMMIT_EDITMSG returns the rewritten message',
        },
        {
          rewrites: { 'prepare-commit-msg': 'from prepare', 'commit-msg': 'from commit-msg' },
          message: 'original',
          expected: 'from commit-msg\n',
          label:
            'a prepare-commit-msg and a commit-msg hook that both rewrite: the commit-msg rewrite (last) wins, proving order',
        },
        {
          rewrites: { 'prepare-commit-msg': 'from prepare' },
          message: 'original',
          expected: 'from prepare\n',
          label: 'only a prepare-commit-msg hook that rewrites is picked up',
        },
      ])('Then $label', async ({ rewrites, message, expected }) => {
        // Arrange
        const ctx = hookedContext(rewrites);

        // Act
        const result = await applyCommitMessageHooks(ctx, message, opts);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a commit-msg hook that empties the message and allowEmptyMessage false', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then it throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange
        const ctx = hookedContext({ 'commit-msg': '   ' });

        // Act
        let caught: unknown;
        try {
          await applyCommitMessageHooks(ctx, 'original', opts);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });

  describe('Given a commit-msg hook that empties the message and allowEmptyMessage true', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then it returns an empty string', async () => {
        // Arrange
        const ctx = hookedContext({ 'commit-msg': '   ' });

        // Act
        const result = await applyCommitMessageHooks(ctx, 'original', {
          ...opts,
          allowEmptyMessage: true,
        });

        // Assert
        expect(result).toBe('');
      });
    });
  });

  describe('Given a prepare-commit-msg hook that exits non-zero', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then it throws HOOK_FAILED and commit-msg never runs', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'prepare-commit-msg': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'prep bad' },
        });
        const ctx = createMemoryContext({ hooks: runner });

        // Act
        let caught: unknown;
        try {
          await applyCommitMessageHooks(ctx, 'original', opts);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
          stderr: 'prep bad',
        });
        expect(runner.calls.map((c) => c.name)).toEqual(['prepare-commit-msg']);
      });
    });
  });

  describe('Given a commit-msg hook that exits non-zero', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then it throws HOOK_FAILED', async () => {
        // Arrange
        const ctx = createMemoryContext({
          hooks: new MemoryHookRunner({
            'commit-msg': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'bad' },
          }),
        });

        // Act
        let caught: unknown;
        try {
          await applyCommitMessageHooks(ctx, 'original', opts);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'commit-msg',
          exitCode: 1,
          stderr: 'bad',
        });
      });
    });
  });
  describe('Given a message holding a byte outside UTF-8', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then each hook reads the byte and the message comes back with its escape', async () => {
        // Arrange
        const seen: Uint8Array[] = [];
        const ctx = byteReadingContext(seen);
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, ESCAPED, opts);

        // Assert
        expect(seen).toEqual([ESCAPED_BYTES, ESCAPED_BYTES]);
        expect(result).toBe(ESCAPED);
      });
    });
  });

  describe('Given an edited text holding a byte outside UTF-8', () => {
    describe('When applyCommitMessageHooks', () => {
      it('Then commit-msg reads the byte and the edited text comes back with its escape', async () => {
        // Arrange
        const seen: Uint8Array[] = [];
        const ctx = byteReadingContext(seen);
        const sut = applyCommitMessageHooks;

        // Act
        const result = await sut(ctx, 'original', { ...opts, edited: EDITED });

        // Assert
        expect(seen[1]).toEqual(EDITED_BYTES);
        expect(result).toBe(EDITED);
      });
    });
  });
});

describe('commands/internal commit-hooks applyPickMessageHook', () => {
  const editMsgOf = (ctx: Context): string => `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

  describe('Given no hook runner', () => {
    describe('When applyPickMessageHook', () => {
      it('Then it returns the message and writes no file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyPickMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('c3\n');
        expect(await ctx.fs.exists(editMsgOf(ctx))).toBe(false);
      });
    });
  });

  describe('Given a runner that has no prepare-commit-msg', () => {
    describe('When applyPickMessageHook', () => {
      it('Then no file is written and no hook is run', async () => {
        // Arrange
        const runner = new MemoryHookRunner({});
        const ctx = createMemoryContext({ hooks: runner });
        const sut = applyPickMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('c3\n');
        expect(await ctx.fs.exists(editMsgOf(ctx))).toBe(false);
        expect(runner.calls).toEqual([]);
      });
    });
  });

  describe('Given a prepare-commit-msg that rewrites the file', () => {
    describe('When applyPickMessageHook', () => {
      it('Then the hook sees the message and the rewrite comes back verbatim', async () => {
        // Arrange
        const rewrite = 'c3\n\n# a note\nadded  \n\n';
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx, {
          'prepare-commit-msg': { rewrite },
        });
        ctx = createMemoryContext({ hooks: runner });
        const sut = applyPickMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe(rewrite);
        expect(log).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [editMsgOf(ctx), 'message'],
            stdin: '',
            file: 'c3\n',
          },
        ]);
      });
    });
  });

  describe('Given a prepare-commit-msg that empties the file', () => {
    describe('When applyPickMessageHook', () => {
      it('Then it returns the empty text without refusing', async () => {
        // Arrange
        let ctx!: Context;
        const { runner } = scriptedHookRunner(() => ctx, { 'prepare-commit-msg': { rewrite: '' } });
        ctx = createMemoryContext({ hooks: runner });
        const sut = applyPickMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('');
      });
    });
  });

  describe('Given a prepare-commit-msg that exits 1', () => {
    describe('When applyPickMessageHook', () => {
      it('Then it throws HOOK_FAILED and the file holds the original message', async () => {
        // Arrange
        let ctx!: Context;
        const { runner } = scriptedHookRunner(() => ctx, {
          'prepare-commit-msg': { exitCode: 1 },
        });
        ctx = createMemoryContext({ hooks: runner });
        const sut = applyPickMessageHook;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, 'c3\n');
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data as {
          code: string;
          hook: string;
          exitCode: number;
        };
        expect(data.code).toBe('HOOK_FAILED');
        expect(data.hook).toBe('prepare-commit-msg');
        expect(data.exitCode).toBe(1);
        expect(await ctx.fs.readUtf8(editMsgOf(ctx))).toBe('c3\n');
      });
    });
  });
  describe('Given a message holding a byte outside UTF-8', () => {
    describe('When applyPickMessageHook', () => {
      it('Then the hook reads the byte and the message comes back with its escape', async () => {
        // Arrange
        const seen: Uint8Array[] = [];
        const ctx = byteReadingContext(seen);
        const sut = applyPickMessageHook;

        // Act
        const result = await sut(ctx, ESCAPED);

        // Assert
        expect(seen).toEqual([ESCAPED_BYTES]);
        expect(result).toBe(ESCAPED);
      });
    });
  });
});

describe('commands/internal commit-hooks applyEditorMessageHook', () => {
  const editMsgOf = (ctx: Context): string => `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

  describe('Given no hook runner', () => {
    describe('When applyEditorMessageHook', () => {
      it('Then it writes the message to COMMIT_EDITMSG', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('c3\n');
        expect(await ctx.fs.readUtf8(editMsgOf(ctx))).toBe('c3\n');
      });
    });
  });

  describe('Given a runner that has no prepare-commit-msg', () => {
    describe('When applyEditorMessageHook', () => {
      it('Then the file holds the message and no hook is run', async () => {
        // Arrange
        const runner = new MemoryHookRunner({});
        const ctx = createMemoryContext({ hooks: runner });
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('c3\n');
        expect(await ctx.fs.readUtf8(editMsgOf(ctx))).toBe('c3\n');
        expect(runner.calls).toEqual([]);
      });
    });
  });

  describe('Given a prepare-commit-msg that rewrites the file', () => {
    describe('When applyEditorMessageHook without an edited text', () => {
      it('Then the hook sees the message and the rewrite comes back verbatim', async () => {
        // Arrange
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx, {
          'prepare-commit-msg': { rewrite: 'hooked\n' },
        });
        ctx = createMemoryContext({ hooks: runner });
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n');

        // Assert
        expect(result).toBe('hooked\n');
        expect(log.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'prepare-commit-msg', args: [editMsgOf(ctx), 'message'], file: 'c3\n' },
        ]);
      });
    });

    describe('When applyEditorMessageHook with an edited text', () => {
      it('Then the hook sees the message and the edited text replaces its rewrite', async () => {
        // Arrange
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx, {
          'prepare-commit-msg': { rewrite: 'hooked\n' },
        });
        ctx = createMemoryContext({ hooks: runner });
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n', 'edited\n');

        // Assert
        expect(result).toBe('edited\n');
        expect(await ctx.fs.readUtf8(editMsgOf(ctx))).toBe('edited\n');
        expect(log.map(({ name, file }) => ({ name, file }))).toEqual([
          { name: 'prepare-commit-msg', file: 'c3\n' },
        ]);
      });
    });
  });

  describe('Given no hook runner and an edited text', () => {
    describe('When applyEditorMessageHook', () => {
      it('Then the file and the result are the edited text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, 'c3\n', 'edited\n');

        // Assert
        expect(result).toBe('edited\n');
        expect(await ctx.fs.readUtf8(editMsgOf(ctx))).toBe('edited\n');
      });
    });
  });
  describe('Given a message holding a byte outside UTF-8', () => {
    describe('When applyEditorMessageHook', () => {
      it('Then the hook reads the byte and the message comes back with its escape', async () => {
        // Arrange
        const seen: Uint8Array[] = [];
        const ctx = byteReadingContext(seen);
        const sut = applyEditorMessageHook;

        // Act
        const result = await sut(ctx, ESCAPED);

        // Assert
        expect(seen).toEqual([ESCAPED_BYTES]);
        expect(result).toBe(ESCAPED);
      });
    });
  });

  describe('Given an edited text holding a byte outside UTF-8', () => {
    describe('When applyEditorMessageHook', () => {
      it('Then the file holds the byte of the edited text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = applyEditorMessageHook;

        // Act
        await sut(ctx, 'c3\n', EDITED);

        // Assert
        expect(await ctx.fs.read(editMsgOf(ctx))).toEqual(EDITED_BYTES);
      });
    });
  });
});

describe('commands/internal commit-hooks sequencerCleanup', () => {
  const hooked = 'c3\n\n# a note\nadded  \n\n';

  describe('Given a commit.cleanup mode', () => {
    describe('When the sequencer cleans a hook-edited message', () => {
      it.each([
        ['strip', hooked, 'c3\n\nadded\n'],
        ['whitespace', hooked, 'c3\n\n# a note\nadded\n'],
        ['scissors', hooked, 'c3\n\n# a note\nadded\n'],
        [undefined, hooked, hooked],
        ['verbatim', hooked, hooked],
        ['strip', '# only\n', ''],
        ['whitespace', '  \n\n', ''],
        ['scissors', '\n', ''],
      ] as const)('Then mode %s turns %j into %j', (mode, input, expected) => {
        // Arrange
        const sut = sequencerCleanup;

        // Act
        const result = sut(mode)(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given commit.cleanup strip and a comment string', () => {
    describe('When the comment string is a semicolon', () => {
      it('Then drops the semicolon lines and keeps the hash lines', () => {
        // Arrange
        const sut = sequencerCleanup;

        // Act
        const result = sut('strip', ';')('s\n\n# h\n; semi\nb  \n');

        // Assert
        expect(result).toBe('s\n\n# h\nb\n');
      });
    });

    describe('When the comment string holds two slashes', () => {
      it('Then drops only the lines that open with both', () => {
        // Arrange
        const sut = sequencerCleanup;

        // Act
        const result = sut('strip', '//')('s\n\n// x\n/ y\n');

        // Assert
        expect(result).toBe('s\n\n/ y\n');
      });
    });
  });

  describe('Given commit.cleanup whitespace and a comment string', () => {
    describe('When the sequencer cleans a message holding a comment line', () => {
      it('Then keeps the comment line', () => {
        // Arrange
        const sut = sequencerCleanup;

        // Act
        const result = sut('whitespace', ';')('s\n\n; semi\n');

        // Assert
        expect(result).toBe('s\n\n; semi\n');
      });
    });
  });
});

describe('commands/internal commit-hooks cleanEditorMessage', () => {
  const configured = async (config: string): Promise<Context> => {
    const ctx = createMemoryContext();
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
    return ctx;
  };
  const cleanupConfig = (mode: string): string => `[commit]\n\tcleanup = ${mode}\n`;
  const EDITED_TEXT = `one  \n\n\n# n\n; s\n${CUT}below\n`;

  describe('Given a commit.cleanup mode', () => {
    describe('When the text an editor left is cleaned', () => {
      it.each([
        ['no mode', '', 'one\n\n; s\nbelow\n'],
        ['strip', cleanupConfig('strip'), 'one\n\n; s\nbelow\n'],
        ['whitespace', cleanupConfig('whitespace'), `one\n\n# n\n; s\n${CUT}below\n`],
        ['verbatim', cleanupConfig('verbatim'), EDITED_TEXT],
        ['scissors', cleanupConfig('scissors'), 'one\n\n# n\n; s\n'],
        [
          'scissors under core.commentChar `;`',
          `[core]\n\tcommentChar = ";"\n${cleanupConfig('scissors')}`,
          `one\n\n# n\n; s\n${CUT}below\n`,
        ],
      ])('Then %s gives the message git commits', async (_title, config, expected) => {
        // Arrange
        const ctx = await configured(config);
        const sut = cleanEditorMessage;

        // Act
        const result = await sut(ctx, EDITED_TEXT);

        // Assert
        expect(result).toBe(expected);
      });
    });

    describe('When the cleaned text is empty', () => {
      it.each([
        ['no mode', '', '# only\n'],
        ['strip', cleanupConfig('strip'), '# only\n'],
        ['whitespace', cleanupConfig('whitespace'), ' \n\n'],
        ['verbatim', cleanupConfig('verbatim'), ''],
        ['scissors', cleanupConfig('scissors'), `${CUT}below\n`],
      ])('Then %s refuses it', async (_title, config, text) => {
        // Arrange
        const ctx = await configured(config);
        const sut = cleanEditorMessage;

        // Act
        const error = await sut(ctx, text).catch((err: TsgitError) => err.data);

        // Assert
        expect(error).toEqual({ code: 'EMPTY_COMMIT_MESSAGE' });
      });
    });
  });
});
