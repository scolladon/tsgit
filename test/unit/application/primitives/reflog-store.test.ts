import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import {
  appendReflog,
  deleteReflog,
  listReflogs,
  readReflog,
  readReflogLenient,
  reflogExists,
  writeReflog,
} from '../../../../src/application/primitives/reflog-store.js';
import { MAX_REFLOG_BYTES } from '../../../../src/application/primitives/types.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import { ZERO_OID } from '../../../../src/domain/objects/index.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/index.js';
import { serializeReflogLine } from '../../../../src/domain/reflog/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { withoutRawBytes } from './fixtures.js';

const OID_A = 'a'.repeat(40) as ObjectId;
const OID_B = 'b'.repeat(40) as ObjectId;
const HEAD = 'HEAD' as RefName;
const BRANCH = 'refs/heads/main' as RefName;

const RAW_BRANCH = 'refs/heads/caf\uDCE9' as RefName;
const REPLACED_BRANCH = 'refs/heads/caf\uFFFD' as RefName;
const logPath = (ctx: Context, ref: RefName): string => `${ctx.layout.gitDir}/logs/${ref}`;

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1716240000,
  timezoneOffset: '+0000',
};

const entry = (overrides: Partial<ReflogEntry> = {}): ReflogEntry => ({
  oldId: ZERO_OID,
  newId: OID_A,
  identity: IDENTITY,
  message: 'commit (initial): seed',
  ...overrides,
});

// Build one syntactically valid reflog line whose serialized length is
// exactly `bytes`, by padding the message. ASCII-only, so byte length equals
// string length. A non-empty line frames the message with `<meta>\t…\n`, so the
// fixed framing is the empty-message length (`<meta>\n`) plus the one TAB a
// non-empty message adds.
const lineOfSize = (bytes: number): string => {
  const framing = serializeReflogLine(entry({ message: '' }), 40).length + 1;
  return serializeReflogLine(entry({ message: 'x'.repeat(bytes - framing) }), 40);
};

/** The linked worktree's own (admin) gitdir under the common dir's `worktrees/`. */
const adminDir = (ctx: Context): string => `${ctx.layout.gitDir}/worktrees/wt`;

/** Reframe a seeded main-repo Context as a linked-worktree child Context. */
const asWorktreeChild = (ctx: Context): Context => ({
  ...ctx,
  layout: { ...ctx.layout, gitDir: adminDir(ctx), commonDir: ctx.layout.gitDir },
});

/** A prefixed HEAD name, the Context it is used from, and the Context whose own HEAD it names. */
const PREFIXED_HEADS = [
  {
    name: 'main-worktree/HEAD' as RefName,
    viewer: 'the child',
    from: asWorktreeChild,
    owner: (ctx: Context): Context => ctx,
  },
  {
    name: 'worktrees/wt/HEAD' as RefName,
    viewer: 'the main worktree',
    from: (ctx: Context): Context => ctx,
    owner: asWorktreeChild,
  },
];

