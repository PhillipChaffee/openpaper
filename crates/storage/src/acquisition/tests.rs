use super::*;
use openpaper_core::{
    ids::BlobId,
    wire::{CaptureMessageV1, EncodedRequest, WireMessage, WirePayload},
};
use std::{collections::VecDeque, error::Error, net::Ipv4Addr};

const ORIGIN: &str = "https://source.example/article";
fn limits() -> AcquisitionBudget {
    AcquisitionBudget {
        wire_bytes: 4096,
        decoded_bytes: 8192,
        pixels: 512,
        milliseconds: 2000,
        redirects: 2,
    }
}
fn peer() -> IpAddr {
    IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))
}
fn response(mime: &str, body: Vec<u8>) -> Response {
    Response {
        status: 200,
        header_bytes: 0,
        peer: peer(),
        authenticated_host: Some("source.example".into()),
        location: None,
        mime: mime.into(),
        encoding: String::new(),
        body,
    }
}
#[derive(Default)]
struct Fixture {
    replies: VecDeque<Response>,
    requests: Vec<String>,
    resolutions: VecDeque<Vec<IpAddr>>,
    resolve_delay: Duration,
    transfer_delay: Duration,
    resolver_failure: bool,
}
impl Transport for Fixture {
    fn resolve(&mut self, _: &NetworkRef, _: Duration) -> Result<Vec<IpAddr>, StoreError> {
        std::thread::sleep(self.resolve_delay);
        if self.resolver_failure {
            return Err(StoreError::Worker);
        }
        Ok(self.resolutions.pop_front().unwrap_or_else(|| vec![peer()]))
    }
    fn request(
        &mut self,
        target: &PinnedDestination,
        _: Duration,
        _: u64,
    ) -> Result<Response, StoreError> {
        std::thread::sleep(self.transfer_delay);
        self.requests.push(target.reference().as_str().to_owned());
        self.replies.pop_front().ok_or(StoreError::Worker)
    }
}
type ResultTest<T> = Result<T, Box<dyn Error>>;
fn capture(store: &Store) -> ResultTest<(LibraryId, CaptureId)> {
    let raw = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .next()
        .ok_or("frame")?;
    let mut value: serde_json::Value = serde_json::from_str(raw)?;
    let frame = &mut value["payload"]["Capture"]["Begin"];
    frame["kind"] = "UrlRequest".into();
    frame["observed_url"] = ORIGIN.into();
    frame["payload"]["blob"] = BlobId::of(ORIGIN.as_bytes()).to_string().into();
    frame["payload"]["length"] = ORIGIN.len().into();
    let encoded = EncodedRequest::new(serde_json::to_vec(&value)?);
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(encoded.bytes())?.payload
    else {
        return Err("frame".into());
    };
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let source = store.stage_blob(owner, &manifest.payload, ORIGIN.as_bytes())?;
    store.commit_capture(
        owner,
        encoded,
        &[source],
        "item:550e8400-e29b-41d4-a716-446655440000".parse()?,
        None,
    )?;
    Ok((owner, manifest.capture))
}

#[test]
fn retrieves_and_publishes_url_request() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    let mut fixture = Fixture::default();
    fixture
        .replies
        .push_back(response("text/html", b"<p>Acquired text</p>".to_vec()));
    let reader = store.acquire_using(owner, id, limits(), &mut fixture)?;
    assert_eq!(reader.text(), "Acquired text");
    assert_eq!(fixture.requests, [ORIGIN]);
    drop(fixture);
    drop(store);
    assert!(
        Store::open(root.path())?
            .reopen_reader(owner, id, reader.identity())?
            .ready()
    );
    Ok(())
}

fn png_image() -> ResultTest<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, 2, 2);
    encoder.set_color(png::ColorType::Grayscale);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&[0, 80, 180, 255])?;
    writer.finish()?;
    Ok(bytes)
}

fn gzip(bytes: &[u8]) -> ResultTest<Vec<u8>> {
    use std::io::Write;
    let mut compressed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    compressed.write_all(bytes)?;
    Ok(compressed.finish()?)
}

