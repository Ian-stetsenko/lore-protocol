//! Computes supersession chains and determines which atoms are active.
//!
//! The data it needs (`Supersedes` trailers) lives on the atoms; no git
//! interaction or formatting happens here.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::types::domain::{LoreAtom, LoreId, SupersessionStatus};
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
    /// superseded by it. Chains are transitive: if A supersedes B and B
    /// supersedes C, both B and C are superseded. References to atoms outside
    /// `atoms` and malformed Lore-ids are ignored. Circular references are
    /// handled safely.
    pub fn resolve(&self, atoms: &[LoreAtom]) -> HashMap<String, SupersessionStatus> {
        self.resolve_with(atoms, None)
    }

    /// [`Self::resolve`] with extra superseding atoms (e.g. every HEAD atom
    /// carrying a `Supersedes` trailer, for a path- or filter-scoped query).
    ///
    /// Their edges take part in both direct and transitive supersession, so
    /// cross-file supersessions retire matching atoms and mark superseded
    /// `Depends-on` targets (for staleness checks) without adding unrelated
    /// ids to the map. Every target atom contributes its own edges (copies of
    /// a duplicated Lore-id included); external atoms are added once per
    /// Lore-id, and only when no target atom carries that id.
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

        let mut atom_by_id: HashMap<&str, &LoreAtom> = atoms
            .iter()
            .map(|atom| (atom.lore_id.as_str(), atom))
            .collect();
        let mut edge_atoms: Vec<&LoreAtom> = atoms.iter().collect();
        for atom in superseding_atoms.unwrap_or_default() {
            if !atom_by_id.contains_key(atom.lore_id.as_str()) {
                atom_by_id.insert(atom.lore_id.as_str(), atom);
                edge_atoms.push(atom);
            }
        }

        // First pass: direct supersessions (a later superseder overwrites).
        for atom in &edge_atoms {
            for superseded_id in &atom.trailers.supersedes {
                if !is_valid_lore_id(superseded_id) {
                    continue;
                }
                if status_map.contains_key(superseded_id)
                    || tracked_deps.contains(superseded_id.as_str())
                {
                    status_map.insert(
                        superseded_id.clone(),
                        SupersessionStatus::superseded_by(atom.lore_id.clone()),
                    );
                }
            }
        }

        // Second pass: transitive chains.
        self.resolve_transitive_chains(&edge_atoms, &atom_by_id, &mut status_map, &tracked_deps);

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

    /// For each superseding atom, walk what its superseded atoms themselves
    /// supersede, marking everything along the way. Atoms already marked keep
    /// their first superseder. A visited set guards against cycles.
    fn resolve_transitive_chains(
        &self,
        atoms: &[&LoreAtom],
        atom_by_id: &HashMap<&str, &LoreAtom>,
        status_map: &mut HashMap<String, SupersessionStatus>,
        tracked_deps: &HashSet<&str>,
    ) {
        for atom in atoms {
            if atom.trailers.supersedes.is_empty() {
                continue;
            }

            let mut visited: HashSet<&str> = HashSet::new();
            visited.insert(atom.lore_id.as_str());

            let mut queue: VecDeque<&LoreId> = atom.trailers.supersedes.iter().collect();

            while let Some(current_id) = queue.pop_front() {
                if !visited.insert(current_id.as_str()) {
                    continue;
                }

                if !is_valid_lore_id(current_id) {
                    continue;
                }

                // Mark it when it is a target atom or a tracked dependency,
                // keeping the first superseder.
                let tracked = status_map.contains_key(current_id.as_str())
                    || tracked_deps.contains(current_id.as_str());
                let already = status_map
                    .get(current_id.as_str())
                    .is_some_and(|status| status.superseded);
                if tracked && !already {
                    status_map.insert(
                        current_id.clone(),
                        SupersessionStatus::superseded_by(atom.lore_id.clone()),
                    );
                }

                if let Some(superseded_atom) = atom_by_id.get(current_id.as_str()) {
                    for next_id in &superseded_atom.trailers.supersedes {
                        if !visited.contains(next_id.as_str()) {
                            queue.push_back(next_id);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
