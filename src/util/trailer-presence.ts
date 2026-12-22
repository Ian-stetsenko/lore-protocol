import type { ArrayTrailerKey, EnumTrailerKey, LoreAtom, LoreTrailers, TrailerKey } from '../types/domain.js';
import { ARRAY_TRAILER_KEYS, ENUM_TRAILER_KEYS } from './constants.js';

/**
 * Trailer presence predicates over plain LoreAtom data.
 *
 * GRASP: Pure Fabrication -- LoreAtom is plain data, so "does this atom carry
 * trailer X" lives here and is shared by search (--has) and the path queries.
 */

function isArrayTrailerKey(key: TrailerKey): key is ArrayTrailerKey {
  return (ARRAY_TRAILER_KEYS as readonly TrailerKey[]).includes(key);
}

function isEnumTrailerKey(key: TrailerKey): key is EnumTrailerKey {
  return (ENUM_TRAILER_KEYS as readonly TrailerKey[]).includes(key);
}

/**
 * True when the trailer has a value: an array trailer with at least one entry,
 * an enum trailer that is not null, or a non-empty Lore-id. Any other key
 * (such as an unvalidated `--has` value) is never present.
 */
export function hasTrailer(trailers: LoreTrailers, key: TrailerKey): boolean {
  if (key === 'Lore-id') {
    return Boolean(trailers['Lore-id']);
  }
  if (isArrayTrailerKey(key)) {
    return trailers[key].length > 0;
  }
  if (isEnumTrailerKey(key)) {
    return trailers[key] !== null;
  }
  return false;
}

/** True when the atom has a value for at least one of the given trailer keys. */
export function hasAnyTrailer(atom: LoreAtom, keys: readonly TrailerKey[]): boolean {
  return keys.some((key) => hasTrailer(atom.trailers, key));
}
