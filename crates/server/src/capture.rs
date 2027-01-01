//! Authenticated delivery of a single verified plaintext source.
use crate::{Failure, Reply, Request, Result, api, auth, ok, protocol};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use openpaper_core::{
    ids::{BlobId, PayloadHash},
    wire::{
        AcquisitionKind, AttachmentStatus, CaptureEnvelopeV1, CaptureMessageV1, CaptureReceiptV1,
        Destination, WireMessage, WirePayload,
    },
};
use rusqlite::{Connection, OptionalExtension as _, TransactionBehavior, params};
use serde_json::json;

/// Commits an authenticated plaintext capture or returns its original V1 receipt.
///
/// The caller supplies POST request metadata, the expected server epoch, the
/// exact V1 Begin frame and its sole required blob. The saved item must fit
/// the existing metadata limit. HTTP callers use the JSON envelope at POST /v1/captures.
/// Reusing a capture ID with different Begin bytes or epoch returns conflict.
/// Replaying after an item deletion never recreates the item.
pub fn receive_plaintext(
    db: &mut Connection,
    request: &Request<'_>,
    epoch: &str,
    begin: &[u8],
    body: &[u8],
) -> Reply {
    let result = (|| {
        crate::admit(db, request.peer, request.path)?;
        if request.version != "1" || request.schema != "1" {
            return Err(Failure(426));
        }
        if request.method != "POST" || request.path != "/v1/captures" || !request.body.is_null() {
            return Err(Failure(400));
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = crate::current_time()?;
        let principal = auth::authenticate(&tx, request, now)?;
        principal.require("write")?;
        let reply = publish(
            &tx,
            request,
            &principal,
            now,
            None,
            Delivery { epoch, begin, body },
        )?;
        tx.commit()?;
        Ok(reply)
    })();
    result.unwrap_or_else(Failure::reply)
}

struct Delivery<'a> {
    epoch: &'a str,
    begin: &'a [u8],
    body: &'a [u8],
}

impl Request<'_> {
    pub(crate) fn publish_capture(
        &self,
        db: &Connection,
        principal: &auth::Principal,
        now: i64,
        incarnation: Option<&str>,
    ) -> Result<Reply> {
        principal.require("write")?;
        let fields = self.body.as_object().ok_or(Failure(400))?;
        match self.path {
            "/v1/captures" if fields.len() == 3 => {}
            "/v2/captures" if fields.len() == 4 && self.body["filing"] == "archive" => {}
            _ => return Err(Failure(400)),
        }
        let epoch = crate::field(&self.body, "epoch")?;
        let begin = self.body["frame"].as_str().ok_or(Failure(400))?.as_bytes();
        let encoded = self.body["data"].as_str().ok_or(Failure(400))?;
        if begin.len() > WireMessage::MAX_BYTES
            || encoded.len() > crate::http::METADATA_BYTES.div_ceil(3) * 4
        {
            return Err(Failure(413));
        }
        let body = STANDARD.decode(encoded).map_err(|_| Failure(400))?;
        publish(
            db,
            self,
            principal,
            now,
            incarnation,
            Delivery {
                epoch,
                begin,
                body: &body,
            },
        )
    }
}

