/** git's signature formats, the values of `gpg.format`. */
export type SignatureFormat = 'openpgp' | 'x509' | 'ssh';

/** The line starts that open a signature, with the format each one names. */
export const SIGNATURE_MARKERS: ReadonlyArray<readonly [marker: string, format: SignatureFormat]> =
  [
    ['-----BEGIN PGP SIGNATURE-----', 'openpgp'],
    ['-----BEGIN PGP MESSAGE-----', 'openpgp'],
    ['-----BEGIN SIGNED MESSAGE-----', 'x509'],
    ['-----BEGIN SSH SIGNATURE-----', 'ssh'],
  ];

/** The format of a signature, read off the line that opens it. */
export const signatureFormat = (signature: string): SignatureFormat | undefined =>
  SIGNATURE_MARKERS.find(([marker]) => signature.startsWith(marker))?.[1];

const opensSignature = (text: string, at: number): boolean =>
  SIGNATURE_MARKERS.some(([marker]) => text.startsWith(marker, at));

const nextLine = (text: string, at: number): number => {
  const end = text.indexOf('\n', at);
  return end === -1 ? text.length : end + 1;
};

/**
 * Where the signature appended to `text` starts, `text.length` when there is none. git takes the
 * last line that opens one: text and a second block appended to a signed buffer then belong to
 * the signed part, which the first block does not cover.
 */
export const signatureStart = (text: string): number => {
  let start = text.length;
  for (let line = 0; line < text.length; line = nextLine(text, line)) {
    if (opensSignature(text, line)) start = line;
  }
  return start;
};
