/**
 * Tag serializer. Produces the canonical annotated-tag payload
 * (`object <sha>\ntype <type>\ntag <name>\ntagger …\n\n<message>`) inside a
 * loose tag object.
 *
 * @writes
 *   surface: tag
 *   kind:    equivalent-under-readback
 *   format:  git-tag-object
 */
import type { AuthorIdentity } from './author-identity.js';
import { parseIdentity, serializeIdentity } from './author-identity.js';
import type { ExtraHeader } from './commit.js';
import {
  decodeEscapingInvalid,
  encodeEscaped,
  formatContinuationHeader,
  parseHeaderLine,
  splitHeaderAndMessage,
} from './encoding.js';
import { invalidTag } from './error.js';
import type { ObjectType } from './header.js';
import type { ObjectId } from './object-id.js';
import { ObjectId as ObjectIdFactory } from './object-id.js';
import { signatureStart } from './signature-format.js';

export interface TagData {
  readonly object: ObjectId;
  readonly objectType: ObjectType;
  readonly tagName: string;
  readonly tagger?: AuthorIdentity;
  readonly message: string;
  readonly gpgSignature?: string;
  readonly extraHeaders: ReadonlyArray<ExtraHeader>;
}

export interface Tag {
  readonly type: 'tag';
  readonly id: ObjectId;
  readonly data: TagData;
}

const VALID_OBJECT_TYPES: ReadonlySet<string> = new Set(['blob', 'tree', 'commit', 'tag']);

// A tag's signature is appended to the message body, not carried as a
// `gpgsig` header (unlike commits): it runs from where it starts to the end.
function peelTagSignature(rawMessage: string): {
  readonly message: string;
  readonly gpgSignature: string | undefined;
} {
  const start = signatureStart(rawMessage);
  if (start === rawMessage.length) {
    return { message: rawMessage, gpgSignature: undefined };
  }
  return { message: rawMessage.slice(0, start), gpgSignature: rawMessage.slice(start) };
}

const LINE_STARTS = /(?<=\n)/;
const BLANK_LINE = '\n';
const LINE_THEN_BLANK_LINE = '\n\n';
const CONTINUATION = ' ';
const SIGNATURE_HEADER = 'gpgsig';
/** The signature headers git drops with the lines they continue on. */
const FOLDED_SIGNATURE_HEADERS: ReadonlyArray<string> = ['gpgsig ', 'gpgsig-sha256 '];

// Every line that opens with `gpgsig` goes. A continuation line goes too once one of
// the two header names git knows has opened, through any `gpgsig` line that follows;
// under another name alone it stays.
function withoutSignatureHeaders(headers: ReadonlyArray<string>): ReadonlyArray<string> {
  const kept: string[] = [];
  let folded = false;
  for (const line of headers) {
    if (line.startsWith(SIGNATURE_HEADER)) {
      folded = folded || FOLDED_SIGNATURE_HEADERS.some((name) => line.startsWith(name));
      continue;
    }
    if (!line.startsWith(CONTINUATION)) folded = false;
    if (!folded) kept.push(line);
  }
  return kept;
}

/**
 * The bytes a tag's signature covers, as git hands them to a verifier: the
 * content up to the signature, its header block without the signature headers
 * a tag carries for another hash.
 */
export function signedTagPayload(content: Uint8Array): Uint8Array {
  const text = decodeEscapingInvalid(content);
  const signed = text.slice(0, signatureStart(text));
  const headersEnd = headerBlockEnd(signed);
  const headers = withoutSignatureHeaders(signed.slice(0, headersEnd).split(LINE_STARTS));
  return encodeEscaped(headers.join('') + signed.slice(headersEnd));
}

// Only the header block is cut into lines: a message can hold millions of them.
function headerBlockEnd(signed: string): number {
  if (signed.startsWith(BLANK_LINE)) return 0;
  const blank = signed.indexOf(LINE_THEN_BLANK_LINE);
  return blank === -1 ? signed.length : blank + BLANK_LINE.length;
}