#[test]
fn preserves_redirected_compressed_document_and_verified_image() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    let mut redirect = response("", Vec::new());
    redirect.status = 302;
    redirect.location = Some("/final/article".into());
    let markup=br#"<article><p>Kept text</p><img src="fig.png" alt="diagram"><img src="fig.png" alt="again"><video src="clip"></video></article>"#;
    let mut article = response("text/html", gzip(markup)?);
    article.encoding = "gzip".into();
    let image = png_image()?;
    let mut fixture = Fixture::default();
    let mut missing = response("text/plain", Vec::new());
    missing.status = 404;
    fixture.replies.extend([
        redirect,
        article,
        response("image/png", image.clone()),
        missing,
    ]);
    let revision = store.acquire_using(owner, id, limits(), &mut fixture)?;
    assert_eq!(
        fixture.requests,
        [
            ORIGIN,
            "https://source.example/final/article",
            "https://source.example/final/fig.png",
            "https://source.example/final/clip"
        ]
    );
    drop(store);
    let saved = Store::open(root.path())?.reopen_reader(owner, id, revision.identity())?;
    assert!(saved.ready());
    assert_eq!(saved.resources.len(), 3);
    let mut actual = Vec::new();
    saved
        .resources
        .into_iter()
        .next()
        .ok_or("missing image")?
        .file
        .ok_or("lost image")?
        .read_to_end(&mut actual)?;
    assert_eq!(actual, image);
    Ok(())
}

#[test]
fn rejects_disallowed_hops_and_bounds_actual_read_and_decode() -> ResultTest<()> {
    let url = NetworkRef::parse(ORIGIN).ok_or("URL")?;
    let mut redirect = response("text/html", Vec::new());
    redirect.status = 307;
    redirect.location = Some("https://source.example/new".into());
    let private = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let mut rebinding = Fixture::default();
    rebinding.replies.push_back(redirect);
    rebinding.resolutions.extend([vec![peer()], vec![private]]);
    let mut session = Session {
        transport: &mut rebinding,
        remaining: limits(),
        deadline: Instant::now() + Duration::from_secs(2),
    };
    assert!(session.fetch(&url).is_err());
    assert_eq!(rebinding.requests, [ORIGIN]);
    for (mut reply, budget) in [
        (
            response("text/plain", b"x".to_vec()),
            AcquisitionBudget {
                wire_bytes: 0,
                ..limits()
            },
        ),
        (
            response("text/plain", b"x".to_vec()),
            AcquisitionBudget {
                decoded_bytes: 0,
                ..limits()
            },
        ),
        (
            response("text/plain", gzip(&[0; 1024])?),
            AcquisitionBudget {
                decoded_bytes: 64,
                ..limits()
            },
        ),
        (
            response("text/plain", vec![]),
            AcquisitionBudget {
                milliseconds: 0,
                ..limits()
            },
        ),
    ] {
        if reply.body.len() > 1 {
            reply.encoding = "gzip".into();
        }
        let mut fixture = Fixture::default();
        fixture.replies.push_back(reply);
        let mut session = Session {
            transport: &mut fixture,
            remaining: budget,
            deadline: Instant::now() + Duration::from_millis(budget.milliseconds),
        };
        assert!(session.fetch(&url).is_err());
    }
    Ok(())
}