describe('reflog-store', () => {
  describe('appendReflog', () => {
    describe.each(PREFIXED_HEADS)('Given $name used from $viewer', ({ name, from, owner }) => {
      describe('When appendReflog', () => {
        it("Then the named worktree's logs/HEAD holds the line", async () => {
          // Arrange
          const ctx = createMemoryContext();
          const reflogEntry = entry();
          const viewer = from(ctx);
          const sut = appendReflog;

          // Act
          await sut(viewer, name, reflogEntry);

          // Assert
          const raw = await ctx.fs.readUtf8(`${owner(ctx).layout.gitDir}/logs/HEAD`);
          expect(raw).toBe(serializeReflogLine(reflogEntry, 40));
        });
      });
    });

    describe('Given a missing reflog', () => {
      describe('When appendReflog', () => {
        it('Then the .git/logs file is created with the line', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const reflogEntry = entry();

          // Act
          await appendReflog(ctx, HEAD, reflogEntry);

          // Assert
          const raw = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/HEAD`);
          expect(raw).toBe(serializeReflogLine(reflogEntry, 40));
        });
      });
    });

    describe('Given an entry holding the escape of a byte that is not UTF-8', () => {
      describe('When appendReflog', () => {
        it.each([
          {
            field: 'identity.name',
            overrides: { identity: { ...IDENTITY, name: 'J\uDCE9' } },
          },
          {
            field: 'identity.email',
            overrides: { identity: { ...IDENTITY, email: 'a\uDCE9@x' } },
          },
          { field: 'message', overrides: { message: 'caf\uDCE9' } },
        ])('Then the file holds that byte for $field', async ({ overrides }) => {
          // Arrange
          const ctx = createMemoryContext();
          const reflogEntry = entry(overrides);
          const sut = appendReflog;

          // Act
          await sut(ctx, HEAD, reflogEntry);

          // Assert
          const result = await ctx.fs.read(`${ctx.layout.gitDir}/logs/HEAD`);
          const line = serializeReflogLine(reflogEntry, 40).replace('\uDCE9', '\xE9');
          expect(Buffer.from(result).toString('latin1')).toBe(line);
        });
      });
    });

    describe('Given a message holding a lone surrogate that names no byte', () => {
      describe('When appendReflog', () => {
        it('Then the file holds the replacement character', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const reflogEntry = entry({ message: 'caf\uD800' });
          const sut = appendReflog;

          // Act
          await sut(ctx, HEAD, reflogEntry);

          // Assert
          const result = await ctx.fs.read(`${ctx.layout.gitDir}/logs/HEAD`);
          expect(Array.from(result.slice(-4))).toEqual([0xef, 0xbf, 0xbd, 0x0a]);
        });
      });
    });

    describe('Given an existing reflog', () => {
      describe('When appendReflog', () => {
        it('Then the new line is appended after the old', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const first = entry();
          const second = entry({ oldId: OID_A, newId: OID_B, message: 'commit: second' });

          // Act
          await appendReflog(ctx, HEAD, first);
          await appendReflog(ctx, HEAD, second);

          // Assert — a files-backend read attaches `raw` (the on-disk byte
          // slices), so each entry is matched as a superset.
          const entries = await readReflog(ctx, HEAD);
          expect(entries).toEqual([
            expect.objectContaining(first),
            expect.objectContaining(second),
          ]);
        });
      });
    });
  });

  describe('readReflog', () => {
    describe('Given a missing reflog file', () => {
      describe('When readReflog', () => {
        it('Then returns an empty array', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act
          const result = await readReflog(ctx, HEAD);

          // Assert
          expect(result).toEqual([]);
        });
      });
    });

    describe('Given an appended entry', () => {
      describe('When readReflog', () => {
        it('Then returns it parsed', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const reflogEntry = entry();
          await appendReflog(ctx, BRANCH, reflogEntry);

          // Act
          const result = await readReflog(ctx, BRANCH);

          // Assert — a files-backend read attaches `raw`, matched as a superset.
          expect(result).toEqual([expect.objectContaining(reflogEntry)]);
        });
      });
    });

    describe('Given a reflog file larger than MAX_REFLOG_BYTES', () => {
      describe('When readReflog', () => {
        it('Then throws INVALID_REFLOG_ENTRY', async () => {
          // Arrange — a single, otherwise-valid line padded past the cap. Valid
          // content proves the size guard fires before parsing, not because the
          // bytes happen to be unparseable.
          const ctx = createMemoryContext();
          const padded = lineOfSize(MAX_REFLOG_BYTES + 1);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/logs/HEAD`, padded);

          // Act + Assert
          try {
            await readReflog(ctx, HEAD);
            expect.fail('expected INVALID_REFLOG_ENTRY');
          } catch (err) {
            // Assert
            expect(err).toBeInstanceOf(TsgitError);
            expect((err as TsgitError).data).toEqual({
              code: 'INVALID_REFLOG_ENTRY',
              reason: `reflog file exceeds ${MAX_REFLOG_BYTES} bytes`,
            });
          }
        });
      });
    });

    describe('Given a reflog file of exactly MAX_REFLOG_BYTES', () => {
      describe('When readReflog', () => {
        it('Then it is accepted (boundary)', async () => {
          // Arrange — a file sized exactly at the cap must still parse; the guard
          // rejects only files strictly larger.
          const ctx = createMemoryContext();
          const atCap = lineOfSize(MAX_REFLOG_BYTES);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/logs/HEAD`, atCap);

          // Act
          const result = await readReflog(ctx, HEAD);

          // Assert
          expect(result).toHaveLength(1);
        });
      });
    });
  });

  describe('readReflogLenient', () => {
    describe('Given a missing reflog file', () => {
      describe('When readReflogLenient', () => {
        it('Then returns an empty array', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act
          const result = await readReflogLenient(ctx, HEAD);

          // Assert
          expect(result).toEqual([]);
        });
      });
    });

    describe('Given a reflog with a malformed line between two valid entries', () => {
      describe('When readReflogLenient', () => {
        it('Then the malformed line is skipped and both valid entries survive', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const first = entry({ message: 'first' });
          const second = entry({ oldId: OID_A, message: 'second' });
          await appendReflog(ctx, HEAD, first);
          await ctx.fs.append(
            `${ctx.layout.gitDir}/logs/HEAD`,
            encode('this is not a valid reflog line at all\n'),
          );
          await appendReflog(ctx, HEAD, second);

          // Act
          const result = await readReflogLenient(ctx, HEAD);

          // Assert — a files-backend read attaches `raw`, matched as a superset.
          expect(result).toEqual([expect.objectContaining(first), expect.objectContaining(second)]);
        });
      });
    });

    describe('Given a reflog file larger than MAX_REFLOG_BYTES', () => {
      describe('When readReflogLenient', () => {
        it('Then it still throws INVALID_REFLOG_ENTRY — the cap is not tolerated', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const padded = lineOfSize(MAX_REFLOG_BYTES + 1);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/logs/HEAD`, padded);

          // Act + Assert
          try {
            await readReflogLenient(ctx, HEAD);
            expect.fail('expected INVALID_REFLOG_ENTRY');
          } catch (err) {
            expect(err).toBeInstanceOf(TsgitError);
            expect((err as TsgitError).data).toEqual({
              code: 'INVALID_REFLOG_ENTRY',
              reason: `reflog file exceeds ${MAX_REFLOG_BYTES} bytes`,
            });
          }
        });
      });
    });
  });

  describe('reflogExists', () => {
    describe.each(PREFIXED_HEADS)(
      "Given $name used from $viewer and the named worktree's logs/HEAD",
      ({ name, from, owner }) => {
        describe('When reflogExists', () => {
          it('Then returns true', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await appendReflog(owner(ctx), HEAD, entry());
            const viewer = from(ctx);
            const sut = reflogExists;

            // Act
            const result = await sut(viewer, name);

            // Assert
            expect(result).toBe(true);
          });
        });
      },
    );

    describe.each([
      { label: 'that name', seeded: RAW_BRANCH, expected: true },
      { label: 'its U+FFFD spelling', seeded: REPLACED_BRANCH, expected: false },
    ])('Given the only log is of $label', ({ seeded, expected }) => {
      describe('When reflogExists asks for a name that is not UTF-8', () => {
        it(`Then returns ${expected}`, async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(logPath(ctx, seeded), 'log\n');
          const sut = reflogExists;

          // Act
          const result = await sut(ctx, RAW_BRANCH);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });

    describe('Given no reflog file', () => {
      describe('When reflogExists', () => {
        it('Then returns false', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act + Assert
          expect(await reflogExists(ctx, HEAD)).toBe(false);
        });
      });
    });

    describe('Given an appended reflog', () => {
      describe('When reflogExists', () => {
        it('Then returns true', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());

          // Act + Assert
          expect(await reflogExists(ctx, HEAD)).toBe(true);
        });
      });
    });
  });

  describe('writeReflog', () => {
    describe('Given an existing reflog state', () => {
      describe('When writeReflog', () => {
        it.each([
          {
            label: 'replaces existing entries with fewer entries',
            existing: [entry(), entry({ oldId: OID_A, newId: OID_B, message: 'second' })],
            written: [entry({ message: 'kept' })],
          },
          {
            // A multi-entry write proves the lines are concatenated with no
            // separator between them.
            label: 'round-trips several entries back, oldest-first',
            existing: [],
            written: [
              entry({ message: 'first' }),
              entry({ oldId: OID_A, newId: OID_B, message: 'second' }),
              entry({ oldId: OID_B, newId: OID_A, message: 'third' }),
            ],
          },
          {
            label: 'clears the file when given an empty entry list',
            existing: [entry()],
            written: [],
          },
        ])('Then $label', async ({ existing, written }) => {
          // Arrange
          const ctx = createMemoryContext();
          for (const previous of existing) {
            await appendReflog(ctx, HEAD, previous);
          }

          // Act
          await writeReflog(ctx, HEAD, written);

          // Assert — a files-backend read attaches `raw`, matched as a superset.
          expect(await readReflog(ctx, HEAD)).toEqual(
            written.map((w) => expect.objectContaining(w)),
          );
        });
      });
    });

    describe('Given an entry with an empty message', () => {
      describe('When writeReflog replaces the log with it', () => {
        it('Then the on-disk line carries the rewrite TAB before the LF', async () => {
          // Arrange — the REWRITE byte form, distinct from the append form
          // (which ends a tab-less line at the timezone).
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());

          // Act
          await writeReflog(ctx, HEAD, [entry({ message: '' })]);

          // Assert — the whole line, not just the suffix: meta, the always-
          // present rewrite TAB, and nothing after it.
          const text = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/HEAD`);
          expect(text).toBe(`${ZERO_OID} ${OID_A} Ada <ada@example.com> 1716240000 +0000\t\n`);
        });
      });
    });
  });

  describe('deleteReflog', () => {
    describe.each(PREFIXED_HEADS)(
      "Given $name used from $viewer and the named worktree's logs/HEAD",
      ({ name, from, owner }) => {
        describe('When deleteReflog', () => {
          it('Then that file is removed', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await appendReflog(owner(ctx), HEAD, entry());
            const viewer = from(ctx);
            const sut = deleteReflog;

            // Act
            await sut(viewer, name);

            // Assert
            expect(await reflogExists(owner(ctx), HEAD)).toBe(false);
          });
        });
      },
    );

    describe('Given an existing reflog', () => {
      describe('When deleteReflog', () => {
        it('Then the file is removed', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());

          // Act
          await deleteReflog(ctx, HEAD);

          // Assert
          expect(await reflogExists(ctx, HEAD)).toBe(false);
        });
      });
    });

    describe('Given the logs of a name that is not UTF-8 and of its U+FFFD spelling', () => {
      describe('When deleteReflog takes the first', () => {
        it('Then its file goes and the other keeps its bytes', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(logPath(ctx, RAW_BRANCH), 'raw\n');
          await ctx.fs.writeUtf8(logPath(ctx, REPLACED_BRANCH), 'replaced\n');
          const sut = deleteReflog;

          // Act
          await sut(ctx, RAW_BRANCH);

          // Assert
          expect(await ctx.fs.exists(logPath(ctx, RAW_BRANCH))).toBe(false);
          expect(await ctx.fs.readUtf8(logPath(ctx, REPLACED_BRANCH))).toBe('replaced\n');
        });
      });
    });

    describe('Given a missing reflog', () => {
      describe('When deleteReflog', () => {
        it('Then it is a no-op (does not throw)', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act — must not throw.
          await deleteReflog(ctx, HEAD);

          // Assert
          expect(await reflogExists(ctx, HEAD)).toBe(false);
        });
      });
    });
  });

  describe('listReflogs', () => {
    describe('Given no logs directory', () => {
      describe('When listReflogs', () => {
        it('Then returns an empty array', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act
          const result = await listReflogs(ctx);

          // Assert
          expect(result).toEqual([]);
        });
      });
    });

    describe('Given reflogs at several depths', () => {
      describe('When listReflogs', () => {
        it('Then returns every ref path relative to logs/', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());
          await appendReflog(ctx, BRANCH, entry());
          await appendReflog(ctx, 'refs/remotes/origin/main' as RefName, entry());

          // Act
          const result = await listReflogs(ctx);

          // Assert
          expect([...result].sort()).toEqual(
            ['HEAD', 'refs/heads/main', 'refs/remotes/origin/main'].sort(),
          );
        });
      });
    });

    describe('Given a worktree child Context with a shared-ref reflog in the common dir and a per-worktree reflog in the admin dir', () => {
      describe('When listReflogs', () => {
        it('Then both are returned, each exactly once', async () => {
          // Arrange
          const ctx = createMemoryContext();
          const sut = asWorktreeChild(ctx);
          await appendReflog(sut, HEAD, entry());
          await appendReflog(sut, BRANCH, entry());

          // Act
          const result = await listReflogs(sut);

          // Assert
          expect([...result].sort()).toEqual(['HEAD', 'refs/heads/main'].sort());
        });
      });
    });

    describe('Given a plain Context whose gitDir equals its commonDir', () => {
      describe('When listReflogs', () => {
        it('Then a reflog present in both walk roots is still returned exactly once', async () => {
          // Arrange — gitDir === commonDir (no `commonDir` override), so the
          // two-root walk collapses onto the same directory: the dedup proof.
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());

          // Act
          const result = await listReflogs(ctx);

          // Assert
          expect(result.filter((r) => r === 'HEAD')).toHaveLength(1);
        });

        it('Then the logs directory is walked exactly once', async () => {
          // Arrange — gitDir === commonDir: the walk must short-circuit to a
          // single root, not walk the same directory twice and dedup after.
          const ctx = createMemoryContext();
          await appendReflog(ctx, HEAD, entry());
          const logsRoot = `${ctx.layout.gitDir}/logs`;
          const readdirCalls: string[] = [];
          const originalReaddir = ctx.fs.readdir;
          const spiedCtx: Context = {
            ...ctx,
            fs: {
              ...ctx.fs,
              readdir: async (path: string) => {
                readdirCalls.push(path);
                return originalReaddir(path);
              },
            },
          };

          // Act
          await listReflogs(spiedCtx);

          // Assert
          expect(readdirCalls.filter((p) => p === logsRoot)).toHaveLength(1);
        });
      });
    });
  });

  describe('Given a name the files backend has no path for, with a log at the escaped path', () => {
    const RAW = 'refs/heads/caf\uDCE9' as RefName;
    const LOG = serializeReflogLine(entry(), 40);
    const seeded = async () => {
      const ctx = withoutRawBytes(createMemoryContext());
      const path = `${ctx.layout.gitDir}/logs/${RAW}`;
      await ctx.fs.writeUtf8(path, LOG);
      return { ctx, path };
    };

    describe('When appendReflog', () => {
      it('Then it is refused and the log is unchanged', async () => {
        // Arrange
        const { ctx, path } = await seeded();
        const sut = appendReflog;

        // Act
        try {
          await sut(ctx, RAW, entry());
          expect.unreachable();
        } catch (err) {
          // Assert
          expect((err as TsgitError).data).toEqual({
            code: 'UNSUPPORTED_OPERATION',
            operation: 'write a loose ref',
            reason: 'the ref name holds a byte that is not UTF-8',
          });
        }
        expect(await ctx.fs.readUtf8(path)).toBe(LOG);
      });
    });

    describe('When reflogExists', () => {
      it('Then there is none', async () => {
        // Arrange
        const { ctx } = await seeded();
        const sut = reflogExists;

        // Act
        const result = await sut(ctx, RAW);

        // Assert
        expect(result).toBe(false);
      });
    });

    describe('When deleteReflog', () => {
      it('Then the file at the escaped path stays', async () => {
        // Arrange
        const { ctx, path } = await seeded();
        const sut = deleteReflog;

        // Act
        await sut(ctx, RAW);

        // Assert
        expect(await ctx.fs.exists(path)).toBe(true);
      });
    });
  });
});
