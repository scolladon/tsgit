const CLEANUP_MODES = ['verbatim', 'whitespace', 'strip', 'scissors'] as const;

/** A `commit.cleanup` mode git's sequencer knows. */
export type SequencerCleanup = (typeof CLEANUP_MODES)[number];

/** The mode a cleanup word names, case-sensitive; any other word names none. */
export const sequencerCleanupMode = (raw: string | null): SequencerCleanup | undefined =>
  CLEANUP_MODES.find((mode) => mode === raw);
