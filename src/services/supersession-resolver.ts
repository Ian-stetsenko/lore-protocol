import type { LoreAtom, SupersessionStatus } from '../types/domain.js';
import { LORE_ID_PATTERN } from '../util/constants.js';

/**
 * Determines which atoms are active vs. superseded.
 *
 * GRASP: Information Expert -- the data it needs (Supersedes trailers) lives in atoms.
 * SRP: Only supersession logic, no git interaction or formatting.
 */
export class SupersessionResolver {
  /**
   * Given a set of atoms, compute which are superseded and by whom.
   * Returns a map from LoreId to SupersessionStatus.
   *
   * When `supersedingAtoms` is supplied (e.g., HEAD-wide atoms carrying
   * `Supersedes:` trailers for a path- or filter-scoped query), edges from
   * those atoms participate too, so cross-file supersessions retire matching
   * atoms (and mark superseded
   * `Depends-on` targets for staleness checks) without polluting `statusMap`
   * with unrelated ids.
   *
   * When several atoms supersede the same id, the earliest one (author date,
   * then Lore-id) is reported as `supersededBy`, whatever the input order or
   * the split between `atoms` and `supersedingAtoms`, so every command agrees.
   *
   * Only direct edges are read. In a chain C supersedes B supersedes A, B's
   * own edge already retires A and C's retires B, so each atom reports its
   * immediate superseder; a walk down the chain could only revisit ids these
   * direct edges have already marked (#136).
   */
  resolve(
    atoms: readonly LoreAtom[],
    supersedingAtoms?: readonly LoreAtom[],
  ): Map<string, SupersessionStatus> {
    const statusMap = new Map<string, SupersessionStatus>();
    const trackedDeps = new Set<string>();

    // Initialize all target atoms as not superseded
    for (const atom of atoms) {
      statusMap.set(atom.loreId, {
        superseded: false,
        supersededBy: null,
      });
      if (supersedingAtoms && supersedingAtoms.length > 0) {
        for (const depId of atom.trailers['Depends-on']) {
          if (LORE_ID_PATTERN.test(depId)) {
            trackedDeps.add(depId);
          }
        }
      }
    }

    // Build edge universe: target atoms plus any external superseding atoms.
    // Every target atom contributes its own edges (copies of a duplicated
    // Lore-id included); externals are added once per Lore-id.
    const edgeIds = new Set(atoms.map((atom) => atom.loreId));
    const externalAtoms: LoreAtom[] = [];
    for (const atom of supersedingAtoms ?? []) {
      if (!edgeIds.has(atom.loreId)) {
        edgeIds.add(atom.loreId);
        externalAtoms.push(atom);
      }
    }
    const edgeAtoms = [...atoms, ...externalAtoms].sort(compareOldestFirst);

    // Edges run oldest first and the first superseder is kept.
    for (const atom of edgeAtoms) {
      for (const supersededId of atom.trailers.Supersedes) {
        if (!LORE_ID_PATTERN.test(supersededId)) {
          continue;
        }

        const isTracked = statusMap.has(supersededId) || trackedDeps.has(supersededId);
        if (isTracked && !statusMap.get(supersededId)?.superseded) {
          statusMap.set(supersededId, {
            superseded: true,
            supersededBy: atom.loreId,
          });
        }
      }
    }

    return statusMap;
  }

  /**
   * Filter atoms to only those that are active (not superseded).
   */
  filterActive(
    atoms: readonly LoreAtom[],
    supersessionMap: Map<string, SupersessionStatus>,
  ): LoreAtom[] {
    return atoms.filter((atom) => {
      const status = supersessionMap.get(atom.loreId);
      return status === undefined || !status.superseded;
    });
  }
}

/** Orders atoms by author date, oldest first, with the Lore-id breaking ties. */
function compareOldestFirst(left: LoreAtom, right: LoreAtom): number {
  const byDate = left.date.getTime() - right.date.getTime();
  if (byDate !== 0) {
    return byDate;
  }
  return left.loreId < right.loreId ? -1 : left.loreId > right.loreId ? 1 : 0;
}
