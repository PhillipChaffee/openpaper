//! Only one service ID can occupy an exact span at a time.
use super::{Replica, Result, TEXT, add, deleted, edit, id, live, remove, resolve, set};
use serde_json::json;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removing_an_old_id_never_removes_its_replacement() -> Result {
    let mut unchanged = Replica::new(TEXT, 1)?;
    unchanged.pull(&[live(1, 3, "old")])?;
    let mut removed = unchanged.clone();
    let mut edited = unchanged.clone();
    removed.local(&remove(1, 1))?;
    edited.local(&edit(1, 1, "changed"))?;
    let snapshot = [deleted(1, 4), live(2, 5, "replacement")];
    for replica in [&mut unchanged, &mut removed] {
        assert!(replica.pull(&snapshot[1..]).is_err());
        let adopted = replica.pull(&snapshot)?;
        assert!(adopted["assignment"].is_null());
        same!(adopted["highlights"][0]["id"], id(2));
        same!(adopted["highlights"][0]["note"], "replacement");
        same!(replica.pull(&snapshot)?, adopted);
    }
    let conflict = edited.pull(&snapshot)?;
    same!(conflict["conflicts"][0]["local"], "changed");
    same!(conflict["conflicts"][0]["remote"], "replacement");
    same!(edited.pull(&snapshot)?, conflict);
    let chosen = edited.step(&snapshot, &resolve(&conflict, "local"))?;
    same!(chosen["assignment"], set(2, 5, Some("changed")));
    same!(chosen["highlights"][0]["id"], id(2));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn retire_old_id_first_even_if_a_late_delete_could_erase_an_identical_readd() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    let initial = [live(1, 7, "old")];
    replica.pull(&initial)?;
    replica.local(&remove(1, 1))?;
    let mut pending = replica.clone();
    pending.pull(&initial)?;
    for (replica, note) in [(&mut replica, "new"), (&mut pending, "old")] {
        replica.local(&add(2, note))?;
        let retire = replica.pull(&initial)?;
        same!(retire["assignment"], set(1, 7, None));
        same!(retire["highlights"][0]["id"], id(2));
        same!(replica.pull(&initial)?, retire);
        let released = replica.pull(&[deleted(1, 8)])?;
        same!(released["assignment"], set(2, 0, Some(note)));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn duplicate_service_content_coalesces_but_pending_creates_stay_suppressed() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.local(&add(1, "same"))?;
    let mut plain = replica.clone();
    replica.pull(&[])?;
    let snapshot = [live(2, 7, "same")];
    let coalesced = replica.pull(&snapshot)?;
    same!(coalesced["highlights"][0]["id"], id(2));
    assert_eq!(coalesced["highlights"][0]["revision"], 1);
    assert!(coalesced["assignment"].is_null());
    assert_eq!(coalesced["waiting"], true);
    assert_eq!(plain.pull(&snapshot)?["waiting"], false);
    let gone = replica.pull(&[deleted(2, 8)])?;
    same!(gone["highlights"], json!([]));
    assert_eq!(gone["waiting"], true);
    assert!(gone["assignment"].is_null());
    let arrived = replica.pull(&[deleted(2, 8), live(1, 9, "same")])?;
    same!(arrived["assignment"], set(1, 9, None));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn repeated_quotes_conflict_independently_while_overlapping_spans_sync() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.local(&add(1, "first"))?;
    replica.local(&json!({"op":"add","id":id(2),"start":5,"end":9,"note":"second"}))?;
    replica.local(&json!({"op":"add","id":id(3),"start":1,"end":3,"note":"another"}))?;
    let entries = [
        json!({"id":id(5),"revision":5,"start":5,"end":9,"note":"b"}),
        live(4, 6, "a"),
        json!({"id":id(6),"revision":7,"start":3,"end":6,"note":"imported"}),
    ];
    let first = replica.pull(&entries)?;
    same!(first["assignment"]["id"], id(3));
    same!(first["conflicts"][0]["quote"], "🦉one");
    same!(first["conflicts"][0]["remote"], "a");
    same!(first["highlights"][2]["note"], "imported");
    same!(replica.pull(&entries)?, first);
    let second = replica.step(&entries, &resolve(&first, "remote"))?;
    same!(second["highlights"][0]["id"], id(4));
    assert_eq!(second["highlights"][0]["revision"], 2);
    same!(second["conflicts"][0]["local"], "second");
    same!(second["conflicts"][0]["quote"], "🦉one");
    assert_ne!(first["conflicts"][0]["key"], second["conflicts"][0]["key"]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn occupied_span_with_pending_delete_and_tombstoned_replacement_keeps_choice_safe() -> Result {
    let mut saved = Replica::new(TEXT, 1)?;
    let initial = [live(1, 3, "old")];
    saved.pull(&initial)?;
    saved.local(&remove(1, 1))?;
    saved.pull(&initial)?;
    saved.local(&add(2, "replacement"))?;
    let snapshot = [live(1, 3, "old"), deleted(2, 4)];
    let conflict = saved.pull(&snapshot)?;
    for (choice, note) in [("remote", "old"), ("local", "replacement")] {
        let mut replica = saved.clone();
        let kept = replica.step(&snapshot, &resolve(&conflict, choice))?;
        same!(kept["highlights"][0]["id"], id(99));
        same!(kept["highlights"][0]["note"], note);
        same!(kept["assignment"], set(1, 3, None));
        same!(replica.pull(&snapshot)?, kept);
        let cleared = replica.pull(&[deleted(2, 4), deleted(1, 5)])?;
        same!(cleared["assignment"], set(99, 0, Some(note)));
    }
    let advanced = [deleted(2, 4), live(1, 5, "new service note")];
    let conflict = saved.pull(&advanced)?;
    let chosen = saved.step(&advanced, &resolve(&conflict, "local"))?;
    same!(chosen["assignment"], set(1, 5, Some("replacement")));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn suppressed_creation_stays_removed_if_replacement_disappears_in_the_same_pull() -> Result {
    for explicit_removal in [false, true] {
        let mut saved = Replica::new(TEXT, 1)?;
        saved.local(&add(1, "same"))?;
        saved.pull(&[])?;
        if explicit_removal {
            saved.local(&remove(1, 1))?;
        }
        let imported = saved.pull(&[live(2, 7, "same")])?;
        same!(imported["highlights"][0]["id"], id(2));
        assert_eq!(imported["waiting"], true);
        for note in ["same", "changed"] {
            let mut separate = saved.clone();
            separate.pull(&[deleted(2, 8)])?;
            let mut combined = saved.clone();
            let snapshot = [deleted(2, 8), live(1, 9, note)];
            let result = combined.pull(&snapshot)?;
            same!(result["highlights"], json!([]));
            same!(result, separate.pull(&snapshot)?);
            same!(result, combined.pull(&snapshot)?);
            if note == "same" {
                same!(result["assignment"], set(1, 9, None));
                same!(result["conflicts"], json!([]));
            } else {
                assert!(result["assignment"].is_null());
                assert!(result["conflicts"][0]["local"].is_null());
                same!(result["conflicts"][0]["remote"], "changed");
                let chosen = combined.step(&snapshot, &resolve(&result, "local"))?;
                same!(chosen["assignment"], set(1, 9, None));
            }
        }
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restoring_a_base_after_an_uncertain_edit_requires_review() -> Result {
    let mut saved = Replica::new(TEXT, 1)?;
    let remote = [live(1, 2, "remote")];
    saved.pull(&remote)?;
    saved.local(&edit(1, 1, "local"))?;
    let pending = saved.pull(&remote)?;
    verify_restoration(saved, &pending)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restoring_a_base_after_an_uncertain_choice_requires_review() -> Result {
    let mut saved = Replica::new(TEXT, 1)?;
    saved.pull(&[live(1, 1, "initial")])?;
    saved.local(&edit(1, 1, "local"))?;
    let remote = [live(1, 2, "remote")];
    let conflict = saved.pull(&remote)?;
    let pending = saved.step(&remote, &resolve(&conflict, "local"))?;
    verify_restoration(saved, &pending)
}

fn verify_restoration(mut saved: Replica<'_>, pending: &serde_json::Value) -> Result {
    same!(pending["assignment"], set(1, 2, Some("local")));
    same!(saved.pull(&[live(1, 2, "remote")])?, *pending);
    let mut separate = saved.clone();
    let acknowledged = separate.pull(&[live(1, 3, "local")])?;
    assert!(acknowledged["assignment"].is_null());
    let restored = [live(1, 4, "remote")];
    let adopted = separate.pull(&restored)?;
    same!(adopted["highlights"][0]["note"], "remote");
    assert!(adopted["assignment"].is_null());
    let conflict = saved.pull(&restored)?;
    assert!(conflict["assignment"].is_null());
    same!(conflict["conflicts"][0]["local"], "local");
    same!(conflict["conflicts"][0]["remote"], "remote");
    same!(saved.pull(&restored)?, conflict);
    let retry = saved.step(&restored, &resolve(&conflict, "local"))?;
    same!(retry["assignment"], set(1, 4, Some("local")));
    Ok(())
}
