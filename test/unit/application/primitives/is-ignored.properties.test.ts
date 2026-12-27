import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { isIgnored } from '../../../../src/application/primitives/is-ignored.js';
import { matchesVerbose, parseGitignore } from '../../../../src/domain/ignore/index.js';
import {
  decodeEscapingInvalid,
  encodeEscaped,
  lossyView,
} from '../../../../src/domain/objects/encoding.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';

const NUM_RUNS = 100;

const ignoredWith = async (content: string, path: string): Promise<boolean | undefined> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.write(`${ctx.layout.workDir}/.gitignore`, encodeEscaped(content));
  const [match] = await isIgnored(ctx, [{ path: path as FilePath }]);
  return match?.ignored;
};

/** Text a UTF-8 ignore file can hold, dense in the characters its grammar reads. */
const plainText = (maxLength: number): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom('a', 'B', '\u00e9', '\uFFFD', '*', '?', '[', ']', '!', ' ', '\\'),
    maxLength,
  });

const plainName = fc.string({
  unit: fc.constantFrom('a', 'B', '\u00e9', '\uFFFD', ' '),
  minLength: 1,
  maxLength: 5,
});

/** A name of any bytes above ASCII, or letters, that UTF-8 cannot hold. */
const rawName = fc
  .array(fc.oneof(fc.constantFrom(0x61, 0x62), fc.integer({ min: 0x80, max: 0xff })), {
    maxLength: 4,
  })
  .map((bytes) => decodeEscapingInvalid(Uint8Array.from([0x66, ...bytes, 0xff])));

describe('isIgnored properties', () => {
  describe('Given any rules that are UTF-8', () => {
    describe('When a path is judged', () => {
      it('Then the file answers as its decoded text does', async () => {
        await fc.assert(
          fc.asyncProperty(plainText(8), plainText(8), plainName, async (first, second, name) => {
            // Arrange
            const content = `${first}\n${second}\n`;
            const sut = ignoredWith;

            // Act
            const result = await sut(content, name);

            // Assert
            const expected = matchesVerbose(parseGitignore(content), name as FilePath, false);
            expect(result).toBe(expected.verdict === 'ignored');
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });

  describe('Given any name that is not UTF-8 as the pattern', () => {
    describe('When its own path and the path it decodes to are judged', () => {
      it('Then its own is ignored and the other never is', async () => {
        await fc.assert(
          fc.asyncProperty(rawName, async (name) => {
            // Arrange
            const sut = ignoredWith;

            // Act
            const result = [await sut(name, name), await sut(name, lossyView(name))];

            // Assert
            expect(result).toEqual([true, false]);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
