import { configMissingValue } from '../../../domain/commands/error.js';
import type { TrailerConfig } from '../../../domain/pretty/trailers.js';
import type { Context } from '../../../ports/context.js';
import { findFirstValuelessInSection, readConfig } from '../config-read.js';
import { assertNoValuelessConfig } from './valueless-config-guard.js';

const TOKEN_KEYS: ReadonlyArray<string> = ['key', 'command', 'cmd'];

/** `trailer.*` as git's message builder reads it: a valueless key it needs refuses. */
export const readTrailerConfig = async (ctx: Context): Promise<TrailerConfig> => {
  // git reads `separators` in a first pass, so it is named whatever line a token key sits on.
  await assertNoValuelessConfig(ctx, 'trailer', undefined, ['separators']);
  const found = await findFirstValuelessInSection(ctx, 'trailer', TOKEN_KEYS, {
    requireSubsection: true,
  });
  if (found !== undefined) throw configMissingValue(found.key, found.source, found.line);
  const { trailer, core } = await readConfig(ctx);
  const comment = core?.commentString;
  return { ...trailer, ...(comment === undefined ? {} : { comment }) };
};
