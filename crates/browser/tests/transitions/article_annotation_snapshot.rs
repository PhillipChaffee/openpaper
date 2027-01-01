//! Complete annotation pull fixtures shared by native and browser runners.
use super::{Result, frame};
use openpaper_browser::{ArticleAnnotationPull, prepare_annotation_pull};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

#[path = "article_annotation_snapshot/limits.rs"]
mod limits;

const TEXT: &str = "😀 a\u{301} repeated text 🦉";

struct Fixture<'a> {
    binding: Value,
    reference: Value,
    scope: Value,
    text: &'a str,
}

impl<'a> Fixture<'a> {
    fn new(text: &'a str) -> Result<Self> {
        let (_, operation) = frame("/payload/Mutation")?;
        let id = &operation["identity"];
        let binding = json!({"local":id["destination"]["library"],"remote":id["destination"],
            "epoch":id["epoch"],"device":id["device"],"incarnation":id["incarnation"],"last_sequence":0});
        let reference = json!({"item":"item:550e8400-e29b-41d4-a716-446655440099",
            "generation":2,"digest":BlobId::of(text.as_bytes())});
        let scope = json!({"destination":binding["remote"],"epoch":binding["epoch"],
            "item":reference["item"],"generation":reference["generation"],"digest":reference["digest"]});
        Ok(Self {
            binding,
            reference,
            scope,
            text,
        })
    }

    fn pull(&self) -> Result<ArticleAnnotationPull> {
        Ok(prepare_annotation_pull(
            &self.binding.to_string(),
            &self.reference.to_string(),
            self.text,
        )?)
    }

    fn page(&self, after: u32, entries: &[Value], more: bool) -> Value {
        let mut value = self.scope.clone();
        value["after"] = json!(after);
        value["entries"] = json!(entries);
        value["more"] = json!(more);
        value
    }

    fn append(&self, pull: &mut ArticleAnnotationPull, entries: &[Value], more: bool) -> Result {
        pull.append(&self.page(pull.after(), entries, more).to_string())?;
        Ok(())
    }

    fn finish(&self, pull: ArticleAnnotationPull, entries: &[Value]) -> Result {
        let raw = pull.finish()?;
        let value: Value = serde_json::from_str(&raw)?;
        assert_eq!(
            value,
            json!({"version":1,"scope":self.scope,"entries":entries})
        );
        assert!(!raw.contains("quote"));
        Ok(())
    }
}

fn id(number: u32) -> String {
    format!("annotation:550e8400-e29b-41d4-a716-{number:012}")
}

fn live(number: u32, revision: u32, start: u32, end: u32, note: &str) -> Value {
    json!({"id":id(number),"revision":revision,"start":start,"end":end,"note":note})
}

