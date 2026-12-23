import type { AttributeValue } from '../attributes/attribute-value.js';
import type { BinaryOverride } from './binary-decision.js';
import { isBuiltinDriver } from './builtin-headings.js';

// An attribute that names no known driver falls back to the default driver, as userdiff_find_by_path does.
const DEFAULT_DRIVER = 'default';

export interface DiffDriverBinary {
  readonly binary?: boolean;
}

export type DiffDrivers = ReadonlyMap<string, DiffDriverBinary> | undefined;

const tristate = (binary: boolean | undefined): BinaryOverride | undefined => {
  if (binary === undefined) return undefined;
  return binary ? 'binary' : 'text';
};

const isDriver = (drivers: ReadonlyMap<string, unknown> | undefined, name: string): boolean =>
  drivers?.has(name) === true || isBuiltinDriver(name);

const namedDriver = (
  value: Exclude<AttributeValue, boolean>,
  drivers: ReadonlyMap<string, unknown> | undefined,
): string =>
  typeof value === 'object' && isDriver(drivers, value.set) ? value.set : DEFAULT_DRIVER;

/**
 * The driver a `diff` attribute value selects. A bare `diff` and `-diff` select one that has no key
 * to read, so they name none.
 */
export const userdiffDriverName = (
  value: AttributeValue,
  drivers: ReadonlyMap<string, unknown> | undefined,
): string | undefined => (typeof value === 'boolean' ? undefined : namedDriver(value, drivers));

/** The `diff` attribute's verdict for a path; `undefined` leaves it to the NUL sniff. */
export const userdiffBinaryOverride = (
  value: AttributeValue,
  drivers: DiffDrivers,
): BinaryOverride | undefined => {
  if (value === false) return 'binary';
  if (value === true) return 'text';
  return tristate(drivers?.get(namedDriver(value, drivers))?.binary);
};
