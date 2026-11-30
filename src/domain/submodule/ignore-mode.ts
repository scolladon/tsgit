export type SubmoduleIgnore = 'none' | 'untracked' | 'dirty' | 'all';

const IGNORE_MODES: ReadonlyArray<SubmoduleIgnore> = ['none', 'untracked', 'dirty', 'all'];

/** One of git's four ignore modes, compared exactly; `undefined` when git refuses the value. */
export const parseSubmoduleIgnore = (value: string): SubmoduleIgnore | undefined =>
  IGNORE_MODES.find((mode) => mode === value);