fn publish(
    tx: &Connection,
    request: &Request<'_>,
    principal: &auth::Principal,
    now: i64,
    incarnation: Option<&str>,
    Delivery { epoch, begin, body }: Delivery<'_>,
) -> Result<Reply> {
    let manifest = validate(tx, principal, epoch, begin)?;
    let text = verify_body(&manifest, body)?;
    let mut receipt = CaptureReceiptV1 {
        version: manifest.version,
        capture: manifest.capture,
        destination: manifest.destination.clone(),
        payload_hash: PayloadHash::of(begin),
        item: crate::identifier("item")
            .parse()
            .map_err(|_| Failure(500))?,
    };
    let archive = request.path == "/v2/captures";
    // Older servers compare the entire digest against the bare Begin hash.
    let key = if archive {
        format!("archive:v1:{}", receipt.payload_hash)
    } else {
        receipt.payload_hash.to_string()
    };
    if let Some(item) = replay(tx, &principal.owner, epoch, &receipt, &key)? {
        receipt.item = item.parse().map_err(|_| Failure(500))?;
    } else {
        let item = receipt.item.to_string();
        let put = Request {
            method: "PUT",
            body: json!({"id": item, "text": text, "title": manifest.title, "url": manifest.observed_url}),
            ..*request
        };
        if put.body.to_string().len() > crate::http::METADATA_BYTES {
            return Err(Failure(413));
        }
        let reply = api::write_resource(tx, &put, principal, now, incarnation, "items", &item)?;
        if reply.status != 200 {
            return Ok(reply);
        }
        if archive {
            let Destination::Connected(remote) = &receipt.destination else {
                return Err(Failure(400));
            };
            crate::projection::archive(tx, &principal.owner, epoch, remote.library, receipt.item)?;
        }
        tx.execute(
            "INSERT INTO capture_receipts(owner,capture,epoch,digest,item) VALUES (?1,?2,?3,?4,?5)",
            params![
                principal.owner,
                receipt.capture.to_string(),
                epoch,
                key,
                item
            ],
        )?;
        protocol::account_capacity(tx, &principal.owner)?;
    }
    let frame = WireMessage {
        version: manifest.version,
        payload: WirePayload::Receipt(receipt),
    };
    let receipt = serde_json::to_value(frame).map_err(|_| Failure(500))?;
    Ok(ok(if archive {
        json!({"filing":"archive","receipt":receipt})
    } else {
        receipt
    }))
}

fn validate(
    db: &Connection,
    p: &auth::Principal,
    epoch: &str,
    begin: &[u8],
) -> Result<CaptureEnvelopeV1> {
    let frame = WireMessage::decode(begin).map_err(|_| Failure(400))?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) = frame.payload else {
        return Err(Failure(400));
    };
    let Destination::Connected(remote) = &manifest.destination else {
        return Err(Failure(400));
    };
    let (server, current, library) = protocol::identity(db, p)?;
    if remote.server.to_string() != server
        || remote.account.to_string() != p.owner
        || remote.library.to_string() != library
    {
        return Err(Failure(403));
    }
    if current != epoch {
        return Err(Failure(409));
    }
    Ok(manifest)
}

fn verify_body<'a>(manifest: &CaptureEnvelopeV1, body: &'a [u8]) -> Result<&'a str> {
    let payload = &manifest.payload;
    if !matches!(
        manifest.kind,
        AcquisitionKind::BrowserSnapshot | AcquisitionKind::PlainText
    ) || payload.mime.as_ref() != "text/plain"
        || payload.status != AttachmentStatus::Required
        || !manifest.attachments.as_ref().is_empty()
        || !manifest.selections.as_ref().is_empty()
    {
        return Err(Failure(415));
    }
    if body.len() > crate::http::METADATA_BYTES {
        return Err(Failure(413));
    }
    if usize::try_from(payload.length) != Ok(body.len()) || payload.blob != BlobId::of(body) {
        return Err(Failure(422));
    }
    std::str::from_utf8(body).map_err(|_| Failure(422))
}

fn replay(
    db: &Connection,
    owner: &str,
    epoch: &str,
    receipt: &CaptureReceiptV1,
    key: &str,
) -> Result<Option<String>> {
    let saved = db
        .query_row(
            "SELECT epoch,digest,item FROM capture_receipts WHERE owner=?1 AND capture=?2",
            params![owner, receipt.capture.to_string()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((previous, digest, item)) = saved else {
        return Ok(None);
    };
    if previous != epoch || digest != key {
        return Err(Failure(409));
    }
    Ok(Some(item))
}