export function parseTagContent(id: ObjectId, content: Uint8Array): Tag {
  const { headerPart, message: rawMessage } = splitHeaderAndMessage(decodeEscapingInvalid(content));
  const lines = headerPart.split('\n');
  const { object, objectType, tagName, nextIndex: requiredEnd } = parseRequiredTagFields(lines);
  const { tagger, nextIndex } = parseTaggerField(lines, requiredEnd);
  const { extraHeaders } = parseTagOptionalHeaders(lines, nextIndex);
  const { message, gpgSignature } = peelTagSignature(rawMessage);

  const data: TagData = Object.freeze({
    object,
    objectType,
    tagName,
    ...(tagger !== undefined ? { tagger } : {}),
    message,
    ...(gpgSignature !== undefined ? { gpgSignature } : {}),
    extraHeaders: Object.freeze(extraHeaders),
  });

  return { type: 'tag', id, data };
}

function parseRequiredTagFields(lines: ReadonlyArray<string>): {
  readonly object: ObjectId;
  readonly objectType: ObjectType;
  readonly tagName: string;
  readonly nextIndex: number;
} {
  if (!lines[0]!.startsWith('object ')) {
    throw invalidTag('first line must be object');
  }
  const object = ObjectIdFactory.from(lines[0]!.slice(7));

  if (lines.length < 2 || !lines[1]!.startsWith('type ')) {
    throw invalidTag('second line must be type');
  }
  const objectTypeStr = lines[1]!.slice(5);
  if (!VALID_OBJECT_TYPES.has(objectTypeStr)) {
    throw invalidTag(`invalid object type: ${objectTypeStr}`);
  }

  if (lines.length < 3 || !lines[2]!.startsWith('tag ')) {
    throw invalidTag('third line must be tag name');
  }
  const tagName = lines[2]!.slice(4);
  if (tagName === '' || tagName.includes('\0') || tagName.includes('\n')) {
    throw invalidTag(`invalid tag name: ${tagName}`);
  }

  return { object, objectType: objectTypeStr as ObjectType, tagName, nextIndex: 3 };
}

function parseTaggerField(
  lines: ReadonlyArray<string>,
  startIndex: number,
): { readonly tagger: AuthorIdentity | undefined; readonly nextIndex: number } {
  if (startIndex < lines.length && lines[startIndex]!.startsWith('tagger ')) {
    return {
      tagger: parseIdentity(lines[startIndex]!.slice(7)),
      nextIndex: startIndex + 1,
    };
  }
  return { tagger: undefined, nextIndex: startIndex };
}

// Tags have no `gpgsig` header to special-case (the signature lives in the
// body — see `peelTagSignature`), so this walks continuation lines directly
// rather than sharing commit's `parseOptionalHeaderBlock`.
function parseTagOptionalHeaders(
  lines: ReadonlyArray<string>,
  startIndex: number,
): { readonly extraHeaders: ReadonlyArray<ExtraHeader> } {
  const extraHeaders: ExtraHeader[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const { key, value: firstValue } = parseHeaderLine(lines[i]!);
    if (key === '') {
      throw invalidTag('unexpected continuation line without preceding header');
    }
    const parts: string[] = [firstValue];
    let endIndex = i;
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j]!;
      if (!nextLine.startsWith(' ')) break;
      parts.push(nextLine.slice(1));
      endIndex = j;
    }
    i = endIndex + 1;
    extraHeaders.push({ key, value: parts.join('\n') });
  }
  return { extraHeaders };
}

export function serializeTagContent(tag: Tag): Uint8Array {
  const lines: string[] = [];
  const { data } = tag;

  lines.push(`object ${data.object}`);
  lines.push(`type ${data.objectType}`);
  if (data.tagName === '' || data.tagName.includes('\n') || data.tagName.includes('\0')) {
    throw invalidTag(`invalid tag name: ${data.tagName}`);
  }
  lines.push(`tag ${data.tagName}`);

  if (data.tagger !== undefined) {
    lines.push(`tagger ${serializeIdentity(data.tagger)}`);
  }

  for (const header of data.extraHeaders) {
    lines.push(formatContinuationHeader(header.key, header.value));
  }

  const headerText = lines.join('\n');
  // A tag's signature is appended straight onto the message body (unlike a
  // commit's `gpgsig` header) — real `git tag -s` concatenates the signer's
  // armor byte-for-byte with no separator and no header wrapping.
  const body =
    data.gpgSignature !== undefined ? `${data.message}${data.gpgSignature}` : data.message;
  return encodeEscaped(`${headerText}\n\n${body}`);
}