fn deleted(number: u32, revision: u32) -> Value {
    json!({"id":id(number),"revision":revision,"start":null,"end":null,"note":null})
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pages_fold_latest_revision_and_keep_tombstones() -> Result {
    let fixture = Fixture::new(TEXT)?;
    let mut pull = fixture.pull()?;
    assert_eq!(pull.after(), 0);
    assert!(!pull.complete());
    fixture.append(
        &mut pull,
        &[live(4, 1, 0, 1, "start"), live(2, 3, 2, 4, "older")],
        true,
    )?;
    assert_eq!(pull.after(), 3);
    assert!(!pull.complete());
    let edited = live(2, 7, 2, 4, "🦉 changed");
    let tombstone = deleted(4, 9);
    let unseen = deleted(5, 10);
    fixture.append(
        &mut pull,
        &[edited.clone(), tombstone.clone(), unseen.clone()],
        true,
    )?;
    let last = live(1, u32::MAX, 5, 13, "");
    fixture.append(&mut pull, std::slice::from_ref(&last), false)?;
    assert_eq!(pull.after(), u32::MAX);
    assert!(pull.complete());
    fixture.finish(pull, &[edited, tombstone, unseen, last])?;
    let mut empty = fixture.pull()?;
    fixture.append(&mut empty, &[], false)?;
    assert_eq!(empty.after(), 0);
    fixture.finish(empty, &[])
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn transient_cross_page_duplicate_span_can_be_resolved() -> Result {
    let fixture = Fixture::new(TEXT)?;
    let mut pull = fixture.pull()?;
    let earlier = live(1, 1, 0, 1, "first");
    let later = live(2, 3, 0, 1, "second");
    fixture.append(&mut pull, std::slice::from_ref(&earlier), true)?;
    fixture.append(&mut pull, std::slice::from_ref(&later), true)?;
    let tombstone = deleted(1, 4);
    fixture.append(&mut pull, std::slice::from_ref(&tombstone), false)?;
    fixture.finish(pull, &[later.clone(), tombstone])?;
    let mut invalid = fixture.pull()?;
    fixture.append(&mut invalid, &[earlier], true)?;
    fixture.append(&mut invalid, &[later], true)?;
    let tail = fixture.page(invalid.after(), &[], false).to_string();
    assert!(invalid.append(&tail).is_err());
    assert!(!invalid.complete());
    assert!(invalid.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_page_poisons_pull_and_partial_finish_fails() -> Result {
    let fixture = Fixture::new(TEXT)?;
    assert!(fixture.pull()?.finish().is_err());
    let entry = live(1, 1, 0, 1, "start");
    let mut partial = fixture.pull()?;
    fixture.append(&mut partial, std::slice::from_ref(&entry), true)?;
    assert!(partial.finish().is_err());
    let mut poisoned = fixture.pull()?;
    let first = fixture.page(0, &[entry], true).to_string();
    poisoned.append(&first)?;
    assert!(poisoned.append(&first).is_err());
    let tail = fixture.page(1, &[], false).to_string();
    assert!(poisoned.append(&tail).is_err());
    assert!(!poisoned.complete());
    assert!(poisoned.finish().is_err());
    let mut complete = fixture.pull()?;
    let empty = fixture.page(0, &[], false).to_string();
    complete.append(&empty)?;
    assert!(complete.complete());
    assert!(complete.append(&empty).is_err());
    assert!(!complete.complete());
    assert!(complete.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn live_span_cannot_move_or_revive_after_deletion() -> Result {
    let fixture = Fixture::new(TEXT)?;
    for (earlier, later) in [
        (live(1, 1, 0, 1, ""), live(1, 2, 2, 4, "moved")),
        (deleted(1, 3), live(1, 4, 0, 1, "revived")),
        (deleted(1, 3), deleted(1, 4)),
    ] {
        let mut pull = fixture.pull()?;
        fixture.append(&mut pull, &[earlier], true)?;
        assert!(
            pull.append(&fixture.page(pull.after(), &[later], false).to_string())
                .is_err()
        );
        assert!(pull.finish().is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn page_progress_and_entry_rules_apply_before_folding() -> Result {
    let fixture = Fixture::new(TEXT)?;
    let first = live(1, 1, 0, 1, "");
    let repeated = live(1, 2, 0, 1, "");
    let mut pull = fixture.pull()?;
    fixture.append(&mut pull, std::slice::from_ref(&first), true)?;
    fixture.append(&mut pull, std::slice::from_ref(&repeated), false)?;
    fixture.finish(pull, std::slice::from_ref(&repeated))?;
    let mut noncanonical = first.clone();
    noncanonical["id"] = json!(id(1).to_uppercase());
    let many = (1..=65).map(|n| deleted(n, n + 1)).collect::<Vec<_>>();
    for (entries, more) in [
        (vec![first.clone(), repeated], false),
        (vec![first.clone(), live(2, 1, 2, 4, "")], false),
        (vec![first, live(2, 2, 0, 1, "")], false),
        (vec![noncanonical], false),
        (vec![deleted(1, 1)], false),
        (vec![live(1, u32::MAX, 0, 1, "")], true),
        (vec![], true),
        (many, false),
    ] {
        let mut pull = fixture.pull()?;
        assert!(
            pull.append(&fixture.page(0, &entries, more).to_string())
                .is_err()
        );
        assert!(pull.finish().is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn foreign_scope_duplicates_and_malformed_entries_fail_closed() -> Result {
    let fixture = Fixture::new(TEXT)?;
    assert!(
        prepare_annotation_pull(
            &fixture.binding.to_string(),
            &fixture.reference.to_string(),
            "modified"
        )
        .is_err()
    );
    let valid = fixture.page(0, &[live(1, 1, 0, 1, "synthetic-private-note")], false);
    for path in [
        "/destination/account",
        "/destination/server",
        "/destination/library",
        "/epoch",
        "/item",
        "/generation",
        "/digest",
        "/entries/0/id",
        "/entries/0/start",
        "/entries/0/end",
        "/entries/0/note",
        "/entries/0/revision",
    ] {
        let mut wrong = valid.clone();
        *wrong.pointer_mut(path).ok_or("field")? = json!(false);
        let err = fixture
            .pull()?
            .append(&wrong.to_string())
            .err()
            .ok_or("accepted")?;
        assert!(!err.contains("synthetic-private-note"));
    }
    let raw = valid.to_string();
    for invalid in [
        raw.replace("\"revision\":1", "\"revision\":0,\"\\u0072evision\":1"),
        raw.replace("\"server\":", "\"server\":null,\"server\":"),
        raw.replace("\"more\":false", "\"more\":false,\"extra\":0"),
        format!("{raw}{}", " ".repeat(256 * 1024)),
        "[".repeat(128),
    ] {
        let mut pull = fixture.pull()?;
        assert!(pull.append(&invalid).is_err());
        assert!(pull.finish().is_err());
    }
    Ok(())
}
