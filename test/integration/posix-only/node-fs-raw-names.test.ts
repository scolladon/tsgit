/**
 * Linux-only integration tests covering directory listings whose names are not
 * UTF-8, and writes whose path holds such a name. APFS refuses to create such a name, so the rows cannot run on macOS;
 * the injected suite `test/unit/adapters/node/node-file-system-injected.test.ts`
 * covers the two listings on every host.
 *
 * @proves
 *   surface: nodeFs.rawNames
 *   bucket:  platform-only
 *   unique:  exact listed names, and containment of a write whose path holds a non-UTF-8 name, on a real Linux file system
 */
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NodeFileSystem } from '../../../src/adapters/node/node-file-system.js';
import type { TsgitError } from '../../../src/domain/index.js';
import type { DirEntry } from '../../../src/ports/file-system.js';

const RAW_FILE = 'caf\uDCE8';
const RAW_DIRECTORY = 'caf\uDCE9';
const RAW_LINK = 'lien\uDCE9';
const REPLACEMENT_FILE = 'caf\uFFFD';
const PLAIN_FILE = 'plain';

const typesByName = (entries: ReadonlyArray<DirEntry>): Readonly<Record<string, string>> =>
  Object.fromEntries(
    entries.map(({ name, isFile, isDirectory, isSymbolicLink }) => [
      name,
      JSON.stringify({ isFile, isDirectory, isSymbolicLink }),
    ]),
  );

const FILE = JSON.stringify({ isFile: true, isDirectory: false, isSymbolicLink: false });
const DIRECTORY = JSON.stringify({ isFile: false, isDirectory: true, isSymbolicLink: false });
const LINK = JSON.stringify({ isFile: false, isDirectory: false, isSymbolicLink: true });

const EXPECTED = {
  [RAW_FILE]: FILE,
  [RAW_DIRECTORY]: DIRECTORY,
  [RAW_LINK]: LINK,
  [REPLACEMENT_FILE]: FILE,
  [PLAIN_FILE]: FILE,
};

