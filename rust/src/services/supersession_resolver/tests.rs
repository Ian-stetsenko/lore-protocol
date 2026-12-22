//! Port of `tests/unit/services/supersession-resolver.test.ts`.

use std::collections::HashMap;

use super::SupersessionResolver;
use crate::test_support::atom;
use crate::types::domain::{LoreAtom, SupersessionStatus};

/// Equivalent of the TS `makeAtom({ loreId, supersedes })` helper.
fn make_atom(lore_id: &str, supersedes: &[&str]) -> LoreAtom {
    atom()
        .id(lore_id)
        .hash(&format!("hash-{lore_id}"))
        .author("dev@example.com")
        .intent("test commit")
        .files(&[])
        .supersedes(supersedes)
        .build()
}

fn by(id: &str) -> SupersessionStatus {
    SupersessionStatus::superseded_by(id.to_owned())
}

fn dated(lore_id: &str, supersedes: &[&str], when: &str) -> LoreAtom {
    let mut atom = make_atom(lore_id, supersedes);
    atom.date = crate::test_support::date(when);
    atom
}

fn resolver() -> SupersessionResolver {
    SupersessionResolver::new()
}

fn status<'a>(map: &'a HashMap<String, SupersessionStatus>, id: &str) -> &'a SupersessionStatus {
    map.get(id)
        .unwrap_or_else(|| panic!("{id} missing from supersession map"))
}

// ---- resolve ----------------------------------------------------------------

#[test]
fn should_return_all_atoms_as_active_when_no_supersession_exists() {
    let atoms = [
        make_atom("aaaa1111", &[]),
        make_atom("bbbb2222", &[]),
        make_atom("cccc3333", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert_eq!(result.len(), 3);
    for s in result.values() {
        assert!(!s.superseded);
        assert_eq!(s.superseded_by, None);
    }
}

#[test]
fn should_mark_a_directly_superseded_atom() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert!(!status(&result, "aaaa1111").superseded);
    assert!(status(&result, "bbbb2222").superseded);
    assert_eq!(
        status(&result, "bbbb2222").superseded_by.as_deref(),
        Some("aaaa1111")
    );
}

#[test]
fn should_handle_multiple_atoms_superseded_by_one() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222", "cccc3333"]),
        make_atom("bbbb2222", &[]),
        make_atom("cccc3333", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert!(!status(&result, "aaaa1111").superseded);
    assert!(status(&result, "bbbb2222").superseded);
    assert_eq!(
        status(&result, "bbbb2222").superseded_by.as_deref(),
        Some("aaaa1111")
    );
    assert!(status(&result, "cccc3333").superseded);
    assert_eq!(
        status(&result, "cccc3333").superseded_by.as_deref(),
        Some("aaaa1111")
    );
}

#[test]
fn should_report_each_atoms_immediate_superseder_in_a_chain() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["cccc3333"]),
        make_atom("cccc3333", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert_eq!(status(&result, "aaaa1111"), &SupersessionStatus::active());
    assert_eq!(status(&result, "bbbb2222"), &by("aaaa1111"));
    assert_eq!(status(&result, "cccc3333"), &by("bbbb2222"));
}

#[test]
fn should_report_the_same_chain_whatever_the_input_order() {
    let atoms = [
        make_atom("cccc3333", &[]),
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["cccc3333"]),
    ];

    let result = resolver().resolve(&atoms);

    assert_eq!(status(&result, "aaaa1111"), &SupersessionStatus::active());
    assert_eq!(status(&result, "bbbb2222"), &by("aaaa1111"));
    assert_eq!(status(&result, "cccc3333"), &by("bbbb2222"));
}

#[test]
fn should_not_retire_the_tail_of_a_chain_whose_middle_link_is_in_neither_input() {
    let atoms = [make_atom("cccc3333", &[])];
    let superseding = [make_atom("aaaa1111", &["bbbb2222"])];

    let result = resolver().resolve_with(&atoms, Some(&superseding));

    assert_eq!(status(&result, "cccc3333"), &SupersessionStatus::active());
}

#[test]
fn should_handle_circular_references_without_infinite_loop() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["aaaa1111"]),
    ];

    let result = resolver().resolve(&atoms);

    // Both should be marked as superseded since each supersedes the other
    assert!(status(&result, "aaaa1111").superseded);
    assert!(status(&result, "bbbb2222").superseded);
}

#[test]
fn should_handle_supersession_of_atoms_not_in_the_set() {
    let atoms = [make_atom("aaaa1111", &["zzzz9999"])];

    let result = resolver().resolve(&atoms);

    // aaaa1111 should be active
    assert!(!status(&result, "aaaa1111").superseded);
    // zzzz9999 should not be in the map since it's not in the atom set
    assert!(!result.contains_key("zzzz9999"));
}

