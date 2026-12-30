import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../../src/application/commands/branch.js';
import { checkout } from '../../../../../src/application/commands/checkout.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  labelHead,
  type MergeStepOutcome,
  mergeTreesUnderLock,
  recreateMerge,
  resetToLabel,
} from '../../../../../src/application/commands/internal/rebase-merges-steps.js';
import { mergeRun } from '../../../../../src/application/commands/merge.js';
import { rm } from '../../../../../src/application/commands/rm.js';
import { createCommit } from '../../../../../src/application/primitives/create-commit.js';
import { flattenEscapedTree } from '../../../../../src/application/primitives/flatten-tree.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { HookName } from '../../../../../src/domain/hooks/index.js';
import { encode } from '../../../../../src/domain/objects/encoding.js';
import {
  type CommitData,
  FILE_MODE,
  FilePath,
  type ObjectId,
  type RefName,
  zeroOid,
} from '../../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { HookRunner } from '../../../../../src/ports/hook-runner.js';
import { type HookScript, scriptedHookRunner } from '../fixtures.js';

const AUTHOR = { name: 'Feat', email: 'feat@y', timestamp: 100, timezoneOffset: '+0000' };
const REFLOG_ACTION = 'rebase';

const newRepo = async (config = '', hooks?: HookRunner): Promise<Context> => {
  const ctx = createMemoryContext(hooks === undefined ? {} : { hooks });
  await init(ctx);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode(`\n[user]\n\tname = Ada\n\temail = a@x\n${config}`),
  );
  return ctx;
};

const commitFile = async (ctx: Context, name: string, message = name): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, `${name}\n`);
  await add(ctx, [name]);
  return (await commit(ctx, { message, author: AUTHOR })).id;
};

const readCommit = async (ctx: Context, id: ObjectId): Promise<CommitData> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const tip = (ctx: Context, name: string): Promise<ObjectId> =>
  resolveRef(ctx, `refs/heads/${name}` as RefName);

describe('labelHead', () => {
  describe('Given every ref update is logged and a label created then re-pointed', () => {
    describe('When HEAD is labelled twice', () => {
      it('Then the reflog opens from the zero oid and the re-point starts from the previous value', async () => {
        // Arrange
        const ctx = await newRepo('[core]\n\tlogAllRefUpdates = always\n');
        const first = await commitFile(ctx, 'base');
        const sut = labelHead;
        await sut(ctx, 'foo');
        const second = await commitFile(ctx, 'next');

        // Act
        await sut(ctx, 'foo');

        // Assert
        const entries = await readReflog(ctx, 'refs/rewritten/foo' as RefName);
        expect(entries.map(({ oldId, newId, message }) => ({ oldId, newId, message }))).toEqual([
          { oldId: zeroOid(ctx.hashConfig), newId: first, message: "rebase (label) 'foo'" },
          { oldId: first, newId: second, message: "rebase (label) 'foo'" },
        ]);
      });
    });
  });
});