#[test]
fn persists_login_and_retry_and_rejects_false_peers() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    let mut fixture = Fixture::default();
    for (status, ip, host, outcome) in [
        (
            403,
            peer(),
            "source.example",
            AcquisitionStatus::AwaitingLogin,
        ),
        (
            200,
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            "source.example",
            AcquisitionStatus::Retry,
        ),
        (200, peer(), "different.example", AcquisitionStatus::Retry),
        (302, peer(), "source.example", AcquisitionStatus::Retry),
    ] {
        let mut reply = response("text/html", Vec::new());
        reply.status = status;
        reply.peer = ip;
        reply.authenticated_host = Some(host.into());
        fixture.replies.push_back(reply);
        assert!(
            store
                .acquire_using(owner, id, limits(), &mut fixture)
                .is_err()
        );
        assert_eq!(store.acquisition_status(owner, id)?, outcome);
    }
    assert!(
        store
            .acquire_using(
                owner,
                id,
                AcquisitionBudget {
                    pixels: u64::MAX,
                    ..limits()
                },
                &mut fixture
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn image_decoder_checks_dimensions_and_complete_scanlines() -> ResultTest<()> {
    let mut fixture = Fixture::default();
    let image = png_image()?;
    for (pixels, bytes, valid) in [
        (3, image.as_slice(), false),
        (4, &image[..image.len() / 2], false),
        (4, image.as_slice(), true),
    ] {
        let mut session = Session {
            transport: &mut fixture,
            remaining: AcquisitionBudget { pixels, ..limits() },
            deadline: Instant::now() + Duration::from_secs(1),
        };
        assert_eq!(session.check_png(bytes).is_ok(), valid);
    }
    Ok(())
}

#[test]
fn media_and_decoder_failures_keep_the_original_visible() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    for (mime, url, is_image) in [
        ("application/json", "/image", true),
        ("audio/mpeg", "/movie", false),
        ("video/mp4", "/video", false),
    ] {
        let mut fixture = Fixture::default();
        fixture.replies.push_back(response(mime, vec![1, 2]));
        let url = NetworkRef::parse(&format!("https://source.example{url}")).ok_or("URL")?;
        let mut session = Session {
            transport: &mut fixture,
            remaining: limits(),
            deadline: Instant::now() + Duration::from_secs(1),
        };
        assert_eq!(
            session.preserve(&store, owner, &url, is_image).is_ok(),
            mime == "video/mp4"
        );
    }
    let mut fixture = Fixture::default();
    fixture.replies.push_back(response(
        "text/html",
        "<img src='a'>".repeat(257).into_bytes(),
    ));
    assert!(
        store
            .acquire_using(owner, id, limits(), &mut fixture)
            .is_err()
    );
    let old = Instant::now()
        .checked_sub(Duration::from_millis(1))
        .ok_or("clock range")?;
    assert!(decode(vec![], "gzip", 4096, old).is_err());
    assert!(decode(vec![], "br", 4096, old).is_err());
    assert!(
        decode(
            vec![1, 2],
            "gzip",
            4096,
            Instant::now() + Duration::from_secs(1)
        )
        .is_err()
    );
    let mut redirected = response("", Vec::new());
    redirected.status = 302;
    redirected.location = Some("file:///fixture".into());
    let mut invalid_redirect = Fixture::default();
    invalid_redirect.replies.push_back(redirected);
    assert!(
        store
            .acquire_using(owner, id, limits(), &mut invalid_redirect)
            .is_err()
    );
    Ok(())
}

#[test]
fn bounded_session_stops_on_resolver_transfer_and_redirect_failures() -> ResultTest<()> {
    let mut root = Fixture::default();
    let url = NetworkRef::parse(ORIGIN).ok_or("reference")?;
    for (dns_late, reply_late, resolver_failure) in [
        (true, false, false),
        (false, true, false),
        (false, false, true),
        (false, false, false),
    ] {
        let pause = Duration::from_millis(15);
        let mut fixture = Fixture {
            resolve_delay: if dns_late { pause } else { Duration::ZERO },
            transfer_delay: if reply_late { pause } else { Duration::ZERO },
            resolver_failure,
            ..Fixture::default()
        };
        if reply_late {
            fixture.replies.push_back(response("text/plain", vec![1]));
        }
        let mut session = Session {
            transport: &mut fixture,
            remaining: limits(),
            deadline: Instant::now() + Duration::from_millis(3),
        };
        assert!(session.fetch(&url).is_err());
    }
    for (hops, location) in [(0, Some("/new")), (1, Some("https://[")), (1, None)] {
        let mut redirect = response("", vec![]);
        redirect.status = 308;
        redirect.location = location.map(str::to_owned);
        root.replies.push_back(redirect);
        let mut session = Session {
            transport: &mut root,
            remaining: AcquisitionBudget {
                redirects: hops,
                ..limits()
            },
            deadline: Instant::now() + Duration::from_secs(1),
        };
        assert!(session.fetch(&url).is_err());
    }
    assert_eq!(
        decode(b"identity".to_vec(), "Identity", 8, Instant::now())?,
        b"identity"
    );
    let bad = std::io::Error::other("fixture");
    assert!(bounded_read(BrokenReader(Some(bad)), 10).is_err());
    Ok(())
}

struct BrokenReader(Option<std::io::Error>);
impl Read for BrokenReader {
    fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
        Err(self
            .0
            .take()
            .unwrap_or_else(|| std::io::Error::other("fixture")))
    }
}