#[test]
fn should_handle_empty_atom_list() {
    let result = resolver().resolve(&[]);

    assert_eq!(result.len(), 0);
}

#[test]
fn should_handle_single_atom_with_no_supersession() {
    let atoms = [make_atom("aaaa1111", &[])];

    let result = resolver().resolve(&atoms);

    assert_eq!(result.len(), 1);
    assert!(!status(&result, "aaaa1111").superseded);
}

#[test]
fn should_handle_deep_transitive_chain_a_b_c_d() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["cccc3333"]),
        make_atom("cccc3333", &["dddd4444"]),
        make_atom("dddd4444", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert!(!status(&result, "aaaa1111").superseded);
    assert!(status(&result, "bbbb2222").superseded);
    assert!(status(&result, "cccc3333").superseded);
    assert!(status(&result, "dddd4444").superseded);
}

#[test]
fn should_skip_invalid_lore_id_references() {
    let atoms = [
        make_atom("aaaa1111", &["not-valid", "bbbb2222"]),
        make_atom("bbbb2222", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert!(status(&result, "bbbb2222").superseded);
    assert!(!status(&result, "aaaa1111").superseded);
}

#[test]
fn should_handle_diamond_supersession_pattern() {
    // A supersedes B, A supersedes C, both B and C supersede D
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222", "cccc3333"]),
        make_atom("bbbb2222", &["dddd4444"]),
        make_atom("cccc3333", &["dddd4444"]),
        make_atom("dddd4444", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert_eq!(status(&result, "aaaa1111"), &SupersessionStatus::active());
    assert_eq!(status(&result, "bbbb2222"), &by("aaaa1111"));
    assert_eq!(status(&result, "cccc3333"), &by("aaaa1111"));
    // Same date: the lower Lore-id of the two direct superseders wins.
    assert_eq!(status(&result, "dddd4444"), &by("bbbb2222"));
}

#[test]
fn transitive_marking_preserves_the_first_superseder() {
    // B directly supersedes C; A supersedes B. C stays "superseded by B".
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["cccc3333"]),
        make_atom("cccc3333", &[]),
    ];

    let result = resolver().resolve(&atoms);

    assert_eq!(
        status(&result, "cccc3333").superseded_by.as_deref(),
        Some("bbbb2222")
    );
    assert_eq!(
        status(&result, "bbbb2222").superseded_by.as_deref(),
        Some("aaaa1111")
    );
}

#[test]
fn should_apply_supersedes_from_every_copy_of_a_duplicated_lore_id() {
    let atoms = [
        make_atom("aaaa1111", &[]),
        make_atom("bbbb2222", &[]),
        make_atom("bbbb2222", &["aaaa1111"]),
    ];

    let result = resolver().resolve(&atoms);

    assert!(status(&result, "aaaa1111").superseded);
    assert_eq!(
        status(&result, "aaaa1111").superseded_by.as_deref(),
        Some("bbbb2222")
    );
}

#[test]
fn should_resolve_direct_and_transitive_supersession_from_external_superseding_atoms() {
    let target_atoms = [make_atom("cccc3333", &[]), make_atom("eeee5555", &[])];
    let external_superseding = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["cccc3333"]),
    ];

    let result = resolver().resolve_with(&target_atoms, Some(&external_superseding));

    assert_eq!(
        status(&result, "cccc3333"),
        &SupersessionStatus::superseded_by("bbbb2222".to_owned())
    );
    assert_eq!(status(&result, "eeee5555"), &SupersessionStatus::active());
    // External atoms not in the targets do not pollute the map.
    assert!(!result.contains_key("aaaa1111"));
    assert!(!result.contains_key("bbbb2222"));
}

#[test]
fn should_mark_cross_file_superseded_depends_on_targets_for_staleness_checks() {
    let target_atoms = [atom()
        .id("aaaa1111")
        .hash("hash-aaaa1111")
        .files(&[])
        .depends_on(&["dddd4444"])
        .build()];
    let external_superseding = [
        make_atom("eeee5555", &["dddd4444"]),
        make_atom("ffff6666", &["99990000"]),
    ];

    let result = resolver().resolve_with(&target_atoms, Some(&external_superseding));

    assert_eq!(status(&result, "aaaa1111"), &SupersessionStatus::active());
    assert_eq!(
        status(&result, "dddd4444"),
        &SupersessionStatus::superseded_by("eeee5555".to_owned())
    );
    // Unrelated superseded ids remain absent.
    assert!(!result.contains_key("99990000"));
}

// ---- filter_active ----------------------------------------------------------

#[test]
fn should_return_only_active_non_superseded_atoms() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &[]),
        make_atom("cccc3333", &[]),
    ];

    let r = resolver();
    let supersession_map = r.resolve(&atoms);
    let active = r.filter_active(&atoms, &supersession_map);

    assert_eq!(active.len(), 2);
    let active_ids: Vec<&str> = active.iter().map(|a| a.lore_id.as_str()).collect();
    assert!(active_ids.contains(&"aaaa1111"));
    assert!(active_ids.contains(&"cccc3333"));
    assert!(!active_ids.contains(&"bbbb2222"));
}

