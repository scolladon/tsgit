import { decodeEscapingInvalid, encodeEscaped } from '../../../domain/objects/encoding.js';
import type { Context } from '../../../ports/context.js';

/** A file git reads as bytes: a byte outside UTF-8 reads as its escape, a byte order mark is kept. */
export const readEscapedText = async (ctx: Context, path: string): Promise<string> =>
  decodeEscapingInvalid(await ctx.fs.read(path));

/** Inverse of `readEscapedText`: an escape is written back as its byte. */
export const writeEscapedText = async (ctx: Context, path: string, text: string): Promise<void> => {
  await ctx.fs.write(path, encodeEscaped(text));
};