describe('recreateMerge', () => {
  describe('Given an original commit with a single parent equal to HEAD', () => {
    describe('When its merge is recreated over a label', () => {
      it('Then it merges rather than fast-forwarding to the original', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'single' });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'single' });
        const source = await commitFile(ctx, 'x');
        await checkout(ctx, { rev: 'side' });
        const merged = await commitFile(ctx, 'y');
        await checkout(ctx, { rev: base });
        const step = {
          source,
          original: await readCommit(ctx, source),
          labels: ['side'],
          head: base,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect(result.id).not.toBe(source);
        const recreated = await readCommit(ctx, result.id);
        expect(recreated.parents).toEqual([base, merged]);
        expect(recreated.message).toBe('x\n');
      });
    });
  });

  describe('Given an original merge whose first parent is HEAD but whose second is not the label', () => {
    describe('When its merge is recreated over that label', () => {
      it('Then it merges HEAD with the label rather than fast-forwarding to the original', async () => {
        // Arrange
        const ctx = await newRepo();
        await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'head-line' });
        await branchCreate(ctx, { name: 'side' });
        await branchCreate(ctx, { name: 'other' });
        await checkout(ctx, { rev: 'side' });
        await commitFile(ctx, 'y');
        await checkout(ctx, { rev: 'other' });
        const other = await commitFile(ctx, 'z');
        await checkout(ctx, { rev: 'head-line' });
        const head = await commitFile(ctx, 'h');
        await branchCreate(ctx, { name: 'original' });
        await checkout(ctx, { rev: 'original' });
        await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
        const source = await tip(ctx, 'original');
        await checkout(ctx, { rev: head });
        const step = {
          source,
          original: await readCommit(ctx, source),
          labels: ['other'],
          head,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect(result.id).not.toBe(source);
        expect((await readCommit(ctx, result.id)).parents).toEqual([head, other]);
      });
    });
  });

  describe('Given an AUTO_MERGE left by an earlier refused merge', () => {
    describe('When a two-head merge is recreated and committed', () => {
      it('Then AUTO_MERGE is gone', async () => {
        // Arrange
        const ctx = await newRepo();
        await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'head-line' });
        await branchCreate(ctx, { name: 'other' });
        await checkout(ctx, { rev: 'other' });
        await commitFile(ctx, 'z');
        await checkout(ctx, { rev: 'head-line' });
        const head = await commitFile(ctx, 'h');
        await checkout(ctx, { rev: head });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${head}\n`);
        const step = {
          source: head,
          original: await readCommit(ctx, head),
          labels: ['other'],
          head,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
});

describe('recreateMerge over a label HEAD already contains', () => {
  describe('Given an original merge whose label is an ancestor of HEAD', () => {
    describe('When its merge is recreated', () => {
      it('Then it is kept and the merge message is left behind, as git leaves it', async () => {
        // Arrange
        const ctx = await newRepo();
        await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'early' });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await commitFile(ctx, 'y');
        await checkout(ctx, { rev: 'main' });
        const head = await commitFile(ctx, 'h');
        await mergeRun(ctx, {
          rev: 'side',
          fastForward: 'never',
          author: AUTHOR,
          message: 'again',
        });
        const source = await tip(ctx, 'main');
        await checkout(ctx, { rev: head });
        const step = {
          source,
          original: await readCommit(ctx, source),
          labels: ['early'],
          head,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'kept' });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe('again\n');
      });
    });
  });
});

describe('recreateMerge over a label that shares two merge bases with HEAD', () => {
  const commitText = async (
    ctx: Context,
    file: string,
    body: string,
    timestamp: number,
  ): Promise<ObjectId> => {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${file}`, body);
    await add(ctx, [file]);
    return (await commit(ctx, { message: file, author: { ...AUTHOR, timestamp } })).id;
  };

  const crissCrossStep = async (ctx: Context) => {
    await commitText(ctx, 'f', '1\nO\n3\n', 10);
    await branchCreate(ctx, { name: 'side' });
    await branchCreate(ctx, { name: 'topic' });
    await checkout(ctx, { rev: 'side' });
    await commitText(ctx, 'g', 'g\n', 30);
    await checkout(ctx, { rev: 'topic' });
    const m1 = await commitText(ctx, 'f', '1\nX\n3\n', 20);
    await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
    await checkout(ctx, { rev: 'side' });
    await mergeRun(ctx, { rev: m1, fastForward: 'never', author: AUTHOR });
    const side = await tip(ctx, 'side');
    await checkout(ctx, { rev: 'topic' });
    const head = await commitText(ctx, 'f', '1\nY\n3\n', 40);
    await checkout(ctx, { rev: head });
    const source = await createCommit(ctx, {
      tree: (await readCommit(ctx, head)).tree,
      parents: [m1, side],
      author: AUTHOR,
      committer: AUTHOR,
      message: 'merge',
      extraHeaders: [],
    });
    const step = {
      source,
      original: await readCommit(ctx, source),
      labels: ['side'],
      head,
      reflogAction: REFLOG_ACTION,
    };
    return step;
  };

  describe('Given a topic and a side that merged each other, and a HEAD edit on top', () => {
    describe('When the merge of the side is recreated', () => {
      it('Then it merges over the virtual base and commits the HEAD edit cleanly', async () => {
        // Arrange
        const ctx = await newRepo();
        const step = await crissCrossStep(ctx);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('1\nY\n3\n');
      });
    });
  });

  /** Two bases that edit `f` over `base`, crossed into a topic and a side; HEAD edits on top of the topic. */
  interface SettingsFixture {
    readonly base: string;
    readonly topicBase: string;
    readonly sideBase: string;
    readonly crossed: string;
    readonly head: string;
    readonly attributes?: string;
  }

  const settingsStep = async (ctx: Context, fixture: SettingsFixture) => {
    await commitText(ctx, 'f', fixture.base, 10);
    await branchCreate(ctx, { name: 'side' });
    await branchCreate(ctx, { name: 'topic' });
    await checkout(ctx, { rev: 'side' });
    const sideBase = await commitText(ctx, 'f', fixture.sideBase, 30);
    await checkout(ctx, { rev: 'topic' });
    const topicBase = await commitText(ctx, 'f', fixture.topicBase, 20);
    const tree = await commitTreeOf(ctx, fixture.crossed);
    const crossedTopic = await crossCommit(ctx, tree, [topicBase, sideBase]);
    const crossedSide = await crossCommit(ctx, tree, [sideBase, topicBase]);
    await updateRef(ctx, 'refs/heads/topic' as RefName, crossedTopic, { reflogMessage: 'setup' });
    await updateRef(ctx, 'refs/heads/side' as RefName, crossedSide, { reflogMessage: 'setup' });
    const head = await commitText(ctx, 'f', fixture.head, 40);
    await checkout(ctx, { rev: head });
    if (fixture.attributes !== undefined) {
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, fixture.attributes);
    }
    const source = await crossCommit(ctx, (await readCommit(ctx, head)).tree, [
      topicBase,
      crossedSide,
    ]);
    return {
      source,
      original: await readCommit(ctx, source),
      labels: ['side'],
      head,
      reflogAction: REFLOG_ACTION,
    };
  };

  const commitTreeOf = async (ctx: Context, body: string): Promise<ObjectId> => {
    const blob = await writeObject(ctx, {
      type: 'blob',
      content: new TextEncoder().encode(body),
      id: '' as ObjectId,
    });
    return writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'f', blob)]);
  };

  const crossCommit = (ctx: Context, tree: ObjectId, parents: ObjectId[]): Promise<ObjectId> =>
    createCommit(ctx, {
      tree,
      parents,
      author: AUTHOR,
      committer: AUTHOR,
      message: 'cross',
      extraHeaders: [],
    });

  const lines = (...words: string[]): string => words.map((word) => `${word}\n`).join('');

  describe('Given bases that rewrite line endings and edit a line, under text=auto', () => {
    const fixture: SettingsFixture = {
      base: lines('a', 'b', 'c', 'd', 'e'),
      topicBase: 'A\r\nb\r\nc\r\nd\r\ne\r\n',
      sideBase: lines('a', 'b', 'c', 'd', 'E'),
      crossed: 'A\r\nb\r\nc\r\nd\r\ne\r\n',
      head: lines('A', 'b', 'C', 'd', 'E'),
      attributes: '* text=auto\n',
    };

    describe('When the merge is recreated with merge.renormalize set', () => {
      it('Then the virtual base is one LF file and the merge commits cleanly', async () => {
        // Arrange
        const ctx = await newRepo('[merge]\n\trenormalize = true\n');
        const step = await settingsStep(ctx, fixture);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe(
          lines('A', 'b', 'C', 'd', 'e'),
        );
      });
    });

    describe('When the merge is recreated without merge.renormalize', () => {
      it('Then the virtual base conflicts whole and the merge stops on a conflict', async () => {
        // Arrange
        const ctx = await newRepo();
        const step = await settingsStep(ctx, fixture);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('conflict');
      });
    });
  });

  describe('Given bases whose virtual base depends on the diff algorithm, and conflicting tips', () => {
    const fixture: SettingsFixture = {
      base: lines('b', 'a', 'c', 'a', 'b'),
      topicBase: lines('b', 'a', 'a', 'c', 'a', 'b'),
      sideBase: lines('a', 'a', 'a', 'b', 'c'),
      crossed: 'X\n',
      head: 'Y\n',
    };
    const myersBase =
      'a\na\n<<<<<<<<< Temporary merge branch 1\nc\n=========\n>>>>>>>>> Temporary merge branch 2\na\nb\nc\n';
    const defaultBase =
      'a\na\n<<<<<<<<< Temporary merge branch 1\n=========\na\nb\n>>>>>>>>> Temporary merge branch 2\nc\n';

    const baseSection = async (ctx: Context): Promise<string> => {
      const stageOne = (await readIndex(ctx)).entries.find(
        (entry) => entry.path === 'f' && entry.flags.stage === 1,
      );
      if (stageOne === undefined) throw new Error('no stage-1 entry for f');
      const blob = await readObject(ctx, stageOne.id);
      if (blob.type !== 'blob') throw new Error('not a blob');
      return new TextDecoder().decode(blob.content);
    };

    describe('When the merge is recreated under diff.algorithm=myers', () => {
      it('Then the stage-1 base is the myers virtual base', async () => {
        // Arrange
        const ctx = await newRepo('[diff]\n\talgorithm = myers\n');
        const step = await settingsStep(ctx, fixture);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await baseSection(ctx)).toBe(myersBase);
      });
    });

    describe('When the merge is recreated under the default algorithm', () => {
      it('Then the stage-1 base is the histogram virtual base, not the myers one', async () => {
        // Arrange
        const ctx = await newRepo();
        const step = await settingsStep(ctx, fixture);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await baseSection(ctx)).toBe(defaultBase);
      });
    });
  });
});

