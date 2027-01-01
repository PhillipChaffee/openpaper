//! Exercise enrolled replicas through the same JSON transitions used by the browser.
use super::{Result, frame};
use openpaper_browser::{
    article_annotation_local, article_annotation_reconcile, article_annotations_request,
    prepare_annotation_pull,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

// Never format note values or an entire projection on a fixture failure.
macro_rules! same {
    ($actual:expr, $expected:expr $(,)?) => {
        assert!(($actual).eq(&($expected)));
    };
}

const TEXT: &str = "🦉one 🦉one";
const TOKEN: &str = "550e8400-e29b-41d4-a716-446655440081";

fn id(n: u32) -> String {
    format!("annotation:550e8400-e29b-41d4-a716-{n:012}")
}

fn live(n: u32, revision: u32, note: &str) -> Value {
    json!({"id":id(n),"revision":revision,"start":0,"end":4,"note":note})
}

fn deleted(n: u32, revision: u32) -> Value {
    json!({"id":id(n),"revision":revision,"start":null,"end":null,"note":null})
}

fn set(n: u32, expected: u32, note: Option<&str>) -> Value {
    json!({"id":id(n),"expected_revision":expected,"start":note.map(|_|0),"end":note.map(|_|4),"note":note})
}

fn add(n: u32, note: &str) -> Value {
    json!({"op":"add","id":id(n),"start":0,"end":4,"note":note})
}

fn edit(n: u32, revision: u32, note: &str) -> Value {
    json!({"op":"edit","id":id(n),"revision":revision,"note":note})
}

fn remove(n: u32, revision: u32) -> Value {
    json!({"op":"remove","id":id(n),"revision":revision})
}

fn sync() -> Value {
    json!({"op":"sync","token":TOKEN})
}

fn resolve(result: &Value, choice: &str) -> Value {
    json!({"op":"resolve","token":TOKEN,"choice":choice,"fresh":id(99),"key":result["conflicts"][0]["key"]})
}

#[derive(Clone)]
struct Replica<'a> {
    text: &'a str,
    binding: String,
    reference: String,
    image: String,
    journal: String,
}

impl<'a> Replica<'a> {
    fn new(text: &'a str, number: u32) -> Result<Self> {
        let (_, operation) = frame("/payload/Mutation")?;
        let identity = &operation["identity"];
        let binding = json!({"local":identity["destination"]["library"],"remote":identity["destination"],
            "device":format!("device:550e8400-e29b-41d4-a716-{number:012}"),
            "incarnation":identity["incarnation"],"epoch":identity["epoch"],"last_sequence":0});
        let reference = json!({"item":"item:550e8400-e29b-41d4-a716-446655440099",
            "generation":2,"digest":BlobId::of(text.as_bytes())});
        let mut replica = Self {
            text,
            binding: binding.to_string(),
            reference: reference.to_string(),
            image: String::new(),
            journal: String::new(),
        };
        replica.local(&json!({"op":"enable","token":TOKEN}))?;
        Ok(replica)
    }

    fn save(&mut self, raw: &str) -> Result<Value> {
        let next: Value = serde_json::from_str(raw)?;
        next["image"]
            .as_str()
            .ok_or("image")?
            .clone_into(&mut self.image);
        next["journal"]
            .as_str()
            .ok_or("journal")?
            .clone_into(&mut self.journal);
        Ok(next)
    }

    fn local(&mut self, action: &Value) -> Result<Value> {
        let raw = article_annotation_local(
            &self.binding,
            &self.reference,
            self.text,
            &self.image,
            &self.journal,
            &action.to_string(),
        )?;
        self.save(&raw)
    }

    fn snapshot(&self, entries: &[Value]) -> Result<String> {
        let mut pull = prepare_annotation_pull(&self.binding, &self.reference, self.text)?;
        let mut chunks = entries.chunks(4).peekable();
        loop {
            let mut page: Value = serde_json::from_slice(&article_annotations_request(
                &self.binding,
                &self.reference,
                self.text,
                &json!({"after":pull.after()}).to_string(),
            )?)?;
            page["entries"] = json!(chunks.next().unwrap_or_default());
            page["more"] = json!(chunks.peek().is_some());
            pull.append(&page.to_string())?;
            if pull.complete() {
                return Ok(pull.finish()?);
            }
        }
    }

    fn run(&self, snapshot: &str, action: &str) -> std::result::Result<String, String> {
        article_annotation_reconcile(
            &self.binding,
            &self.reference,
            self.text,
            &self.image,
            &self.journal,
            snapshot,
            action,
        )
    }

    fn step(&mut self, entries: &[Value], action: &Value) -> Result<Value> {
        let raw = self.run(&self.snapshot(entries)?, &action.to_string())?;
        let result = self.save(&raw)?;
        if !result["assignment"].is_null() {
            article_annotations_request(
                &self.binding,
                &self.reference,
                self.text,
                &result["assignment"].to_string(),
            )?;
        }
        Ok(result)
    }

    fn pull(&mut self, entries: &[Value]) -> Result<Value> {
        self.step(entries, &sync())
    }

