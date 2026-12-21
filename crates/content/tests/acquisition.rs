//! Synthetic DNS, redirects and decompression measurements.
use openpaper_content::{AcquisitionBudget, NetworkRef, pin_destination};
use std::net::{IpAddr, Ipv4Addr};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn mixed_public_and_private_resolution_is_rejected() -> Result<(), &'static str> {
    let public = IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8));
    let private = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let url = NetworkRef::parse("https://reader.example/path").ok_or("url")?;
    assert!(pin_destination(&url, &[public, private]).is_none());
    let hop = pin_destination(&url, &[public]).ok_or("public hop")?;
    assert_eq!(hop.address(), public);
    assert!(hop.accepts_peer(public, Some("reader.example")));
    assert!(!hop.accepts_peer(private, Some("reader.example")));
    assert!(!hop.accepts_peer(public, Some("other.example")));
    assert!(!hop.accepts_peer(public, None));
    assert_eq!(hop.reference(), &url);
    for address in [
        "0.1.2.3",
        "10.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "198.19.0.3",
        "2001:1::1",
        "169.254.0.3",
        "198.18.0.1",
        "192.0.0.5",
        "100.100.1.1",
        "224.0.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "2002::1",
        "2001:db8::1",
        "3fff::1",
    ] {
        let ip = address.parse().map_err(|_| "ip")?;
        assert!(hop.redirect("/next", &[ip]).is_none(), "{address}");
    }
    assert!(
        hop.redirect("https://u:p@reader.example", &[public])
            .is_none()
    );
    assert!(hop.redirect("file:///bad", &[public]).is_none());
    assert!(hop.redirect("https://127.0.0.1", &[public]).is_none());
    assert!(hop.redirect("/rebind", &[]).is_none());
    assert!(hop.redirect("/new", &[public]).is_some());
    for permitted in [
        "100.63.255.255",
        "100.128.0.1",
        "198.20.0.1",
        "192.0.1.1",
        "192.88.98.1",
        "192.1.2.3",
        "2001:4860::1",
        "3fff:1000::1",
    ] {
        let ip = permitted.parse().map_err(|_| "public ip")?;
        assert!(hop.redirect("/allowed", &[ip]).is_some(), "{permitted}");
    }
    let plain = hop
        .redirect("http://8.8.8.8/path", &[public])
        .ok_or("numeric host")?;
    assert!(plain.accepts_peer(public, None));
    assert!(
        plain
            .redirect("https://[2001:4860::1]", &[public])
            .is_none()
    );
    let ipv6 = "2606:4700:4700::1111".parse().map_err(|_| "ipv6")?;
    assert!(
        hop.redirect("https://[2606:4700:4700::1111]/", &[ipv6])
            .is_some()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_each_exhausted_acquisition_budget() {
    let cap = AcquisitionBudget {
        wire_bytes: 32,
        decoded_bytes: 128,
        pixels: 400,
        milliseconds: 1000,
        redirects: 4,
    };
    assert!(cap.permits(cap));
    for exceeded in [
        AcquisitionBudget {
            wire_bytes: 33,
            ..cap
        },
        AcquisitionBudget {
            decoded_bytes: 129,
            ..cap
        },
        AcquisitionBudget {
            pixels: u64::MAX,
            ..cap
        },
        AcquisitionBudget {
            milliseconds: 1001,
            ..cap
        },
        AcquisitionBudget {
            redirects: 5,
            ..cap
        },
    ] {
        assert!(!cap.permits(exceeded));
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn default_budget_enforces_decompression_and_redirect_limits() {
    let budget = AcquisitionBudget::default();
    let at_limit = AcquisitionBudget {
        wire_bytes: 8 * 1024 * 1024,
        decoded_bytes: 16 * 1024 * 1024,
        pixels: 4_000_000,
        milliseconds: 15_000,
        redirects: 4,
    };
    assert!(budget.permits(at_limit));
    assert!(!budget.permits(AcquisitionBudget {
        decoded_bytes: at_limit.decoded_bytes + 1,
        ..at_limit
    }));
    assert!(!budget.permits(AcquisitionBudget {
        redirects: at_limit.redirects + 1,
        ..at_limit
    }));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preserved_resources_and_validated_references() -> Result<(), &'static str> {
    use openpaper_content::{
        Policy, PreparedRevision, Publication, Reference, Source, prepare, publish,
    };
    use openpaper_core::document::ReaderRevision;
    struct Memory;
    impl Publication for Memory {
        type Error = &'static str;
        fn commit(self, prepared: &PreparedRevision) -> Result<ReaderRevision, Self::Error> {
            Ok(prepared.reader().clone())
        }
    }
    let mut original = Source::new("text/plain", b"caption".to_vec(), "captured");
    let video = NetworkRef::parse("https://video.example/watch").ok_or("video")?;
    original.reference = Some(Reference::Video(video.clone()));
    let prepared = prepare(original, Policy::default());
    assert_eq!(prepared.preservation_requests(), [&video]);
    assert_eq!(&publish(&prepared, Memory)?, prepared.reader());
    assert!(serde_json::from_str::<NetworkRef>(r#""file:///invalid""#).is_err());
    assert_eq!(
        serde_json::from_str::<NetworkRef>(r#""https://video.example/watch""#)
            .map_err(|_| "decode")?,
        video
    );
    Ok(())
}
