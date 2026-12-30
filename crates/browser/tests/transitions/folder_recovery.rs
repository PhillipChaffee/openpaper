//! Recover only an independently receipted browser folder creation.
use super::{Result, frame};
use openpaper_browser::{PreparedEdit, VerifiedFolder, prepare_edit, verify_folder_retry};
use serde_json::{Value, json};

const FOLDER: &str = "folder:550e8400-e29b-41d4-a716-446655440000";

struct Fixture {
    first: PreparedEdit,
    later: PreparedEdit,
    operation: String,
}

impl Fixture {
    fn new(command: &Value) -> Result<Self> {
        let (_, envelope) = frame("/payload/Mutation")?;
        let mut id = envelope["identity"].clone();
        let library = id["destination"]["library"].clone();
        let binding = json!({"local":library,"remote":id["destination"],"epoch":id["epoch"],
            "incarnation":id["incarnation"],"device":id["device"],"last_sequence":0});
        let operation = id["operation"]
            .as_str()
            .ok_or("missing operation")?
            .to_owned();
        let first = prepare_edit(
            &json!([library, binding, command, id]).to_string(),
            0,
            &[],
            0,
            &[],
        )?;
        let next: Value = serde_json::from_str(&first.binding)?;
        id["sequence"] = json!(2);
        id["operation"] = json!("operation:550e8400-e29b-41d4-a716-000000000099");
        let command = json!({"command":"CreateFolder","folder":"folder:550e8400-e29b-41d4-a716-000000000088"});
        let later = prepare_edit(
            &json!([library, next, command, id]).to_string(),
            1,
            &first.state,
            0,
            &[],
        )?;
        Ok(Self {
            first,
            later,
            operation,
        })
    }

    fn verify(&self, current: &PreparedEdit, raw: &[u8]) -> Result<VerifiedFolder> {
        Ok(verify_folder_retry(
            &current.binding,
            &self.operation,
            current.revision,
            &current.state,
            self.first.revision,
            &self.first.receipt,
            raw,
        )?)
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn folder_reply_is_bound_to_exact_receipted_request_even_after_a_later_edit() -> Result {
    let f = Fixture::new(&json!({"command":"CreateFolder","folder":FOLDER}))?;
    let raw = f.first.request.as_deref().ok_or("missing request")?;
    let frame: Value = serde_json::from_slice(raw)?;
    let hash = &frame["payload"]["Mutation"]["payload_hash"];
    for current in [&f.first, &f.later] {
        let verified = f.verify(current, raw)?;
        assert_eq!(verified.sequence, 1);
        assert_eq!(verified.folder, FOLDER);
        for terminal in ["Accepted", "NoOp"] {
            let reply = json!({"operation":f.operation,"payload_hash":hash,"result":terminal});
            assert_eq!(verified.outcome(&serde_json::to_vec(&reply)?)?, terminal);
        }
        for (field, value) in [
            (
                "operation",
                json!("operation:550e8400-e29b-41d4-a716-000000000099"),
            ),
            ("payload_hash", json!("0".repeat(64))),
            ("result", json!({"PermanentRejection":"InvalidState"})),
            ("result", json!({"PermanentRejection":"Deleted"})),
        ] {
            let mut reply =
                json!({"operation":f.operation,"payload_hash":hash,"result":"Accepted"});
            reply[field] = value;
            assert!(verified.outcome(&serde_json::to_vec(&reply)?).is_err());
        }
        assert!(verified.outcome(&[b' '; 4097]).is_err());
        assert!(verified.outcome(br#"{"status":409}"#).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn folder_retry_rejects_stale_scope_key_image_receipt_and_altered_bytes() -> Result {
    let f = Fixture::new(&json!({"command":"CreateFolder","folder":FOLDER}))?;
    let raw = f.first.request.as_deref().ok_or("missing request")?;
    let verify = |binding: &str,
                  key: &str,
                  revision: u64,
                  state: &[u8],
                  receipt_revision: u64,
                  receipt: &[u8]| {
        verify_folder_retry(
            binding,
            key,
            revision,
            state,
            receipt_revision,
            receipt,
            raw,
        )
    };
    let current = &f.later;
    for (binding, state, receipt) in [
        (
            " ".repeat(4097),
            current.state.as_slice(),
            f.first.receipt.as_slice(),
        ),
        (current.binding.clone(), &[], f.first.receipt.as_slice()),
        (current.binding.clone(), current.state.as_slice(), &[]),
    ] {
        assert!(verify(&binding, &f.operation, 2, state, 1, receipt).is_err());
    }
    assert!(
        verify(
            &current.binding,
            &f.operation,
            2,
            &current.state,
            2,
            &f.first.receipt
        )
        .is_err()
    );
    assert!(
        verify(
            &current.binding,
            &f.operation,
            2,
            &current.state,
            1,
            &current.receipt
        )
        .is_err()
    );
    assert!(
        verify(
            &f.first.binding,
            &f.operation,
            2,
            &current.state,
            1,
            &f.first.receipt
        )
        .is_err()
    );
    assert!(
        verify(
            &current.binding,
            &f.operation,
            1,
            &current.state,
            1,
            &f.first.receipt
        )
        .is_err()
    );
    assert!(
        verify(
            &current.binding,
            "operation:550e8400-e29b-41d4-a716-000000000099",
            2,
            &current.state,
            1,
            &f.first.receipt
        )
        .is_err()
    );
    let mut modified = raw.to_vec();
    modified.push(b' ');
    assert!(f.verify(current, &modified).is_err());
    let other =
        Fixture::new(&json!({"command":"Add","item":"item:550e8400-e29b-41d4-a716-446655440000"}))?;
    assert!(
        other
            .verify(
                &other.first,
                other.first.request.as_deref().ok_or("request")?
            )
            .is_err()
    );
    Ok(())
}