    fn tracked(&self) -> Result<Value> {
        let journal: Value = serde_json::from_str(&self.journal)?;
        Ok(journal["tracked"].clone())
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn lost_create_and_edit_acknowledgements_preserve_subsequent_changes() -> Result {
    let mut first = Replica::new(TEXT, 1)?;
    first.local(&add(7, "seed"))?;
    let issued = first.pull(&[])?;
    same!(issued["assignment"], set(7, 0, Some("seed")));
    same!(first.pull(&[])?, issued);
    assert!(!first.journal.contains("seed"));
    first.local(&edit(7, 1, "revised"))?;
    let accepted = [live(7, 5, "seed")];
    let queued = first.pull(&accepted)?;
    same!(queued["assignment"], set(7, 5, Some("revised")));
    assert_eq!(queued["highlights"][0]["revision"], 2);
    same!(first.pull(&accepted)?, queued);
    first.local(&remove(7, 2))?;
    let edited = [live(7, 8, "revised")];
    let removal = first.pull(&edited)?;
    same!(removal["assignment"], set(7, 8, None));
    same!(first.pull(&edited)?, removal);
    let settled = first.pull(&[deleted(7, 9)])?;
    assert!(settled["assignment"].is_null());
    same!(first.tracked()?, json!([]));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn two_replicas_diverge_then_confirm_the_same_note() -> Result {
    let mut a = Replica::new(TEXT, 1)?;
    let mut b = Replica::new(TEXT, 2)?;
    let initial = [live(1, 7, "seed")];
    for replica in [&mut a, &mut b] {
        let imported = replica.pull(&initial)?;
        same!(imported["highlights"][0]["quote"], "🦉one");
        assert_eq!(imported["highlights"][0]["revision"], 1);
        same!(replica.pull(&initial)?, imported);
    }
    a.local(&edit(1, 1, "left"))?;
    b.local(&edit(1, 1, "right"))?;
    same!(a.pull(&initial)?["assignment"], set(1, 7, Some("left")));
    let left = [live(1, 8, "left")];
    let conflict = b.pull(&left)?;
    assert!(conflict["assignment"].is_null());
    same!(conflict["conflicts"][0]["local"], "right");
    same!(conflict["conflicts"][0]["remote"], "left");
    same!(b.pull(&left)?, conflict);
    let choose = resolve(&conflict, "local");
    same!(
        b.step(&left, &choose)?["assignment"],
        set(1, 8, Some("right"))
    );
    let confirmed = [live(1, 9, "right")];
    a.pull(&left)?;
    let a_result = a.pull(&confirmed)?;
    let b_result = b.pull(&confirmed)?;
    assert_eq!(a_result["highlights"][0]["revision"], 3);
    assert_eq!(b_result["highlights"][0]["revision"], 2);
    same!(a_result["highlights"][0]["note"], "right");
    assert!(a.local(&edit(1, 2, "stale")).is_err());
    assert!(a_result["assignment"].is_null() && b_result["assignment"].is_null());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn late_acknowledgement_does_not_undo_a_revert() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    let initial = [live(1, 7, "original")];
    replica.pull(&initial)?;
    replica.local(&edit(1, 1, "attempt"))?;
    replica.pull(&initial)?;
    replica.local(&edit(1, 2, "original"))?;
    assert!(replica.pull(&initial)?["assignment"].is_null());
    let mut other = replica.clone();
    let late = replica.pull(&[live(1, 9, "attempt")])?;
    same!(late["assignment"], set(1, 9, Some("original")));
    assert_eq!(late["highlights"][0]["revision"], 3);
    let conflict = other.pull(&[live(1, 9, "competing")])?;
    same!(conflict["conflicts"][0]["local"], "original");
    same!(conflict["conflicts"][0]["remote"], "competing");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn absent_removed_create_waits_for_proof_before_deleting() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.local(&add(1, "pending"))?;
    replica.pull(&[])?;
    let mut saved = replica.clone();
    replica.local(&remove(1, 1))?;
    let waiting = replica.pull(&[])?;
    assert!(waiting["assignment"].is_null());
    assert_eq!(waiting["waiting"], true);
    same!(replica.pull(&[])?, waiting);
    let mut other = replica.clone();
    let arrived = replica.pull(&[live(1, 7, "pending")])?;
    same!(arrived["assignment"], set(1, 7, None));
    assert_eq!(arrived["waiting"], false);
    let changed = [live(1, 8, "newer")];
    let conflict = other.pull(&changed)?;
    assert!(conflict["conflicts"][0]["local"].is_null());
    same!(conflict["conflicts"][0]["remote"], "newer");
    assert_eq!(conflict["waiting"], false);
    same!(other.pull(&changed)?, conflict);
    let chosen = other.step(&changed, &resolve(&conflict, "remote"))?;
    same!(chosen["highlights"][0]["note"], "newer");
    assert!(chosen["assignment"].is_null());
    let removed = saved.pull(&[deleted(1, 9)])?;
    same!(removed["conflicts"][0]["local"], "pending");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn simultaneous_edits_and_deletions_use_exact_revisions_and_fresh_ids() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.pull(&[live(1, 3, "old")])?;
    let mut other = replica.clone();
    replica.local(&edit(1, 1, ""))?;
    let tombstone = [deleted(1, 4)];
    let conflict = replica.pull(&tombstone)?;
    same!(conflict["conflicts"][0]["local"], "");
    assert!(conflict["conflicts"][0]["remote"].is_null());
    same!(replica.pull(&tombstone)?, conflict);
    let mut drop_local = replica.clone();
    let removed = drop_local.step(&tombstone, &resolve(&conflict, "remote"))?;
    same!(removed["highlights"], json!([]));
    let chosen = replica.step(&tombstone, &resolve(&conflict, "local"))?;
    same!(chosen["assignment"], set(99, 0, Some("")));
    same!(chosen["highlights"][0]["id"], id(99));
    same!(replica.pull(&tombstone)?, chosen);
    other.local(&remove(1, 1))?;
    let competing = [live(1, 5, "remote")];
    let conflict = other.pull(&competing)?;
    assert!(conflict["conflicts"][0]["local"].is_null());
    let chosen = other.step(&competing, &resolve(&conflict, "local"))?;
    same!(chosen["assignment"], set(1, 5, None));
    Ok(())
}

#[path = "article_annotation_reconcile/replacements.rs"]
mod replacements;

#[path = "article_annotation_reconcile/validation.rs"]
mod validation;
