/**
 * Shared objects of the interop suites about commit text that is not UTF-8. Each one is written
 * byte for byte by git, from a string holding one character per byte.
 */
import type { ObjectId } from '../../src/domain/objects/index.js';
import { runGit } from './interop-helpers.js';
import { git } from './rebase-patch-fixtures.js';

/** An `encoding ISO-8859-1` header, or no encoding header. */
export type Source = 'header' | 'raw';

const ENCODING_HEADER: Readonly<Record<Source, string>> = {
  header: 'encoding ISO-8859-1\n',
  raw: '',
};

export const RAW_NAME = 'J\xE9';
export const RAW_MESSAGE = 'caf\xE9\n\nb\xE9\n';

const person = (name: string): string => `${name} <a\xE9@x> 1700000000 +0000`;

/** Writes the object whose bytes are `latin1`, one byte per character, and returns its id. */
export const writeRawObject = (dir: string, type: 'commit' | 'tag', latin1: string): ObjectId =>
  runGit(['-C', dir, 'hash-object', '-t', type, '-w', '--stdin'], {
    input: Buffer.from(latin1, 'latin1'),
  }).trim() as ObjectId;

/** The bytes of a commit over HEAD's tree and parents. */
export const commitBytes = (
  dir: string,
  source: Source,
  message: string,
  name: string = RAW_NAME,
): string => {
  const [tree, ...parents] = git(dir, 'log', '-1', '--format=%T %P').trim().split(' ');
  const header = [
    `tree ${tree}`,
    ...parents.filter((parent) => parent !== '').map((parent) => `parent ${parent}`),
    `author ${person(name)}`,
    `committer ${person(name)}`,
  ].join('\n');
  return `${header}\n${ENCODING_HEADER[source]}\n${message}`;
};
