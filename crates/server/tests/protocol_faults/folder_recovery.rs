//! A queued browser folder uses the V1 mutation route and contributes typed V2 events.
use super::*;

#[test]
fn folder_retry_and_satisfied_create_match_the_resource_feed() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mut frame = frames[1].clone();
    let mutation = &mut frame["payload"]["Mutation"];
    assert_eq!(mutation["command"]["command"], "CreateFolder");
    mutation["identity"]["sequence"] = json!(1);
    let accepted = send(&mut db, "/v1/mutations", &frame);
    assert_eq!(accepted.status, 200);
    assert_eq!(accepted.body["result"], "Accepted");
    let replay = send(&mut db, "/v1/mutations", &frame);
    assert_eq!(replay.status, 200);
    assert_eq!(replay.body, accepted.body);
    let operation = "operation:550e8400-e29b-41d4-a716-000000000077";
    frame["payload"]["Mutation"]["identity"]["operation"] = json!(operation);
    let conflict = send(&mut db, "/v1/mutations", &frame);
    assert_eq!(conflict.status, 409);
    assert_eq!(conflict.body["error"], "changed_payload");
    frame["payload"]["Mutation"]["identity"]["sequence"] = json!(2);
    let noop = send(&mut db, "/v1/mutations", &frame);
    assert_eq!(noop.status, 200);
    assert_eq!(
        noop.body,
        json!({"operation":operation,
        "payload_hash":frame["payload"]["Mutation"]["payload_hash"],"result":"NoOp"})
    );
    let pull = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":format!("incarnation:{ID}")}),
    );
    assert_eq!(pull.status, 200);
    let events = pull.body["events"].as_array().ok_or("missing events")?;
    assert_eq!(events.len(), 2);
    for (event, position, effect, outcome) in [
        (
            &events[0],
            1,
            &frame["payload"]["Mutation"]["command"],
            &accepted.body,
        ),
        (&events[1], 2, &Value::Null, &noop.body),
    ] {
        assert_eq!(
            *event,
            json!({"position":position,"action":"typed","record":{
            "position":position,"effect":effect,"versions":[],"outcome":outcome}})
        );
    }
    Ok(())
}
