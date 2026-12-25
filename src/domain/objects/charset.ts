/**
 * The read side of git's `iconv` for a commit's `encoding` label. git converts where `iconv`
 * succeeds; the platform offers WHATWG decoders, whose label list is wider and in places
 * different. The Latin-1, ASCII and UTF labels where the two disagree are settled here; any
 * other label the platform knows is converted, whether or not the host's `iconv` knows it.
 */
import { latin1Text } from './encoding.js';

/** `undefined`: git's iconv would fail on these bytes. */
export type CharsetDecoder = (bytes: Uint8Array) => string | undefined;

/** git skips the conversion altogether. */
export const UTF8_LABELS: ReadonlySet<string> = new Set(['utf-8', 'utf8']);
/** WHATWG reads these as windows-1252, and does not know `latin-1`. */
export const LATIN1_LABELS: ReadonlySet<string> = new Set([
  'iso-8859-1',
  'iso8859-1',
  'iso_8859-1',
  'iso_8859-1:1987',
  'iso-ir-100',
  'csisolatin1',
  'latin1',
  'latin-1',
  'l1',
  'cp819',
  'ibm819',
]);
/** WHATWG converts these; git's iconv refuses their high bytes or their name. */
const REFUSED_LABELS: ReadonlySet<string> = new Set([
  'us-ascii',
  'ascii',
  'ansi_x3.4-1968',
  'iso88591',
  'x-cp1252',
  'x-user-defined',
]);
/** `TextDecoder` trims a label, git does not. */
const WHITE_SPACE = /\s/;
export const UTF16_ENCODING_PREFIX = 'utf-16';

const latin1Decoder: CharsetDecoder = latin1Text;

const isKeptRaw = (label: string): boolean =>
  UTF8_LABELS.has(label) || REFUSED_LABELS.has(label) || WHITE_SPACE.test(label);

const UTF8_ENCODING = 'utf-8';

/**
 * Only a UTF-8 decoder has a byte order mark to keep: UTF-16 is never decoded here. Elsewhere
 * the option buys nothing, and Node 22 drops a leading FF byte of windows-1252 text under it.
 */
const strictDecoder = (label: string): TextDecoder | undefined => {
  try {
    const decoder = new TextDecoder(label, { fatal: true });
    return decoder.encoding === UTF8_ENCODING
      ? new TextDecoder(label, { fatal: true, ignoreBOM: true })
      : decoder;
  } catch {
    return undefined;
  }
};

const decoderOf =
  (platform: TextDecoder): CharsetDecoder =>
  (bytes) => {
    try {
      return platform.decode(bytes);
    } catch {
      return undefined;
    }
  };

/** `undefined`: no conversion, the text stays raw. */
export const charsetDecoder = (label: string): CharsetDecoder | undefined => {
  const name = label.toLowerCase();
  if (isKeptRaw(name)) return undefined;
  if (LATIN1_LABELS.has(name)) return latin1Decoder;
  const platform = strictDecoder(name);
  if (platform === undefined || platform.encoding.startsWith(UTF16_ENCODING_PREFIX))
    return undefined;
  return decoderOf(platform);
};
