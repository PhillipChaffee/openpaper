//! Names must match the exact requested owner, epoch and ordered folder set.
use super::{Result, fixture};
use openpaper_browser::{folder_names_request, verify_folder_names_reply};
use serde_json::{Value, json};

const FIRST: &str = "folder:550e8400-e29b-41d4-a716-446655440099";
const SECOND: &str = "folder:550e8400-e29b-41d4-a716-446655440001";

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignment_and_lookup_use_service_json_and_only_return_verified_rows() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let id = json!([FIRST]).to_string();
    let label = r#"Résumé: "\\": 雪"#;
    let assignment = || Some(label.to_owned());
    let expected = json!({"destination":binding["remote"],"epoch":binding["epoch"],"folder":FIRST,"name":label});
    let request = folder_names_request(&scope, &id, assignment())?;
    assert_eq!(serde_json::from_slice::<Value>(&request)?, expected);
    let first = json!({"folder":FIRST,"name":label});
    let checked = verify_folder_names_reply(
        &scope,
        &id,
        assignment(),
        &serde_json::to_vec_pretty(&expected)?,
    )?;
    assert_eq!(serde_json::from_str::<Value>(&checked)?, json!([first]));
    let ids = json!([FIRST, SECOND]).to_string();
    let request = folder_names_request(&scope, &ids, None)?;
    assert_eq!(
        serde_json::from_slice::<Value>(&request)?,
        json!({"destination":binding["remote"],"epoch":binding["epoch"],"folders":[FIRST,SECOND]})
    );
    let rows = json!([first,{"folder":SECOND,"name":null}]);
    let mut reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":rows});
    let checked = verify_folder_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?)?;
    assert_eq!(serde_json::from_str::<Value>(&checked)?, rows);
    for key in ["account", "server", "library"] {
        let mut wrong = reply.clone();
        wrong["destination"][key] = Value::Null;
        assert!(
            verify_folder_names_reply(&scope, &ids, None, &serde_json::to_vec(&wrong)?).is_err()
        );
    }
    reply["epoch"] = Value::Null;
    assert!(verify_folder_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?).is_err());
    for (field, value) in [
        ("name", json!("Other")),
        ("name", Value::Null),
        ("folder", json!(SECOND)),
        ("extra", json!(true)),
    ] {
        let mut wrong = expected.clone();
        wrong[field] = value;
        assert!(
            verify_folder_names_reply(&scope, &id, assignment(), &serde_json::to_vec(&wrong)?)
                .is_err()
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_ambiguous_and_incomplete_lookup_results_fail_closed() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let ids = json!([FIRST, SECOND]).to_string();
    let first = json!({"folder":FIRST,"name":null});
    let second = json!({"folder":SECOND,"name":"OK"});
    for rows in [
        json!([second, first]),
        json!([first, first]),
        json!([first]),
        json!([first, second, first]),
        json!([{"folder":FIRST},second]),
        json!([{"folder":FIRST,"name":true},second]),
        json!([{"folder":FIRST,"name":null,"extra":null},second]),
    ] {
        let reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":rows});
        assert!(
            verify_folder_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?).is_err()
        );
    }
    let reply =
        json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":[first,second]})
            .to_string();
    for raw in [
        reply.replace("\"name\":null", "\"name\":\"other\",\"name\":null"),
        reply.replace("\"names\":", "\"names\":[],\"names\":"),
        reply.replace("\"server\":", "\"server\":null,\"server\":"),
        "{".to_owned(),
        " ".repeat(128 * 1024 + 1),
    ] {
        assert!(verify_folder_names_reply(&scope, &ids, None, raw.as_bytes()).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selections_and_name_lengths_match_service_bounds() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let id = json!([FIRST]).to_string();
    for folders in [
        json!([]),
        json!([FIRST, FIRST]),
        json!([123]),
        json!(["item:550e8400-e29b-41d4-a716-446655440099"]),
        json!(vec![FIRST; 65]),
    ] {
        assert!(folder_names_request(&scope, &folders.to_string(), None).is_err());
    }
    let maximum: Vec<_> = (0..64)
        .map(|i| format!("folder:550e8400-e29b-41d4-a716-{i:012x}"))
        .collect();
    assert!(folder_names_request(&scope, &json!(maximum).to_string(), None).is_ok());
    assert!(
        folder_names_request(
            &scope,
            &json!([FIRST, SECOND]).to_string(),
            Some("OK".into())
        )
        .is_err()
    );
    assert!(folder_names_request("{}", &id, None).is_err());
    assert!(folder_names_request(&" ".repeat(4097), &id, None).is_err());
    assert!(folder_names_request(&scope, &" ".repeat(32 * 1024 + 1), None).is_err());
    assert!(folder_names_request(&scope, &id, Some("é".repeat(64))).is_ok());
    for label in [
        String::new(),
        "é".repeat(65),
        " pad".into(),
        "pad ".into(),
        "line\nbreak".into(),
        "x\u{7f}y".into(),
    ] {
        assert!(folder_names_request(&scope, &id, Some(label.clone())).is_err());
        let reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":[{"folder":FIRST,"name":label}]});
        assert!(
            verify_folder_names_reply(&scope, &id, None, &serde_json::to_vec(&reply)?).is_err()
        );
    }
    Ok(())
}