#[test]
fn rejects_damaged_image_frames_and_failed_staging() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, capture) = capture(&store)?;
    let still_frame = png_image()?;
    let mut animated = Vec::new();
    let mut encoder = png::Encoder::new(&mut animated, 1, 1);
    encoder.set_animated(1, 0)?;
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&[1])?;
    writer.finish()?;
    let mut fixture = Fixture::default();
    let url = NetworkRef::parse(ORIGIN).ok_or("url")?;
    for bytes in [
        animated,
        still_frame[..still_frame.len() - 5].to_vec(),
        b"bad png".to_vec(),
    ] {
        fixture.replies.push_back(response("image/png", bytes));
        let mut session = Session {
            transport: &mut fixture,
            remaining: limits(),
            deadline: Instant::now() + Duration::from_secs(1),
        };
        assert!(session.preserve(&store, owner, &url, true).is_err());
    }
    fixture
        .replies
        .push_back(response(&"x".repeat(256), Vec::new()));
    assert!(
        store
            .acquire_using(owner, capture, limits(), &mut fixture)
            .is_err()
    );
    let db = rusqlite::Connection::open(root.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TRIGGER failed_status BEFORE INSERT ON acquisition_status BEGIN SELECT raise(ABORT,'not writable'); END;")?;
    assert!(matches!(
        store.acquire_using(owner, capture, limits(), &mut fixture),
        Err(StoreError::Database(_))
    ));
    Ok(())
}

#[test]
fn captured_resources_keep_shape_and_internal_budget_limits() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    let mut fixture = Fixture::default();
    fixture
        .replies
        .push_back(response("text/plain", b"too many headers".to_vec()));
    fixture.replies.front_mut().ok_or("missing")?.header_bytes = u64::MAX;
    assert!(
        store
            .acquire_using(owner, id, limits(), &mut fixture)
            .is_err()
    );
    let overflow = "x".repeat(256);
    assert!(stage(&store, owner, &Source::new(&overflow, vec![], "capture")).is_err());
    let mut invalid_png = png_image()?;
    let len = invalid_png.len();
    invalid_png[len - 1] ^= 255;
    let mut session = Session {
        transport: &mut fixture,
        remaining: limits(),
        deadline: Instant::now() + Duration::from_secs(1),
    };
    assert!(session.check_png(&invalid_png).is_err());
    Ok(())
}

#[test]
fn staging_io_failure_prevents_publication() -> ResultTest<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let (owner, id) = capture(&store)?;
    let bytes = b"source with a damaged destination";
    std::fs::create_dir(root.path().join(BlobId::of(bytes).to_string()))?;
    let mut fixture = Fixture::default();
    fixture
        .replies
        .push_back(response("text/plain", bytes.to_vec()));
    assert!(
        store
            .acquire_using(owner, id, limits(), &mut fixture)
            .is_err()
    );
    let img = png_image()?;
    std::fs::create_dir(root.path().join(BlobId::of(&img).to_string()))?;
    fixture.replies.push_back(response("image/png", img));
    let url = NetworkRef::parse(ORIGIN).ok_or("url")?;
    let mut session = Session {
        transport: &mut fixture,
        remaining: limits(),
        deadline: Instant::now() + Duration::from_secs(1),
    };
    assert!(session.preserve(&store, owner, &url, true).is_err());
    Ok(())
}
