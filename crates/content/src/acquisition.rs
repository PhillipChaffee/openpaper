//! Transport-independent checks for credential-free public acquisition.
use crate::NetworkRef;
use std::net::IpAddr;
use url::{Host, Url};

fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && (b == 18 || b == 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99))))
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
                && !(a == 0x3fff && b < 0x1000)
        }
    }
}

/// One vetted hop. A transport connects directly to the pinned address and uses
/// the original hostname for the Host header and HTTPS certificate validation.
#[derive(Debug, PartialEq, Eq)]
pub struct PinnedDestination {
    reference: NetworkRef,
    address: IpAddr,
    hostname: String,
    tls: bool,
}

impl PinnedDestination {
    /// Returns the original URL for this hop.
    #[must_use]
    pub const fn reference(&self) -> &NetworkRef {
        &self.reference
    }

    /// Returns the socket destination for this hop.
    #[must_use]
    pub const fn address(&self) -> IpAddr {
        self.address
    }

    /// Checks the actual socket peer and, for HTTPS, the hostname authenticated
    /// by the transport's certificate verifier before accepting response bytes.
    #[must_use]
    pub fn accepts_peer(&self, peer: IpAddr, authenticated_hostname: Option<&str>) -> bool {
        peer == self.address
            && (!self.tls || authenticated_hostname == Some(self.hostname.as_str()))
    }

    /// Resolves a redirect against this URL and vets the new endpoint from scratch.
    #[must_use]
    pub fn redirect(&self, location: &str, answers: &[IpAddr]) -> Option<Self> {
        pin_destination(
            &NetworkRef::resolve(location, Some(&self.reference))?,
            answers,
        )
    }
}

/// Validates all resolver answers and selects one public peer for an HTTP(S) URL.
/// Numeric hosts must agree with the supplied peer. Empty or mixed answers fail closed.
#[must_use]
pub fn pin_destination(reference: &NetworkRef, addresses: &[IpAddr]) -> Option<PinnedDestination> {
    let url = Url::parse(reference.as_str()).ok()?;
    let address = *addresses.first()?;
    let literal = match url.host()? {
        Host::Domain(_) => None,
        Host::Ipv4(ip) => Some(IpAddr::V4(ip)),
        Host::Ipv6(ip) => Some(IpAddr::V6(ip)),
    };
    addresses
        .iter()
        .all(|&ip| public(ip) && literal.is_none_or(|host| host == ip))
        .then(|| PinnedDestination {
            reference: reference.clone(),
            address,
            hostname: url.host_str().unwrap_or_default().to_owned(),
            tls: url.scheme() == "https",
        })
}

/// Maximum cumulative transport and decoder work for one acquisition.
#[derive(Clone, Copy, Debug)]
pub struct AcquisitionBudget {
    /// Maximum total wire bytes.
    pub wire_bytes: u64,
    /// Maximum decompressed bytes across all resources.
    pub decoded_bytes: u64,
    /// Maximum decoded image pixels.
    pub pixels: u64,
    /// Maximum elapsed wall-clock milliseconds.
    pub milliseconds: u64,
    /// Maximum number of redirect hops.
    pub redirects: u32,
}

impl AcquisitionBudget {
    /// Checks cumulative measurements before the next read, allocation or hop.
    #[must_use]
    pub const fn permits(self, measured: Self) -> bool {
        measured.wire_bytes <= self.wire_bytes
            && measured.decoded_bytes <= self.decoded_bytes
            && measured.pixels <= self.pixels
            && measured.milliseconds <= self.milliseconds
            && measured.redirects <= self.redirects
    }
}

impl Default for AcquisitionBudget {
    fn default() -> Self {
        Self {
            wire_bytes: 8 * 1024 * 1024,
            decoded_bytes: 16 * 1024 * 1024,
            pixels: 4_000_000,
            milliseconds: 15_000,
            redirects: 4,
        }
    }
}