#[test]
fn should_return_all_atoms_when_none_are_superseded() {
    let atoms = [make_atom("aaaa1111", &[]), make_atom("bbbb2222", &[])];

    let r = resolver();
    let supersession_map = r.resolve(&atoms);
    let active = r.filter_active(&atoms, &supersession_map);

    assert_eq!(active.len(), 2);
}

#[test]
fn should_return_empty_array_when_all_atoms_are_superseded() {
    let atoms = [
        make_atom("aaaa1111", &["bbbb2222"]),
        make_atom("bbbb2222", &["aaaa1111"]),
    ];

    let r = resolver();
    let supersession_map = r.resolve(&atoms);
    let active = r.filter_active(&atoms, &supersession_map);

    assert_eq!(active.len(), 0);
}

#[test]
fn should_handle_atoms_not_in_the_supersession_map() {
    let atoms = [make_atom("aaaa1111", &[])];

    // Empty map -- atom not found means active by default
    let supersession_map: HashMap<String, SupersessionStatus> = HashMap::new();
    let active = resolver().filter_active(&atoms, &supersession_map);

    assert_eq!(active.len(), 1);
}

#[test]
fn filter_active_should_handle_empty_atom_list() {
    let supersession_map: HashMap<String, SupersessionStatus> = HashMap::new();
    let active = resolver().filter_active(&[], &supersession_map);

    assert_eq!(active.len(), 0);
}

// ---- several superseders of one atom (#123) -----------------------------------

mod several_superseders {
    use super::*;

    fn target() -> LoreAtom {
        dated("aaaaaaaa", &[], "2026-01-10T10:00:00Z")
    }
    fn earlier() -> LoreAtom {
        dated("11111111", &["aaaaaaaa"], "2026-02-10T10:00:00Z")
    }
    fn later() -> LoreAtom {
        dated("22222222", &["aaaaaaaa"], "2026-03-10T10:00:00Z")
    }

    fn permutations(items: Vec<LoreAtom>) -> Vec<Vec<LoreAtom>> {
        if items.len() <= 1 {
            return vec![items];
        }
        let mut out = Vec::new();
        for index in 0..items.len() {
            let mut rest = items.clone();
            let item = rest.remove(index);
            for mut tail in permutations(rest) {
                tail.insert(0, item.clone());
                out.push(tail);
            }
        }
        out
    }

    #[test]
    fn reports_the_earliest_superseder_for_every_input_order() {
        for order in permutations(vec![target(), earlier(), later()]) {
            let result = resolver().resolve(&order);
            assert_eq!(status(&result, "aaaaaaaa"), &by("11111111"));
        }
    }

    #[test]
    fn reports_the_earliest_superseder_for_every_split_between_the_two_lists() {
        let splits: Vec<(Vec<LoreAtom>, Vec<LoreAtom>)> = vec![
            (vec![target(), earlier(), later()], vec![]),
            (vec![later(), target()], vec![earlier()]),
            (vec![target(), earlier()], vec![later()]),
            (vec![target()], vec![later(), earlier()]),
            (vec![target()], vec![earlier(), later()]),
            (vec![later(), earlier(), target()], vec![later(), earlier()]),
        ];
        for (atoms, superseding) in splits {
            let result = resolver().resolve_with(&atoms, Some(&superseding));
            assert_eq!(status(&result, "aaaaaaaa"), &by("11111111"));
        }
    }

    #[test]
    fn breaks_a_date_tie_by_lore_id() {
        let same = "2026-02-10T10:00:00Z";
        let low = dated("0000beef", &["aaaaaaaa"], same);
        let high = dated("ffff0000", &["aaaaaaaa"], same);
        for order in permutations(vec![target(), low, high]) {
            let result = resolver().resolve(&order);
            assert_eq!(status(&result, "aaaaaaaa"), &by("0000beef"));
        }
    }

    #[test]
    fn keeps_the_earliest_superseder_at_each_link_of_a_chain() {
        let middle_old = dated("b0000001", &["aaaaaaaa"], "2026-02-01T00:00:00Z");
        let head_old = dated("c0000001", &["b0000001"], "2026-02-05T00:00:00Z");
        let head_new = dated("c0000002", &["b0000001"], "2026-04-01T00:00:00Z");
        for order in permutations(vec![target(), middle_old, head_old, head_new]) {
            let result = resolver().resolve(&order);
            assert_eq!(status(&result, "aaaaaaaa"), &by("b0000001"));
            assert_eq!(status(&result, "b0000001"), &by("c0000001"));
        }
    }
}
