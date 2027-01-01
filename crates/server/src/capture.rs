//! Authenticated delivery of a single verified plaintext source.
use crate::{Failure, Reply, Request, Result, api, auth, ok, protocol};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use openpaper_core::{
    ids::{BlobId, FolderId, PayloadHash, TagId},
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
            &Delivery {
                epoch,
                begin,
                body,
                filing: Filing::Inbox,
            },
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
    filing: Filing,
}

enum Filing {
    Inbox,
    TaggedInbox(Vec<TagId>),
    Archive,
    Folder(FolderId),
}

impl Filing {
    fn parse(request: &Request<'_>) -> Result<Self> {
        let body = &request.body;
        let count = body.as_object().ok_or(Failure(400))?.len();
        match (request.path, count, body["filing"].as_str()) {
            ("/v1/captures", 3, None) => Ok(Self::Inbox),
            ("/v2/captures", 5, Some("inbox")) => {
                let tags = body["tags"]
                    .as_array()
                    .filter(|values| (1..=crate::COLLECTION_BATCH_LIMIT).contains(&values.len()))
                    .ok_or(Failure(400))?;
                let mut ids = Vec::with_capacity(tags.len());
                for value in tags {
                    let id = value
                        .as_str()
                        .ok_or(Failure(400))?
                        .parse::<TagId>()
                        .map_err(|_| Failure(400))?;
                    if ids.last().is_some_and(|previous| *previous >= id) {
                        return Err(Failure(400));
                    }
                    ids.push(id);
                }
                Ok(Self::TaggedInbox(ids))
            }
            ("/v2/captures", 4, Some("archive")) => Ok(Self::Archive),
            ("/v2/captures", 5, Some("folder")) => {
                let value = crate::field(body, "folder")?;
                Ok(Self::Folder(value.parse().map_err(|_| Failure(400))?))
            }
            _ => Err(Failure(400)),
        }
    }

    // Older servers compare the entire digest against the bare Begin hash.
    fn key(&self, hash: PayloadHash) -> String {
        match self {
            Self::Inbox => hash.to_string(),
            Self::TaggedInbox(tags) => {
                let ids = tags
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(",");
                format!("inbox-tags:v1:{ids}:{hash}")
            }
            Self::Archive => format!("archive:v1:{hash}"),
            Self::Folder(folder) => format!("folder:v1:{folder}:{hash}"),
        }
    }

    fn apply(
        &self,
        tx: &Connection,
        owner: &str,
        epoch: &str,
        receipt: &CaptureReceiptV1,
    ) -> Result<()> {
        let Destination::Connected(remote) = &receipt.destination else {
            return Err(Failure(400));
        };
        let library = remote.library;
        let item = receipt.item;
        match self {
            Self::Inbox | Self::TaggedInbox(_) => Ok(()),
            Self::Archive => crate::projection::archive(tx, owner, epoch, library, item),
            Self::Folder(folder) => {
                crate::projection::move_to_folder(tx, owner, epoch, library, item, *folder)
            }
        }
    }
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
        let filing = Filing::parse(self)?;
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
            &Delivery {
                epoch,
                begin,
                body: &body,
                filing,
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
    delivery: &Delivery<'_>,
) -> Result<Reply> {
    let Delivery {
        epoch,
        begin,
        body,
        ref filing,
    } = *delivery;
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
    let key = filing.key(receipt.payload_hash);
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
        let tags = match filing {
            Filing::TaggedInbox(tags) => tags.as_slice(),
            _ => &[],
        };
        let reply = api::write_resource(
            tx,
            &put,
            principal,
            now,
            incarnation,
            ("items", &item),
            tags,
        )?;
        if reply.status != 200 {
            return Ok(reply);
        }
        filing.apply(tx, &principal.owner, epoch, &receipt)?;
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
    Ok(ok(match filing {
        Filing::Inbox => receipt,
        Filing::TaggedInbox(tags) => json!({"filing":"inbox","tags":tags,"receipt":receipt}),
        Filing::Archive => json!({"filing":"archive","receipt":receipt}),
        Filing::Folder(folder) => json!({"filing":"folder","folder":folder,"receipt":receipt}),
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
