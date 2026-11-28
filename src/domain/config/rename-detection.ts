import { parseGitBoolean } from './config-ini.js';

export type RenameDetection = 'off' | 'renames' | 'copies';

const COPY_WORDS = new Set(['copies', 'copy']);

/** git's `git_config_rename`: valueless detects renames, `copies`/`copy` (any case) copies, else the boolean grammar; `undefined` = git dies. */
export const parseRenameDetection = (value: string | null): RenameDetection | undefined => {
  if (value === null) return 'renames';
  if (COPY_WORDS.has(value.toLowerCase())) return 'copies';
  const parsed = parseGitBoolean(value);
  if (!parsed.ok) return undefined;
  return parsed.value ? 'renames' : 'off';
};