describe('recreateMerge fast-forward over an occupant', () => {
  describe('Given an untracked file where the original merge adds a path', () => {
    describe('When its merge is kept by fast-forward', () => {
      it('Then it is refused naming the path, with the file and HEAD untouched', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'side' });
        await branchCreate(ctx, { name: 'head-line' });
        await checkout(ctx, { rev: 'side' });
        await commitFile(ctx, 's');
        await checkout(ctx, { rev: 'head-line' });
        const head = await commitFile(ctx, 'h');
        await branchCreate(ctx, { name: 'original' });
        await checkout(ctx, { rev: 'original' });
        await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
        const source = await tip(ctx, 'original');
        await checkout(ctx, { rev: head });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 'occupant\n');
        const step = {
          source,
          original: await readCommit(ctx, source),
          labels: ['side'],
          head,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['s'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s`)).toBe('occupant\n');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(base).not.toBe(head);
      });
    });
  });
});

describe('recreateMerge three-way merge over an occupant', () => {
  describe('Given an untracked file where the merged label adds a path', () => {
    describe('When its merge is recreated on a different head', () => {
      it('Then it is refused naming the path, with the file and HEAD untouched and the index unlocked', async () => {
        // Arrange
        const ctx = await newRepo();
        await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'side' });
        await branchCreate(ctx, { name: 'other' });
        await checkout(ctx, { rev: 'side' });
        await commitFile(ctx, 's');
        await checkout(ctx, { rev: 'other' });
        const mergedOn = await commitFile(ctx, 'h');
        await branchCreate(ctx, { name: 'head-line' });
        await checkout(ctx, { rev: 'head-line' });
        const head = await commitFile(ctx, 'o');
        await checkout(ctx, { rev: 'other' });
        await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
        const source = await tip(ctx, 'other');
        await checkout(ctx, { rev: head });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 'occupant\n');
        const step = {
          source,
          original: await readCommit(ctx, source),
          labels: ['side'],
          head,
          reflogAction: REFLOG_ACTION,
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['s'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s`)).toBe('occupant\n');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
        expect(mergedOn).not.toBe(head);
      });
    });
  });
});

