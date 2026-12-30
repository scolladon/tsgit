import type { ConfigOperation } from '../../primitives/update-config.js';

export const SUBMODULE_SECTION = 'submodule';

/** A `set` op on the submodule subsection of `.gitmodules` / `.git/config`. */
export const setSubmoduleOp = (
  subsection: string,
  key: string,
  value: string,
): Extract<ConfigOperation, { readonly kind: 'set' }> => ({
  kind: 'set',
  section: SUBMODULE_SECTION,
  subsection,
  key,
  value,
});
