import { hasEscapedBytes } from '../../../domain/objects/encoding.js';

/** The shell's exit code for a program it cannot find. */
export const NOT_STARTED_EXIT_CODE = 127;

/**
 * Whether a configured driver command would name another program once spawned, its raw bytes spelt
 * U+FFFD. Asked before the placeholders are filled: a label or a path in the line is only text.
 */
export const cannotStartDriver = (configuredCommand: string): boolean =>
  hasEscapedBytes(configuredCommand);
