//! Determines which atoms are active and which are superseded.
//!
//! The data it needs (`Supersedes` trailers) lives on the atoms; no git
//! interaction or formatting happens here.

use std::collections::{HashMap, HashSet};

use crate::types::domain::{LoreAtom, SupersessionStatus};
use crate::util::constants::is_valid_lore_id;

/// Resolves which atoms have been superseded, following transitive chains.
#[derive(Debug, Clone, Copy, Default)]
pub struct SupersessionResolver;

impl SupersessionResolver {
    pub fn new() -> Self {
        SupersessionResolver
    }

    /// Compute, for every atom in `atoms`, whether it is superseded and by whom.
    ///
    /// Every atom with a `Supersedes` trailer marks the referenced atoms as
    /// superseded by it. References to atoms outside `atoms` and malformed
    /// Lore-ids are ignored.
    pub fn resolve(&self, atoms: &[LoreAtom]) -> HashMap<String, SupersessionStatus> {
        self.resolve_with(atoms, None)
    }

    /// [`Self::resolve`] with extra superseding atoms (e.g. every HEAD atom
    /// carrying a `Supersedes` trailer, for a path- or filter-scoped query).
    ///
    /// Their edges take part too, so cross-file supersessions retire
    /// matching atoms and mark superseded `Depends-on` targets (for staleness
    /// checks) without adding unrelated ids to the map. Every target atom
    /// contributes its own edges (copies of a duplicated Lore-id included);
    /// external atoms are added once per Lore-id, and only when no target
    /// atom carries that id.
    ///
    /// When several atoms supersede the same id, the earliest one (author
    /// date, then Lore-id) is reported as `superseded_by`, whatever the input
    /// order or the split between the two lists, so every command agrees.
    ///
    /// Only direct edges are read. In a chain C supersedes B supersedes A,
    /// B's own edge already retires A and C's retires B, so each atom reports
    /// its immediate superseder (#136).
    pub fn resolve_with(
        &self,
        atoms: &[LoreAtom],
        superseding_atoms: Option<&[LoreAtom]>,
    ) -> HashMap<String, SupersessionStatus> {
        let mut status_map: HashMap<String, SupersessionStatus> = atoms
            .iter()
            .map(|atom| (atom.lore_id.clone(), SupersessionStatus::active()))
            .collect();

        let has_externals = superseding_atoms.is_some_and(|externals| !externals.is_empty());
        let tracked_deps: HashSet<&str> = if has_externals {
            atoms
                .iter()
                .flat_map(|atom| atom.trailers.depends_on.iter())
                .filter(|dep_id| is_valid_lore_id(dep_id))
                .map(String::as_str)
                .collect()
        } else {
            HashSet::new()
        };

        let mut edge_ids: HashSet<&str> = atoms.iter().map(|atom| atom.lore_id.as_str()).collect();
        let mut edge_atoms: Vec<&LoreAtom> = atoms.iter().collect();
        for atom in superseding_atoms.unwrap_or_default() {
            if edge_ids.insert(atom.lore_id.as_str()) {
                edge_atoms.push(atom);
            }
        }
        // Stable: equal keys (duplicated Lore-ids) keep their input order.
        edge_atoms.sort_by(|left, right| {
            left.date
                .cmp(&right.date)
                .then_with(|| left.lore_id.cmp(&right.lore_id))
        });

        // Edges run oldest first and the first superseder is kept.
        for atom in edge_atoms {
            for superseded_id in &atom.trailers.supersedes {
                if !is_valid_lore_id(superseded_id) {
                    continue;
                }
                let is_tracked = status_map.contains_key(superseded_id)
                    || tracked_deps.contains(superseded_id.as_str());
                let already = status_map
                    .get(superseded_id)
                    .is_some_and(|status| status.superseded);
                if is_tracked && !already {
                    status_map.insert(
                        superseded_id.clone(),
                        SupersessionStatus::superseded_by(atom.lore_id.clone()),
                    );
                }
            }
        }

        status_map
    }

    /// Keep only the atoms that are not marked superseded in `supersession_map`.
    /// Atoms absent from the map count as active.
    pub fn filter_active(
        &self,
        atoms: &[LoreAtom],
        supersession_map: &HashMap<String, SupersessionStatus>,
    ) -> Vec<LoreAtom> {
        atoms
            .iter()
            .filter(|atom| {
                !supersession_map
                    .get(&atom.lore_id)
                    .is_some_and(|status| status.superseded)
            })
            .cloned()
            .collect()
    }
}

#[cfg(test)]
mod tests;
