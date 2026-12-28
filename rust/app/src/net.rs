//! Who is asking: the visitor's address behind a reverse proxy, and per-minute limits.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::http::HeaderMap;

/// Addresses of the reverse proxies in front of us (`TRUST_PROXY`): only their word about the
/// visitor's address is believed.
#[derive(Clone, Debug, Default)]
pub struct TrustProxy(Vec<(IpAddr, u8)>);

fn bits(ip: IpAddr) -> (u128, u8) {
    match ip {
        IpAddr::V4(v) => (u128::from(v.to_bits()) << 96, 32),
        IpAddr::V6(v) => (v.to_bits(), 128),
    }
}

fn in_range(ip: IpAddr, (net, len): (IpAddr, u8)) -> bool {
    let ((a, size), (b, net_size)) = (bits(ip), bits(net));
    size == net_size && (len == 0 || (a ^ b) >> (128 - u32::from(len)) == 0)
}

impl TrustProxy {
    /// IPs, CIDR ranges, or `loopback` / `linklocal` / `uniquelocal`, comma separated.
    pub fn parse(s: &str) -> anyhow::Result<Self> {
        let mut out = Vec::new();
        for item in s.split(',').map(str::trim).filter(|i| !i.is_empty()) {
            let ranges = match item {
                "loopback" => vec!["127.0.0.1/8", "::1/128"],
                "linklocal" => vec!["169.254.0.0/16", "fe80::/10"],
                "uniquelocal" => vec!["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
                other => vec![other],
            };
            for r in ranges {
                let bad = || anyhow::anyhow!("TRUST_PROXY: \"{item}\" is not an IP address or range");
                let (ip, len) = r.split_once('/').map_or((r, None), |(ip, len)| (ip, Some(len)));
                let ip: IpAddr = ip.parse().map_err(|_| bad())?;
                let max = bits(ip).1;
                let len = len.map_or(Ok(max), str::parse).map_err(|_| bad())?;
                if len > max {
                    return Err(bad());
                }
                out.push((ip, len));
            }
        }
        Ok(Self(out))
    }

    fn trusts(&self, ip: IpAddr) -> bool {
        self.0.iter().any(|r| in_range(ip, *r))
    }

    /// The nearest address that is not one of our proxies.
    pub fn client(&self, peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
        let mut ip = peer.ip().to_canonical();
        let hops: Vec<&str> = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .collect();
        for hop in hops.into_iter().rev() {
            if !self.trusts(ip) {
                break;
            }
            let Ok(next) = hop.parse::<IpAddr>() else { break };
            ip = next.to_canonical();
        }
        ip
    }
}

/// At most `max` calls per key in each one-minute window.
pub struct PerMinute {
    max: u32,
    hits: Mutex<(Instant, HashMap<String, u32>)>,
}

impl PerMinute {
    pub fn new(max: u32) -> Self {
        Self {
            max,
            hits: Mutex::new((Instant::now(), HashMap::new())),
        }
    }

    pub fn allow(&self, key: impl ToString) -> bool {
        let mut g = self.hits.lock().unwrap_or_else(PoisonError::into_inner);
        if g.0.elapsed() >= Duration::from_mins(1) {
            *g = (Instant::now(), HashMap::new());
        }
        let n = g.1.entry(key.to_string()).or_insert(0);
        *n = n.saturating_add(1);
        *n <= self.max
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(trust: &str, peer: &str, xff: &str) -> String {
        let mut h = HeaderMap::new();
        if !xff.is_empty() {
            h.insert("x-forwarded-for", xff.parse().unwrap());
        }
        TrustProxy::parse(trust).unwrap().client(peer.parse().unwrap(), &h).to_string()
    }

    #[test]
    fn only_trusted_proxies_can_name_the_visitor() {
        assert_eq!(client("", "9.9.9.9:1", "1.1.1.1"), "9.9.9.9");
        assert_eq!(client("9.9.9.9", "9.9.9.9:1", "1.1.1.1"), "1.1.1.1");
        // a visitor may send the header too: only the last hop our proxy added counts
        assert_eq!(client("9.9.9.0/24", "9.9.9.9:1", "6.6.6.6, 1.1.1.1"), "1.1.1.1");
        assert_eq!(client("9.9.9.0/24, 10.0.0.0/8", "9.9.9.9:1", "1.1.1.1, 10.2.3.4"), "1.1.1.1");
        assert_eq!(client("loopback", "[::ffff:127.0.0.1]:1", "1.1.1.1"), "1.1.1.1");
        assert_eq!(client("fc00::/7", "[fd00::1]:1", "2001:db8::1"), "2001:db8::1");
        assert_eq!(client("9.9.9.9", "9.9.9.9:1", "nonsense"), "9.9.9.9");
        for bad in ["true", "1.2.3.4/33", "1.2.3.4/x"] {
            assert!(TrustProxy::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn limits_each_key_separately() {
        let l = PerMinute::new(2);
        assert_eq!([l.allow("a"), l.allow("a"), l.allow("a"), l.allow("b")], [true, true, false, true]);
    }
}
