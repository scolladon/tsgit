/** The rows of `.gitmodules` as the submodule commands take them. */
import { invalidOption } from '../../../domain/commands/error.js';
import {
  parseUpdateMode,
  type SubmoduleUpdateMode,
} from '../../../domain/submodule/update-mode.js';
import type { Context } from '../../../ports/context.js';
import { assertValuesPresent, type GitmodulesRow } from '../../primitives/parse-gitmodules.js';
import { type GitmodulesSource, readGitmodulesRows } from './submodule-state.js';

/**
 * Validate what the file declares — git parses the whole `.gitmodules` before it looks one
 * submodule up, so a single invalid (`!command` / unknown) update mode, or a key without the value
 * it needs, refuses the command that asks for any. The rows end at such a key, so a mode refused
 * here stands before it. Returns the validated mode per row name.
 */
export const validateRows = (
  rows: ReadonlyArray<GitmodulesRow>,
): ReadonlyMap<string, SubmoduleUpdateMode> => {
  const modes = new Map<string, SubmoduleUpdateMode>();
  for (const row of rows) {
    if (row.update === undefined) continue;
    const mode = parseUpdateMode(row.update);
    if (mode === undefined) {
      throw invalidOption(`submodule.${row.name}.update`, `invalid value '${row.update}'`);
    }
    modes.set(row.name, mode);
  }
  assertValuesPresent(rows);
  return modes;
};

/** The rows of `.gitmodules`, their update modes settled. */
export interface SettledRows {
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly updateModes: ReadonlyMap<string, SubmoduleUpdateMode>;
}

/** The rows a command looks its submodules up in: one that has none to look up reads none, as git does. */
export const readSettledRows = async (
  ctx: Context,
  source: GitmodulesSource,
  gitlinks: ReadonlyArray<unknown>,
): Promise<SettledRows> => {
  const rows = gitlinks.length === 0 ? [] : await readGitmodulesRows(ctx, source);
  return { rows, updateModes: validateRows(rows) };
};