describe('mergeTreesUnderLock', () => {
  describe('Given an untracked file where the merge adds a path', () => {
    describe('When the trees are merged under the lock', () => {
      it('Then it returns the refusal with the path and leaves the index unlocked', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        const theirs = await commitFile(ctx, 's');
        await checkout(ctx, { rev: base });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 'occupant\n');
        const sut = mergeTreesUnderLock;

        // Act
        const result = await sut(ctx, {
          baseTree: (await readCommit(ctx, base)).tree,
          ours: base,
          theirsTree: (await readCommit(ctx, theirs)).tree,
          labels: { base: 'base', ours: 'HEAD', theirs: 'side' },
          indexAs: 'on-disk',
        });

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['s'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s`)).toBe('occupant\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });
});

describe('mergeTreesUnderLock over a change staged since HEAD', () => {
  describe('Given a staged addition at a path the merge adds', () => {
    describe('When the trees are merged under the lock', () => {
      it('Then it returns the refusal as a local change and leaves the staged addition and the lock free', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        const theirs = await commitFile(ctx, 's');
        await checkout(ctx, { rev: base });
        await writeAndStage(ctx, 's', 'staged\n');
        const sut = mergeTreesUnderLock;

        // Act
        const result = await sut(ctx, {
          baseTree: (await readCommit(ctx, base)).tree,
          ours: base,
          theirsTree: (await readCommit(ctx, theirs)).tree,
          labels: { base: 'base', ours: 'HEAD', theirs: 'side' },
          indexAs: 'on-disk',
        });

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: ['s'], untracked: [] });
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('s');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s`)).toBe('staged\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
});

describe('resetToLabel', () => {
  describe('Given an untracked file where the label tree adds a path', () => {
    describe('When the reset step runs', () => {
      it('Then it is refused naming the path, with the file, HEAD and index untouched', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        const labelled = await commitFile(ctx, 'a');
        await labelHead(ctx, 'x');
        await checkout(ctx, { rev: base });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'occupant\n');
        const sut = resetToLabel;

        // Act
        const result = await sut(ctx, 'x', REFLOG_ACTION);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['a'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a`)).toBe('occupant\n');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(base);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['base']);
        expect(labelled).not.toBe(base);
      });
    });
  });

  describe('Given a label whose tree can be materialised', () => {
    describe('When the reset step runs', () => {
      it('Then HEAD moves to the label and the outcome carries it', async () => {
        // Arrange
        const ctx = await newRepo();
        const base = await commitFile(ctx, 'base');
        const labelled = await commitFile(ctx, 'a');
        await labelHead(ctx, 'x');
        await checkout(ctx, { rev: base });
        const sut = resetToLabel;

        // Act
        const result = await sut(ctx, 'x', REFLOG_ACTION);

        // Assert
        expect(result).toEqual({ kind: 'moved', head: labelled });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(labelled);
      });
    });
  });
});

interface OctopusSeed {
  readonly head: readonly [string, string];
  readonly first: readonly [string, string];
  readonly second: readonly [string, string];
}

const OCTOPUS_MESSAGE = 'Merge branches s1 and s2 into topic\n';

const writeCommit = async (
  ctx: Context,
  [path, content]: readonly [string, string],
): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);
  await add(ctx, [path]);
  return (await commit(ctx, { message: path, author: AUTHOR })).id;
};

const branchedCommit = async (
  ctx: Context,
  name: string,
  from: ObjectId,
  file: readonly [string, string],
): Promise<ObjectId> => {
  await checkout(ctx, { rev: from });
  await branchCreate(ctx, { name });
  await checkout(ctx, { rev: name });
  return writeCommit(ctx, file);
};

/** `base` holds `f`; `head`, `s1` and `s2` each branch off it with one file. */
const octopusRepo = async (seed: OctopusSeed, config = '') => {
  const ctx = await newRepo(config);
  const base = await writeCommit(ctx, ['f', 'base\n']);
  const s1 = await branchedCommit(ctx, 's1', base, seed.first);
  const s2 = await branchedCommit(ctx, 's2', base, seed.second);
  const head = await branchedCommit(ctx, 'head-line', base, seed.head);
  const original = async (parents: ReadonlyArray<ObjectId>, tree: ObjectId) =>
    createCommit(ctx, {
      tree,
      parents,
      author: AUTHOR,
      committer: AUTHOR,
      message: OCTOPUS_MESSAGE,
      extraHeaders: [],
    });
  return { ctx, base, s1, s2, head, original };
};

const CLEAN_SEED: OctopusSeed = {
  head: ['h', 'h\n'],
  first: ['a', 'a\n'],
  second: ['b', 'b\n'],
};

const CONFLICT_LAST_SEED: OctopusSeed = {
  head: ['f', 'head\n'],
  first: ['a', 'a\n'],
  second: ['f', 'two\n'],
};

const CONFLICT_MID_SEED: OctopusSeed = {
  head: ['f', 'head\n'],
  first: ['f', 'one\n'],
  second: ['b', 'b\n'],
};

const stepOver = async (ctx: Context, source: ObjectId, head: ObjectId) => ({
  source,
  original: await readCommit(ctx, source),
  labels: ['s1', 's2'],
  head,
  reflogAction: REFLOG_ACTION,
});

describe('recreateMerge over an octopus', () => {
  describe('Given an original octopus whose parents are HEAD and the labelled heads', () => {
    describe('When its merge is recreated', () => {
      it('Then HEAD fast-forwards to the original with the fast-forward reflog', async () => {
        // Arrange
        const { ctx, s1, s2, head } = await octopusRepo(CLEAN_SEED);
        await checkout(ctx, { rev: head });
        await writeCommit(ctx, ['a', 'a\n']);
        const tree = (await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName))).tree;
        await checkout(ctx, { rev: head });
        const source = await createCommit(ctx, {
          tree,
          parents: [head, s1, s2],
          author: AUTHOR,
          committer: AUTHOR,
          message: OCTOPUS_MESSAGE,
          extraHeaders: [],
        });
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        expect(result).toEqual({ kind: 'committed', id: source });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(source);
        const entries = await readReflog(ctx, 'HEAD' as RefName);
        expect(entries.at(-1)?.message).toBe('rebase: fast-forward');
      });
    });
  });

  describe('Given an original octopus whose heads were rebased', () => {
    describe('When its merge is recreated and every head merges cleanly', () => {
      it('Then one commit with HEAD and every head as parents is made and the merge state is gone', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CLEAN_SEED);
        await checkout(ctx, { rev: head });
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        const recreated = await readCommit(ctx, result.id);
        expect(recreated.parents).toEqual([head, s1, s2]);
        expect(recreated.author).toEqual(AUTHOR);
        expect(recreated.message).toBe(OCTOPUS_MESSAGE);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(result.id);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        const entries = await readReflog(ctx, 'HEAD' as RefName);
        expect(entries.at(-1)?.message).toBe(
          `merge ${s1} ${s2}: Merge made by the 'octopus' strategy.`,
        );
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toEqual(['a', 'b', 'f', 'h']);
        for (const name of ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG']) {
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${name}`)).toBe(false);
        }
      });
    });
  });

  describe('Given an original octopus whose last head conflicts with the merge so far', () => {
    describe('When its merge is recreated', () => {
      it('Then it stops with the conflict, every head in MERGE_HEAD and the hint after the message', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CONFLICT_LAST_SEED);
        await checkout(ctx, { rev: head });
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        if (result.kind !== 'conflict') throw new Error(`expected conflict, got ${result.kind}`);
        expect(result.conflicts.map((c) => c.path)).toEqual(['f']);
        const gitDir = ctx.layout.gitDir;
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_HEAD`)).toBe(`${s1}\n${s2}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MODE`)).toBe('no-ff');
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe(
          `${OCTOPUS_MESSAGE}\n\n# Conflicts:\n#\tf\n`,
        );
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        const stages = (await readIndex(ctx)).entries
          .filter((e) => e.path === 'f')
          .map((e) => e.flags.stage);
        expect(stages).toEqual([1, 2, 3]);
        expect(await ctx.fs.exists(`${gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });

  describe('Given commit.cleanup scissors and an octopus whose last head conflicts', () => {
    describe('When its merge is recreated', () => {
      it('Then MERGE_MSG opens the conflict block with the cut line', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(
          CONFLICT_LAST_SEED,
          '[commit]\n\tcleanup = scissors\n',
        );
        await checkout(ctx, { rev: head });
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const sut = recreateMerge;

        // Act
        await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          `${OCTOPUS_MESSAGE}\n\n# ------------------------ >8 ------------------------\n# Do not modify or remove the line above.\n# Everything below it will be ignored.\n#\n# Conflicts:\n#\tf\n`,
        );
      });
    });
  });

  describe('Given an untracked file where the last-head conflict would write a path', () => {
    describe('When its merge is recreated', () => {
      it('Then the merge fails as before the last head, the file kept and no merge heads written', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CONFLICT_LAST_SEED);
        await checkout(ctx, { rev: head });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'occupant\n');
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        const gitDir = ctx.layout.gitDir;
        expect(result).toEqual({ kind: 'conflict', conflicts: [] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a`)).toBe('occupant\n');
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe(OCTOPUS_MESSAGE);
        expect(await ctx.fs.exists(`${gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
      });
    });
  });

  describe('Given an original octopus whose first head conflicts with HEAD', () => {
    describe('When its merge is recreated', () => {
      it('Then the merge fails with no conflicts listed, the message alone kept and nothing merged', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CONFLICT_MID_SEED);
        await checkout(ctx, { rev: head });
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const indexBefore = await readIndex(ctx);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        expect(result).toEqual({ kind: 'conflict', conflicts: [] });
        const gitDir = ctx.layout.gitDir;
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe(OCTOPUS_MESSAGE);
        expect(await ctx.fs.exists(`${gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('head\n');
        expect(await readIndex(ctx)).toEqual(indexBefore);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
      });
    });
  });

  describe('Given a label naming an object that is not a commit', () => {
    describe('When its merge is recreated', () => {
      it('Then the object error propagates rather than reading as a failed merge', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CLEAN_SEED);
        await checkout(ctx, { rev: head });
        const blob = await writeObject(ctx, {
          type: 'blob',
          content: new Uint8Array([1]),
          id: '' as ObjectId,
        });
        await getRefStore(ctx).applyRefUpdates([
          { kind: 'set', name: 'refs/rewritten/not-a-commit' as RefName, id: blob },
        ]);
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const step = { ...(await stepOver(ctx, source, head)), labels: ['s1', 'not-a-commit'] };
        const sut = recreateMerge;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, step);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('COMMIT_PARSE_FAILED');
      });
    });
  });

  describe('Given a label recorded under refs/rewritten', () => {
    describe('When the octopus merge is recreated over it', () => {
      it('Then the recorded commit, not a branch of that name, is merged', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CLEAN_SEED);
        await checkout(ctx, { rev: s1 });
        await labelHead(ctx, 'first');
        await checkout(ctx, { rev: head });
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const step = { ...(await stepOver(ctx, source, head)), labels: ['first', 's2'] };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect((await readCommit(ctx, result.id)).parents).toEqual([head, s1, s2]);
      });
    });
  });

  describe('Given an untracked file where the octopus adds a path', () => {
    describe('When its merge is recreated', () => {
      it('Then the merge fails as before the last head, the file kept and no merge heads written', async () => {
        // Arrange
        const { ctx, base, s1, s2, head, original } = await octopusRepo(CLEAN_SEED);
        await checkout(ctx, { rev: head });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'occupant\n');
        const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, await stepOver(ctx, source, head));

        // Assert
        expect(result).toEqual({ kind: 'conflict', conflicts: [] });
        const gitDir = ctx.layout.gitDir;
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a`)).toBe('occupant\n');
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe(OCTOPUS_MESSAGE);
        expect(await ctx.fs.exists(`${gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
      });
    });
  });
});

describe('recreateMerge over an octopus after a hook-staged change', () => {
  const unflaggedStep = async () => {
    const { ctx, base, s1, s2, head, original } = await octopusRepo(CLEAN_SEED);
    await checkout(ctx, { rev: head });
    const source = await original([base, s1, s2], (await readCommit(ctx, base)).tree);
    return { ctx, head, step: await stepOver(ctx, source, head) };
  };

  const stagedStep = async () => {
    const { step, ...rest } = await unflaggedStep();
    return { ...rest, step: { ...step, stagedChangePossible: true } };
  };

  describe('Given a change staged against HEAD and no staging hook before the octopus', () => {
    describe('When the octopus merge is recreated', () => {
      it('Then it still fails as git does: ORIG_HEAD only, no merge message, no merge heads', async () => {
        // Arrange
        const { ctx, head, step } = await unflaggedStep();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z`, 'z\n');
        await add(ctx, ['z']);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        const gitDir = ctx.layout.gitDir;
        expect(result).toEqual({ kind: 'conflict', conflicts: [] });
        expect(await ctx.fs.exists(`${gitDir}/MERGE_MSG`)).toBe(false);
        expect(await ctx.fs.exists(`${gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
      });
    });
  });

  describe('Given a change staged against HEAD', () => {
    describe('When the octopus merge is recreated', () => {
      it('Then it fails as git does: ORIG_HEAD only, no merge message, no merge heads', async () => {
        // Arrange
        const { ctx, head, step } = await stagedStep();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z`, 'z\n');
        await add(ctx, ['z']);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        const gitDir = ctx.layout.gitDir;
        expect(result).toEqual({ kind: 'conflict', conflicts: [] });
        expect(await ctx.fs.exists(`${gitDir}/MERGE_MSG`)).toBe(false);
        expect(await ctx.fs.exists(`${gitDir}/MERGE_HEAD`)).toBe(false);
        expect(await resolveRef(ctx, 'ORIG_HEAD' as RefName)).toBe(head);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
      });
    });
  });

  describe('Given a change staged against HEAD and a merge message left by an earlier merge', () => {
    describe('When the octopus merge is recreated', () => {
      it('Then AUTO_MERGE names the index tree and the merge message is gone', async () => {
        // Arrange
        const { ctx, step } = await stagedStep();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z`, 'z\n');
        await add(ctx, ['z']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'again\n');
        const sut = recreateMerge;

        // Act
        await sut(ctx, step);

        // Assert
        const autoMerge = (await resolveRef(ctx, 'AUTO_MERGE' as RefName)) as ObjectId;
        const { entries } = await flattenEscapedTree(ctx, autoMerge);
        expect([...entries.keys()]).toContain('z');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a hook that staged nothing', () => {
    describe('When the octopus merge is recreated', () => {
      it('Then the octopus is committed', async () => {
        // Arrange
        const { ctx, step } = await stagedStep();
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
      });
    });
  });
});

const hookedTwoHead = async (script: Partial<Record<HookName, HookScript>>, config = '') => {
  let ctx: Context;
  const live: Partial<Record<HookName, HookScript>> = {};
  const { runner, log } = scriptedHookRunner(() => ctx, live);
  ctx = await newRepo(config, runner);
  const step = await twoHeadStep(ctx);
  Object.assign(live, script);
  log.length = 0;
  return { ctx, log, step };
};

const twoHeadStep = async (ctx: Context) => {
  await commitFile(ctx, 'base');
  await branchCreate(ctx, { name: 'head-line' });
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await commitFile(ctx, 'z');
  await checkout(ctx, { rev: 'head-line' });
  const head = await commitFile(ctx, 'h');
  await checkout(ctx, { rev: head });
  if (await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)) {
    await ctx.fs.rm(`${ctx.layout.gitDir}/COMMIT_EDITMSG`);
  }
  return {
    source: head,
    original: await readCommit(ctx, head),
    labels: ['other'],
    head,
    reflogAction: REFLOG_ACTION,
  };
};

describe('recreateMerge firing the commit hooks', () => {
  describe('Given a two-head merge and a prepare-commit-msg and post-commit hook', () => {
    describe('When it is recreated', () => {
      it('Then the pair fires in order and the merge lands with two parents', async () => {
        // Arrange
        const { ctx, log, step } = await hookedTwoHead({});
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect(log.map((call) => call.name)).toEqual(['prepare-commit-msg', 'post-commit']);
        expect(log[0]?.args).toEqual([`${ctx.layout.gitDir}/COMMIT_EDITMSG`, 'message']);
        expect(log[0]?.file).toBe('h\n');
        expect((await readCommit(ctx, result.id)).parents).toHaveLength(2);
        const reflog = await readReflog(ctx, 'HEAD' as RefName);
        expect(reflog.at(-1)?.message).toBe('rebase (merge): h');
      });
    });
  });

  describe('Given a runner with no prepare-commit-msg hook', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then COMMIT_EDITMSG still holds the original message and only post-commit fires', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'post-commit': { kind: 'ran', exitCode: 0, stdout: '', stderr: '' },
        });
        const ctx = await newRepo('', runner);
        const step = await twoHeadStep(ctx);
        const before = runner.calls.length;
        const sut = recreateMerge;

        // Act
        await sut(ctx, step);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe('h\n');
        expect(runner.calls.slice(before).map((call) => call.name)).toEqual(['post-commit']);
      });
    });
  });

  describe('Given no hook runner at all', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then COMMIT_EDITMSG is written all the same', async () => {
        // Arrange
        const ctx = await newRepo();
        const step = await twoHeadStep(ctx);
        const sut = recreateMerge;

        // Act
        await sut(ctx, step);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe('h\n');
      });
    });
  });

  describe('Given a hook that rewrites the message under commit.cleanup=strip', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then the commit and the reflog subject carry the cleaned text', async () => {
        // Arrange
        const { ctx, step } = await hookedTwoHead(
          { 'prepare-commit-msg': { rewrite: 'NEW m\n\n# c\n' } },
          '[commit]\n\tcleanup = strip\n',
        );
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect((await readCommit(ctx, result.id)).message).toBe('NEW m\n');
        const reflog = await readReflog(ctx, 'HEAD' as RefName);
        expect(reflog.at(-1)?.message).toBe('rebase (merge): NEW m');
      });
    });
  });

  describe('Given a hook that writes comments under commit.cleanup=strip and core.commentChar=`;`', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then only the lines opening with `;` are dropped', async () => {
        // Arrange
        const { ctx, step } = await hookedTwoHead(
          { 'prepare-commit-msg': { rewrite: 'NEW m\n\n# h\n; semi\n' } },
          '[commit]\n\tcleanup = strip\n[core]\n\tcommentChar = ";"\n',
        );
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
        expect((await readCommit(ctx, result.id)).message).toBe('NEW m\n\n# h\n');
      });
    });
  });

  describe('Given a prepare-commit-msg hook that refuses', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then the merge stop is persisted, HEAD stays and post-commit never fires', async () => {
        // Arrange
        const { ctx, log, step } = await hookedTwoHead({ 'prepare-commit-msg': { exitCode: 1 } });
        const sut = recreateMerge;
        const theirs = await tip(ctx, 'other');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${step.head}\n`);

        // Act
        const result = await sut(ctx, step);

        // Assert
        if (result.kind !== 'hook-refused') throw new Error(`expected refusal, got ${result.kind}`);
        expect(result.error.data.code).toBe('HOOK_FAILED');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(theirs);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`)).toBe('no-ff');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe('h\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(true);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(step.head);
        expect(log.some((call) => call.name === 'post-commit')).toBe(false);
      });
    });
  });

  describe('Given a merge whose parents are those of the original', () => {
    describe('When it is recreated and so kept', () => {
      it('Then no hook fires and COMMIT_EDITMSG is not written', async () => {
        // Arrange
        const { ctx, log, step } = await hookedTwoHead({});
        const kept = {
          ...step,
          original: { ...step.original, parents: [step.head, await tip(ctx, 'other')] },
        };
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, kept);

        // Assert
        expect(result.kind).toBe('committed');
        expect(log).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(false);
      });
    });
  });
});

const writeAndStage = async (ctx: Context, name: string, body: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, body);
  await add(ctx, [name]);
};

const SIDE_BODY = 'base\nside\n';

/** HEAD carries `o`; the original merge joined `side` (adding `s`, or changing `base`) to a line off the same base. */
const twoHeadOverHead = async (sideChangesBase = false) => {
  const ctx = await newRepo();
  const base = await commitFile(ctx, 'base');
  await branchCreate(ctx, { name: 'side' });
  await branchCreate(ctx, { name: 'other' });
  await branchCreate(ctx, { name: 'head-line' });
  await checkout(ctx, { rev: 'side' });
  if (sideChangesBase) {
    await writeAndStage(ctx, 'base', SIDE_BODY);
    await commit(ctx, { message: 'side', author: AUTHOR });
  } else {
    await commitFile(ctx, 's');
  }
  const sideTip = await tip(ctx, 'side');
  await checkout(ctx, { rev: 'other' });
  await commitFile(ctx, 'h');
  await mergeRun(ctx, { rev: 'side', fastForward: 'never', author: AUTHOR });
  const source = await tip(ctx, 'other');
  await checkout(ctx, { rev: 'head-line' });
  const head = await commitFile(ctx, 'o');
  await checkout(ctx, { rev: head });
  const step = {
    source,
    original: await readCommit(ctx, source),
    labels: ['side'],
    head,
    reflogAction: REFLOG_ACTION,
  };
  return { ctx, step, head, sideTip, base };
};

const committedId = (result: MergeStepOutcome): ObjectId => {
  if (result.kind !== 'committed') throw new Error(`expected committed, got ${result.kind}`);
  return result.id;
};

const treeFiles = async (ctx: Context, commitId: ObjectId): Promise<ReadonlyArray<string>> =>
  [
    ...(await flattenEscapedTree(ctx, (await readCommit(ctx, commitId)).tree)).entries.keys(),
  ].sort();

describe('recreateMerge over a change staged since HEAD', () => {
  describe('Given a staged addition at a path the merged label adds', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then it is refused as untracked, with MERGE_HEAD and MERGE_MODE left and the staged index untouched', async () => {
        // Arrange
        const { ctx, step, sideTip } = await twoHeadOverHead();
        await writeAndStage(ctx, 's', 'staged\n');
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['s'] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(sideTip);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`)).toBe('no-ff');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('s');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/s`)).toBe('staged\n');
      });
    });
  });

  describe('Given a stale MERGE_MSG and an untracked file at a path the merge adds', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then it is refused and the merge message is gone', async () => {
        // Arrange
        const { ctx, step } = await twoHeadOverHead();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/s`, 'occupant\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MSG`, 'stale\n');
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: [], untracked: ['s'] });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a work-tree edit of a path the merge changes', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then it is refused as a local change, with MERGE_HEAD and MERGE_MODE left', async () => {
        // Arrange
        const { ctx, step, sideTip } = await twoHeadOverHead(true);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/base`, 'edited\n');
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result).toEqual({ kind: 'refused', localChanges: ['base'], untracked: [] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(sideTip);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`)).toBe('no-ff');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/base`)).toBe('edited\n');
      });
    });
  });

  describe('Given a staged edit of a path the merge leaves alone', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then the merge keeps the committed version and the edit stays in the work tree, unstaged', async () => {
        // Arrange
        const { ctx, step, base } = await twoHeadOverHead();
        await writeAndStage(ctx, 'base', 'staged\n');
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        const merged = (await readCommit(ctx, committedId(result))).tree;
        const blob = (await flattenEscapedTree(ctx, merged)).entries.get(FilePath.from('base'))?.id;
        const original = (
          await flattenEscapedTree(ctx, (await readCommit(ctx, base)).tree)
        ).entries.get(FilePath.from('base'))?.id;
        expect(blob).toBe(original);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/base`)).toBe('staged\n');
        const index = (await readIndex(ctx)).entries.find((e) => e.path === 'base');
        expect(index?.id).toBe(original);
      });
    });
  });

  describe('Given a staged deletion of a path the merge leaves alone', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then the merge keeps the path and the work tree stays without it', async () => {
        // Arrange
        const { ctx, step } = await twoHeadOverHead();
        await rm(ctx, ['base']);
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        expect(await treeFiles(ctx, committedId(result))).toContain('base');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/base`)).toBe(false);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('base');
      });
    });
  });

  describe('Given a staged addition at a path the merge does not write', () => {
    describe('When a two-head merge is recreated', () => {
      it('Then the merge leaves it out and the file stays untracked', async () => {
        // Arrange
        const { ctx, step } = await twoHeadOverHead();
        await writeAndStage(ctx, 'w', 'staged\n');
        const sut = recreateMerge;

        // Act
        const result = await sut(ctx, step);

        // Assert
        expect(result.kind).toBe('committed');
        expect(await treeFiles(ctx, committedId(result))).not.toContain('w');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/w`)).toBe('staged\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).not.toContain('w');
      });
    });
  });
});