describe.skipIf(process.platform !== 'linux')('NodeFileSystem — names that are not UTF-8', () => {
  let rootDir: string;

  const bytePath = (name: Buffer): Buffer => Buffer.concat([Buffer.from(`${rootDir}/`), name]);

  beforeEach(async () => {
    const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-raw-names-'));
    rootDir = await fsPromises.realpath(tempRoot);
    await fsPromises.writeFile(bytePath(Buffer.from('caf\xE8', 'latin1')), 'è');
    await fsPromises.mkdir(bytePath(Buffer.from('caf\xE9', 'latin1')));
    await fsPromises.symlink(PLAIN_FILE, bytePath(Buffer.from('lien\xE9', 'latin1')));
    await fsPromises.writeFile(nodePath.join(rootDir, REPLACEMENT_FILE), 'replacement');
    await fsPromises.writeFile(nodePath.join(rootDir, PLAIN_FILE), 'plain');
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  describe('Given a directory with raw names, a real U+FFFD name and a plain one', () => {
    describe('When readdir lists it', () => {
      it('Then each name is distinct and keeps its type', async () => {
        // Arrange
        const sut = new NodeFileSystem(rootDir);

        // Act
        const result = await sut.readdir(rootDir);

        // Assert
        expect(result).toHaveLength(5);
        expect(typesByName(result)).toStrictEqual(EXPECTED);
      });
    });

    describe('When readdirInOsOrder lists it', () => {
      it('Then each name is distinct and keeps its type', async () => {
        // Arrange
        const sut = new NodeFileSystem(rootDir);

        // Act
        const result = await sut.readdirInOsOrder(rootDir);

        // Assert
        expect(result).toHaveLength(5);
        expect(typesByName(result)).toStrictEqual(EXPECTED);
      });
    });
  });

  describe('Given a root beside another directory', () => {
    const CONTENT = Buffer.from('new');
    let root: string;

    /** The names in a directory, one Latin-1 character per byte. */
    const namesIn = async (...parts: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
      const directory = Buffer.from(nodePath.join(rootDir, ...parts), 'latin1');
      return (await fsPromises.readdir(directory, { encoding: 'latin1' })).sort();
    };

    const rawIn = (...parts: ReadonlyArray<string>): Buffer =>
      Buffer.from(nodePath.join(rootDir, ...parts), 'latin1');

    const refusalOf = async (sut: NodeFileSystem, path: string): Promise<unknown> => {
      try {
        await sut.write(path, CONTENT);
      } catch (error) {
        return (error as TsgitError).data;
      }
      return expect.unreachable();
    };

    beforeEach(async () => {
      root = nodePath.join(rootDir, 'root');
      await fsPromises.mkdir(root);
      await fsPromises.mkdir(rawIn('outside'));
    });

    describe('When a write goes through a raw link that leaves the root', () => {
      it('Then it is refused and nothing is created on either side', async () => {
        // Arrange
        await fsPromises.symlink('../outside', rawIn('root', 'l\xE9'));
        const sut = new NodeFileSystem(root);
        const target = `${root}/l\uDCE9/x`;

        // Act
        const result = await refusalOf(sut, target);

        // Assert
        expect(result).toStrictEqual({ code: 'PERMISSION_DENIED', path: target });
        expect(await namesIn('root')).toStrictEqual(['l\xE9']);
        expect(await namesIn('outside')).toStrictEqual([]);
      });
    });

    describe('When a write goes through a plain link to a raw directory inside the root', () => {
      it('Then it lands in the raw directory', async () => {
        // Arrange
        await fsPromises.mkdir(rawIn('root', 'd\xE9'));
        await fsPromises.symlink(Buffer.from('d\xE9', 'latin1'), rawIn('root', 'link'));
        const sut = new NodeFileSystem(root);

        // Act
        await sut.write(`${root}/link/x`, CONTENT);

        // Assert
        expect(await namesIn('root')).toStrictEqual(['d\xE9', 'link']);
        expect(await fsPromises.readFile(rawIn('root', 'd\xE9', 'x'))).toStrictEqual(CONTENT);
      });
    });

    describe('When a write goes through a plain link to a raw directory outside the root', () => {
      it('Then it is refused and nothing is created there', async () => {
        // Arrange
        await fsPromises.mkdir(rawIn('outside', 'd\xE9'));
        await fsPromises.symlink(Buffer.from('../outside/d\xE9', 'latin1'), rawIn('root', 'link'));
        const sut = new NodeFileSystem(root);
        const target = `${root}/link/x`;

        // Act
        const result = await refusalOf(sut, target);

        // Assert
        expect(result).toStrictEqual({ code: 'PERMISSION_DENIED', path: target });
        expect(await namesIn('outside', 'd\xE9')).toStrictEqual([]);
      });
    });

    describe('When a write climbs out of the root after a raw part', () => {
      it('Then it is refused and nothing is created outside', async () => {
        // Arrange
        await fsPromises.mkdir(rawIn('root', 'w\xE9'));
        const sut = new NodeFileSystem(root);
        const target = `${root}/w\uDCE9/../../x`;

        // Act
        const result = await refusalOf(sut, target);

        // Assert
        expect(result).toStrictEqual({ code: 'PERMISSION_DENIED', path: target });
        expect(await namesIn()).not.toContain('x');
      });
    });

    describe('When a write names a file by escapes that spell its UTF-8 name', () => {
      it('Then it is refused and the file is untouched', async () => {
        // Arrange
        const file = `${root}/é`;
        await fsPromises.writeFile(file, 'old');
        const sut = new NodeFileSystem(root);

        // Act
        const result = await refusalOf(sut, `${root}/\uDCC3\uDCA9`);

        // Assert
        expect(result).toStrictEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'filesystem',
          reason: 'the path is not the spelling of its bytes',
        });
        expect(await namesIn('root')).toStrictEqual(['\xC3\xA9']);
        expect(await fsPromises.readFile(file, 'utf8')).toBe('old');
      });
    });

    describe('When the root itself is below a raw directory', () => {
      it('Then a write inside it lands there', async () => {
        // Arrange
        await fsPromises.mkdir(rawIn('p\xE9', 'in'), { recursive: true });
        const inside = `${rootDir}/p\uDCE9/in`;
        const sut = new NodeFileSystem(inside);

        // Act
        await sut.write(`${inside}/x`, CONTENT);

        // Assert
        expect(await namesIn('p\xE9', 'in')).toStrictEqual(['x']);
      });

      it('Then a write beside it is refused and nothing is created there', async () => {
        // Arrange
        await fsPromises.mkdir(rawIn('p\xE9', 'in'), { recursive: true });
        const beside = `${rootDir}/p\uDCE9/x`;
        const sut = new NodeFileSystem(`${rootDir}/p\uDCE9/in`);

        // Act
        const result = await refusalOf(sut, beside);

        // Assert
        expect(result).toStrictEqual({ code: 'PERMISSION_DENIED', path: beside });
        expect(await namesIn('p\xE9')).toStrictEqual(['in']);
      });
    });
  });
});
