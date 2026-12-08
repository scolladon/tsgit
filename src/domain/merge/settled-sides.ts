import type { FileMode, ObjectId } from '../objects/index.js';

/** ort's trivial oid merge: an unchanged side yields the other, and equal sides are one. */
export const settledId = (
  base: ObjectId | undefined,
  our: ObjectId,
  their: ObjectId,
): ObjectId | undefined => {
  if (our === their || our === base) return their;
  return their === base ? our : undefined;
};

/** git's `merge_modes`: a side that kept the base mode yields the other's; else ours stands. */
export const settledMode = (
  base: FileMode | undefined,
  our: FileMode,
  their: FileMode,
): FileMode => (our === base ? their : our);

/** `merge_modes` unclean: the sides' modes differ, and neither is the base's. */
export const modesClash = (base: FileMode | undefined, our: FileMode, their: FileMode): boolean =>
  our !== their && our !== base && their !== base;
