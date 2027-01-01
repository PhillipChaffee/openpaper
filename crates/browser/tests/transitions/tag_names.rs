//! Names must match the exact requested owner, epoch and ordered tag set.
use super::{Result, fixture};
use openpaper_browser::{tag_names_request, verify_tag_names_reply};
use serde_json::{Value, json};

const FIRST: &str = "tag:550e8400-e29b-41d4-a716-446655440099";
const SECOND: &str = "tag:550e8400-e29b-41d4-a716-446655440001";

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignment_and_lookup_use_service_json_and_only_return_verified_rows() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let id = json!([FIRST]).to_string();
    let label = r#"Résumé: "\\": 雪"#;
    let assignment = || Some(label.to_owned());
    let expected =
        json!({"destination":binding["remote"],"epoch":binding["epoch"],"tag":FIRST,"name":label});
    let request = tag_names_request(&scope, &id, assignment())?;
    assert_eq!(serde_json::from_slice::<Value>(&request)?, expected);
    let first = json!({"tag":FIRST,"name":label});
    let checked = verify_tag_names_reply(
        &scope,
        &id,
        assignment(),
        &serde_json::to_vec_pretty(&expected)?,
    )?;
    assert_eq!(serde_json::from_str::<Value>(&checked)?, json!([first]));
    let ids = json!([FIRST, SECOND]).to_string();
    let request = tag_names_request(&scope, &ids, None)?;
    assert_eq!(
        serde_json::from_slice::<Value>(&request)?,
        json!({"destination":binding["remote"],"epoch":binding["epoch"],"tags":[FIRST,SECOND]})
    );
    let rows = json!([first,{"tag":SECOND,"name":null}]);
    let mut reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":rows});
    let checked = verify_tag_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?)?;
    assert_eq!(serde_json::from_str::<Value>(&checked)?, rows);
    for key in ["account", "server", "library"] {
        let mut wrong = reply.clone();
        wrong["destination"][key] = json!(format!("{key}:22222222-2222-4222-8222-222222222222"));
        assert!(verify_tag_names_reply(&scope, &ids, None, &serde_json::to_vec(&wrong)?).is_err());
    }
    reply["epoch"] = json!("incarnation:22222222-2222-4222-8222-222222222222");
    assert!(verify_tag_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?).is_err());
    for (field, value) in [
        ("name", json!("Other")),
        ("name", Value::Null),
        ("tag", json!(SECOND)),
        ("extra", json!(true)),
    ] {
        let mut wrong = expected.clone();
        wrong[field] = value;
        assert!(
            verify_tag_names_reply(&scope, &id, assignment(), &serde_json::to_vec(&wrong)?)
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
    let first = json!({"tag":FIRST,"name":null});
    let second = json!({"tag":SECOND,"name":"OK"});
    for rows in [
        json!([second, first]),
        json!([first, first]),
        json!([first,{"folder":SECOND,"name":null}]),
        json!([first,{"tag":"tag:550e8400-e29b-41d4-a716-446655440002","name":null}]),
        json!([first]),
        json!([first, second, first]),
        json!([{"tag":FIRST},second]),
        json!([{"tag":FIRST,"name":true},second]),
        json!([{"tag":FIRST,"name":null,"extra":null},second]),
    ] {
        let reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":rows});
        assert!(verify_tag_names_reply(&scope, &ids, None, &serde_json::to_vec(&reply)?).is_err());
    }
    let reply =
        json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":[first,second]})
            .to_string();
    for raw in [
        reply.replace("\"name\":null", "\"name\":\"other\",\"name\":null"),
        reply.replace("\"names\":", "\"foreign\":true,\"names\":"),
        reply.replace("\"names\":", "\"names\":[],\"names\":"),
        reply.replace("\"server\":", "\"server\":null,\"server\":"),
        "{".to_owned(),
        " ".repeat(128 * 1024 + 1 - reply.len()) + &reply,
    ] {
        assert!(verify_tag_names_reply(&scope, &ids, None, raw.as_bytes()).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selections_and_name_lengths_match_service_bounds() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let id = json!([FIRST]).to_string();
    for tags in [
        json!([]),
        json!([FIRST, FIRST]),
        json!([123]),
        json!(["item:550e8400-e29b-41d4-a716-446655440099"]),
        json!(["folder:550e8400-e29b-41d4-a716-446655440099"]),
        json!([FIRST.replace("e8400", "E8400")]),
    ] {
        assert!(tag_names_request(&scope, &tags.to_string(), None).is_err());
    }
    let maximum: Vec<_> = (0..64)
        .map(|i| format!("tag:550e8400-e29b-41d4-a716-{i:012x}"))
        .collect();
    assert!(tag_names_request(&scope, &json!(maximum).to_string(), None).is_ok());
    let mut excessive = maximum;
    excessive.push(FIRST.to_owned());
    assert!(tag_names_request(&scope, &json!(excessive).to_string(), None).is_err());
    assert!(
        tag_names_request(
            &scope,
            &json!([FIRST, SECOND]).to_string(),
            Some("OK".into())
        )
        .is_err()
    );
    assert!(tag_names_request("{}", &id, None).is_err());
    assert!(tag_names_request(&format!("{scope:>4097}"), &id, None).is_err());
    assert!(
        tag_names_request(
            &scope,
            &format!("{id:>width$}", width = 32 * 1024 + 1),
            None
        )
        .is_err()
    );
    assert!(tag_names_request(&scope, &id, Some("é".repeat(64))).is_ok());
    for label in [
        String::new(),
        format!("{}x", "é".repeat(64)),
        " pad".into(),
        "pad ".into(),
        "line\nbreak".into(),
        "x\u{7f}y".into(),
    ] {
        assert!(tag_names_request(&scope, &id, Some(label.clone())).is_err());
        let reply = json!({"destination":binding["remote"],"epoch":binding["epoch"],"names":[{"tag":FIRST,"name":label}]});
        assert!(verify_tag_names_reply(&scope, &id, None, &serde_json::to_vec(&reply)?).is_err());
    }
    Ok(())
}
