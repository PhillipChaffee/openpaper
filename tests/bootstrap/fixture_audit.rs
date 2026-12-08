//! Reference register and extraction fixture contracts.

use csv::StringRecord;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::{error::Error, fs, path::Path};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn rows(path: &str) -> Result<Vec<StringRecord>> {
    Ok(csv::Reader::from_path(path)?
        .records()
        .collect::<std::result::Result<_, _>>()?)
}

fn parity(rows: &[StringRecord]) -> bool {
    let ids: BTreeSet<_> = rows.iter().filter_map(|row| row.get(0)).collect();
    let expected = (1..=31)
        .map(|n| format!("F{n:02}"))
        .chain((1..=10).map(|n| format!("U{n:02}")));
    rows.len() == 41
        && expected.into_iter().all(|id| ids.contains(id.as_str()))
        && rows.iter().all(|r| {
            r.len() == 7
                && r.iter().all(|field| !field.trim().is_empty())
                && (r[0].starts_with('U') || r[5].starts_with("https://"))
        })
}

fn anchor(record: &Value) -> Option<bool> {
    let blocks = record["blocks"].as_array()?;
    let anchor = &record["anchor"];
    let index = usize::try_from(anchor["block"].as_u64()?).ok()?;
    let text: Vec<_> = blocks.get(index)?.get(1)?.as_str()?.chars().collect();
    let start = usize::try_from(anchor["start"].as_u64()?).ok()?;
    let end = usize::try_from(anchor["end"].as_u64()?).ok()?;
    Some(
        start < end
            && text.get(start..end)?.iter().collect::<String>() == anchor["quote"].as_str()?
            && blocks.iter().all(|b| {
                b.as_array().is_some_and(|v| {
                    v.len() == 2 && v.iter().all(|s| s.as_str().is_some_and(|t| !t.is_empty()))
                })
            }),
    )
}

fn valid_fixture(root: &Path, path: &Path, category: &str, record: &Value) -> Result<bool> {
    let expected_language = if path
        .to_str()
        .is_some_and(|key| key.ends_with("-mixed.html"))
    {
        "en-ar"
    } else {
        "en"
    };
    if path.parent() != Some(Path::new(category))
        || !matches!(category, "html" | "markdown" | "plain" | "pdf" | "scan")
        || record["language"].as_str() != Some(expected_language)
        || anchor(record) != Some(true)
    {
        return Ok(false);
    }
    Ok(
        openpaper_core::ids::BlobId::of(&fs::read(root.join(path))?).to_string()
            == record["sha256"],
    )
}

fn corpus(records: &[Value], rights: &[StringRecord]) -> Result<bool> {
    let root = Path::new("tests/fixtures");
    let mut inventory = BTreeSet::new();
    let mut classes = BTreeMap::new();
    let mut scenarios = BTreeMap::new();
    for record in records {
        let key = record["path"].as_str().ok_or("missing path")?;
        let category = record["category"].as_str().ok_or("missing category")?;
        let path = Path::new(key);
        if !inventory.insert(key) || !valid_fixture(root, path, category, record)? {
            return Ok(false);
        }
        *classes.entry(category).or_insert(0) += 1;
        if category == "html" {
            let scenario = key.strip_suffix(".html").and_then(|s| s.rsplit('-').next());
            *scenarios
                .entry(scenario.ok_or("missing scenario")?)
                .or_insert(0) += 1;
        }
    }
    let counts = BTreeMap::from([
        ("html", 200),
        ("markdown", 20),
        ("plain", 20),
        ("pdf", 40),
        ("scan", 20),
    ]);
    let expected_cases = [
        "article",
        "nested",
        "quotation",
        "sequence",
        "caption",
        "table",
        "hostile",
        "authenticated",
        "repeated",
        "mixed",
    ];
    let rights_paths: BTreeSet<_> = rights.iter().filter_map(|r| r.get(0)).collect();
    let mut files = BTreeSet::new();
    for category in counts.keys() {
        for file in fs::read_dir(root.join(category))? {
            files.insert(file?.path());
        }
    }
    Ok(classes == counts
        && expected_cases
            .iter()
            .all(|case| scenarios.get(case) == Some(&20))
        && files == inventory.iter().map(|p| root.join(p)).collect()
        && rights_paths == inventory
        && rights.len() == records.len()
        && Path::new("LICENSE").is_file()
        && rights.iter().all(|r| {
            r.len() == 5
                && !r[1].trim().is_empty()
                && r.get(2) == Some("MIT")
                && !r[3].trim().is_empty()
                && r.get(4) == Some("LICENSE")
        }))
}

#[test]
fn checks_feature_inventory_and_required_fields() -> Result<()> {
    let rows = rows("docs/verification/parity.csv")?;
    assert!(parity(&rows));
    assert!(!parity(&rows[1..]));
    for field in 1..7 {
        let mut incomplete = rows.clone();
        incomplete[0] = rows[0]
            .iter()
            .enumerate()
            .map(|(i, value)| if i == field { "" } else { value })
            .collect();
        assert!(!parity(&incomplete));
    }
    Ok(())
}

#[test]
fn checks_files_classes_rights_and_quotes() -> Result<()> {
    let manifest: Value = serde_json::from_slice(&fs::read("tests/fixtures/manifest.json")?)?;
    let mut records = Vec::new();
    for file in manifest["files"].as_array().ok_or("missing files")? {
        let mut blocks = Vec::new();
        for id in file[4].as_array().ok_or("missing blocks")? {
            blocks.push(&manifest["blocks"][usize::try_from(id.as_u64().ok_or("block ID")?)?]);
        }
        let a = &manifest["anchors"][usize::try_from(file[5].as_u64().ok_or("anchor ID")?)?];
        records.push(serde_json::json!({"path":file[0],"sha256":file[1],"category":file[2],
            "language":file[3],"blocks":blocks,"anchor":{"block":a[0],"start":a[1],"end":a[2],"quote":a[3]}}));
    }
    let rights = rows("licenses/provenance.csv")?;
    assert!(corpus(&records, &rights)?);
    assert!(!corpus(&records, &rights[1..])?);
    let mut unlicensed = rights.clone();
    unlicensed[0] = rights[0]
        .iter()
        .enumerate()
        .map(|(i, value)| if i == 2 { "" } else { value })
        .collect();
    assert!(!corpus(&records, &unlicensed)?);
    for (field, value) in [
        ("category", "unknown"),
        ("sha256", "0000"),
        ("language", ""),
    ] {
        let mut damaged = records.clone();
        damaged[0][field] = Value::from(value);
        assert!(!corpus(&damaged, &rights)?);
    }
    let mut mislabeled = records.clone();
    let mixed = mislabeled
        .iter_mut()
        .find(|record| record["language"] == "en-ar")
        .ok_or("missing mixed-language fixture")?;
    mixed["language"] = Value::from("en");
    assert!(!corpus(&mislabeled, &rights)?);
    let mut damaged = records;
    damaged[0]["anchor"]["quote"] = Value::from("wrong");
    assert!(!corpus(&damaged, &rights)?);
    Ok(())
}
