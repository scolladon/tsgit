/**
 * The text of a commit read through its `encoding` header. git converts the whole commit buffer
 * or none of it, so one byte the charset refuses leaves every field raw.
 */
import type { AuthorIdentity } from './author-identity.js';
import { type CharsetDecoder, charsetDecoder } from './charset.js';
import type { CommitData } from './commit.js';
import { decodeEscapingInvalid, encodeEscaped, latin1Repaired } from './encoding.js';

export type CommitText = Pick<CommitData, 'author' | 'committer' | 'message'>;

const ENCODING_HEADER = 'encoding';

const textsOf = (data: CommitData): ReadonlyArray<string> => [
  data.author.name,
  data.author.email,
  data.committer.name,
  data.committer.email,
  data.message,
  // Stryker disable next-line StringLiteral: equivalent — an absent signature adds a text every decoder accepts and the repair keeps, as any ASCII literal would
  data.gpgSignature ?? '',
  ...data.extraHeaders.flatMap(({ key, value }) => [key, value]),
];

/** `undefined`: the commit stays raw. */
const commitDecoder = (data: CommitData): CharsetDecoder | undefined => {
  const label = data.extraHeaders.find(({ key }) => key === ENCODING_HEADER)?.value;
  if (label === undefined) return undefined;
  const decoder = charsetDecoder(label);
  if (decoder === undefined) return undefined;
  const convertsAll = textsOf(data).every((text) => decoder(encodeEscaped(text)) !== undefined);
  return convertsAll ? decoder : undefined;
};

const readerOf =
  (decoder: CharsetDecoder) =>
  (bytes: Uint8Array): string =>
    decoder(bytes) ?? decodeEscapingInvalid(bytes);

export const commitTextReader = (data: CommitData): ((bytes: Uint8Array) => string) => {
  const decoder = commitDecoder(data);
  return decoder === undefined ? decodeEscapingInvalid : readerOf(decoder);
};

export const commitText = (data: CommitData): CommitText => {
  const { author, committer, message } = data;
  const decoder = commitDecoder(data);
  if (decoder === undefined) return { author, committer, message };
  const read = readerOf(decoder);
  const convert = (text: string): string => read(encodeEscaped(text));
  const identity = (raw: AuthorIdentity): AuthorIdentity => ({
    ...raw,
    name: convert(raw.name),
    email: convert(raw.email),
  });
  return { author: identity(author), committer: identity(committer), message: convert(message) };
};

const repairedIdentity = (identity: AuthorIdentity): AuthorIdentity => ({
  ...identity,
  name: latin1Repaired(identity.name),
  email: latin1Repaired(identity.email),
});

/** `data` itself when nothing changes; the signature is never touched. */
export const repairedCommitData = (data: CommitData): CommitData => {
  const repaired: CommitData = {
    ...data,
    author: repairedIdentity(data.author),
    committer: repairedIdentity(data.committer),
    message: latin1Repaired(data.message),
    extraHeaders: data.extraHeaders.map(({ key, value }) => ({
      key: latin1Repaired(key),
      value: latin1Repaired(value),
    })),
  };
  const before = textsOf(data);
  const unchanged = textsOf(repaired).every((text, index) => text === before[index]);
  return unchanged ? data : repaired;
};
