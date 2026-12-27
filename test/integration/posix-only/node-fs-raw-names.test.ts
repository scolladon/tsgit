/**
 * Linux-only integration tests covering directory listings whose names are not
 * UTF-8. APFS refuses to create such a name, so the rows cannot run on macOS;
 * the injected suite `test/unit/adapters/node/node-file-system-injected.test.ts`
 * covers the two listings on every host.
 *
 * @proves
 *   surface: nodeFs.rawNames
 *   bucket:  platform-only
 *   unique:  exact names and entry types of a listing that holds non-UTF-8 names on a real Linux file system
 */
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NodeFileSystem } from '../../../src/adapters/node/node-file-system.js';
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
});
