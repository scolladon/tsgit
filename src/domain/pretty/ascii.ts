const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const DIGIT_ZERO = 0x30;
const DIGIT_NINE = 0x39;

/** C `isspace` in the C locale: space, \t, \n, \v, \f, \r. */
export const isAsciiSpace = (byte: number): boolean =>
  byte === SPACE || (byte >= TAB && byte <= CARRIAGE_RETURN);

/** git's `isspace`: a vertical tab and a form feed are text. */
export const isGitSpace = (code: number): boolean =>
  code === SPACE || code === TAB || code === LINE_FEED || code === CARRIAGE_RETURN;

export const isAsciiDigit = (byte: number): boolean => byte >= DIGIT_ZERO && byte <= DIGIT_NINE;

const NON_ASCII = /[\u0080-￿]/;
const ASCII_UPPER = /[A-Z]/g;

/** C-locale lowercasing: folds `A`-`Z` only, never a non-ASCII letter. */
export const asciiLower = (text: string): string =>
  // Text that is ASCII throughout lowers natively to the same result, without a
  // callback per letter; the letter-by-letter fold is kept for text holding a
  // non-ASCII letter, which native lowering would fold too.
  NON_ASCII.test(text)
    ? text.replace(ASCII_UPPER, (letter) => letter.toLowerCase())
    : text.toLowerCase();
