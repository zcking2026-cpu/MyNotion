use reqwest::header::LOCATION;
use reqwest::redirect::Policy;
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use thiserror::Error;
use url::{Host, Url};

const MAX_REDIRECT_HOPS: usize = 3;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_BODY_BYTES: usize = 256 * 1024;

static META_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("meta").expect("valid meta selector"));
static TITLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("title").expect("valid title selector"));
static LINK_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("link").expect("valid link selector"));

#[derive(Debug, Error)]
pub enum BookmarkError {
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    #[error("blocked URL (SSRF protection): {0}")]
    BlockedUrl(String),
}

impl Serialize for BookmarkError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BookmarkMetadata {
    pub url: String,
    pub title: String,
    pub description: Option<String>,
    pub favicon: Option<String>,
    pub fetched_offline_fallback: bool,
}

enum TargetResolution {
    LiteralIp,
    PinnedDomain {
        raw_domain: String,
        clean_domain: String,
        addrs: Vec<SocketAddr>,
    },
    OfflineFallback,
}

#[derive(Clone, Default)]
struct SsrfCheckContext {
    #[cfg(test)]
    allowed_test_loopback_port: Option<u16>,
    #[cfg(test)]
    test_dns_overrides: std::collections::HashMap<String, Vec<SocketAddr>>,
}

/// Return true if `ip` belongs to loopback, private RFC1918, link-local,
/// multicast, CGNAT, or other non-public address space.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
            let is_ietf_protocol = octets[0] == 192 && octets[1] == 0 && octets[2] == 0;
            let is_benchmark = octets[0] == 198 && (octets[1] & 0xfe) == 18;
            let is_reserved = octets[0] >= 240;

            octets[0] == 0
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || is_cgnat
                || is_ietf_protocol
                || is_benchmark
                || is_reserved
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(mapped));
            }
            if !v6.is_loopback() && !v6.is_unspecified() {
                if let Some(compat) = v6.to_ipv4() {
                    return is_blocked_ip(IpAddr::V4(compat));
                }
            }
            let first = v6.segments()[0];
            let is_unique_local = (first & 0xfe00) == 0xfc00;
            let is_link_local = (first & 0xffc0) == 0xfe80;
            let is_site_local = (first & 0xffc0) == 0xfec0;

            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || is_unique_local
                || is_link_local
                || is_site_local
        }
    }
}

fn is_ip_blocked_with_ctx(ip: IpAddr, port: u16, ctx: &SsrfCheckContext) -> bool {
    #[cfg(test)]
    if ip.is_loopback() && ctx.allowed_test_loopback_port == Some(port) {
        return false;
    }
    let _ = (port, ctx);
    is_blocked_ip(ip)
}

fn validate_url_and_host<'a>(
    url: &'a Url,
    ctx: &SsrfCheckContext,
) -> Result<Host<&'a str>, BookmarkError> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(BookmarkError::BlockedUrl(format!(
            "unsupported URL scheme '{}'",
            url.scheme()
        )));
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let host = url
        .host()
        .ok_or_else(|| BookmarkError::InvalidUrl(format!("missing host in '{url}'")))?;
    match &host {
        Host::Ipv4(v4) => {
            if is_ip_blocked_with_ctx(IpAddr::V4(*v4), port, ctx) {
                return Err(BookmarkError::BlockedUrl(format!(
                    "blocked IPv4 address {v4}"
                )));
            }
        }
        Host::Ipv6(v6) => {
            if is_ip_blocked_with_ctx(IpAddr::V6(*v6), port, ctx) {
                return Err(BookmarkError::BlockedUrl(format!(
                    "blocked IPv6 address [{v6}]"
                )));
            }
        }
        Host::Domain(domain) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            if clean.is_empty()
                || clean == "localhost"
                || clean.ends_with(".localhost")
                || clean.ends_with(".local")
                || clean.ends_with(".internal")
                || clean == "ip6-localhost"
                || clean == "ip6-loopback"
            {
                return Err(BookmarkError::BlockedUrl(format!(
                    "blocked local hostname '{domain}'"
                )));
            }
        }
    }
    Ok(host)
}

async fn validate_and_resolve_dns(
    url: &Url,
    ctx: &SsrfCheckContext,
) -> Result<TargetResolution, BookmarkError> {
    let host = validate_url_and_host(url, ctx)?;
    match host {
        Host::Ipv4(_) | Host::Ipv6(_) => Ok(TargetResolution::LiteralIp),
        Host::Domain(domain) => {
            let raw_domain = domain.to_string();
            let clean_domain = domain.trim_end_matches('.').to_string();
            let port = url.port_or_known_default().unwrap_or(80);

            #[cfg(test)]
            if let Some(override_addrs) = ctx
                .test_dns_overrides
                .get(&clean_domain.to_ascii_lowercase())
            {
                if override_addrs.is_empty() {
                    return Ok(TargetResolution::OfflineFallback);
                }
                for addr in override_addrs {
                    if is_ip_blocked_with_ctx(addr.ip(), addr.port(), ctx) {
                        return Err(BookmarkError::BlockedUrl(format!(
                            "host '{domain}' resolved to blocked IP {}",
                            addr.ip()
                        )));
                    }
                }
                return Ok(TargetResolution::PinnedDomain {
                    raw_domain,
                    clean_domain,
                    addrs: override_addrs.clone(),
                });
            }

            let addrs: Vec<SocketAddr> = {
                let lookup_res = tokio::time::timeout(
                    REQUEST_TIMEOUT,
                    tokio::net::lookup_host((clean_domain.as_str(), port)),
                )
                .await;
                match lookup_res {
                    Ok(Ok(iter)) => iter.collect(),
                    Ok(Err(_)) | Err(_) => return Ok(TargetResolution::OfflineFallback),
                }
            };
            if addrs.is_empty() {
                return Ok(TargetResolution::OfflineFallback);
            }
            for addr in &addrs {
                if is_ip_blocked_with_ctx(addr.ip(), addr.port(), ctx) {
                    return Err(BookmarkError::BlockedUrl(format!(
                        "host '{domain}' resolved to blocked IP {}",
                        addr.ip()
                    )));
                }
            }
            Ok(TargetResolution::PinnedDomain {
                raw_domain,
                clean_domain,
                addrs,
            })
        }
    }
}

fn build_pinned_http_client(
    resolution: &TargetResolution,
) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .user_agent("MyNotion/0.1 (+local-bookmark-fetcher)");

    if let TargetResolution::PinnedDomain {
        raw_domain,
        clean_domain,
        addrs,
    } = resolution
    {
        builder = builder.resolve_to_addrs(clean_domain, addrs);
        if raw_domain != clean_domain {
            builder = builder.resolve_to_addrs(raw_domain, addrs);
        }
    }

    builder.build()
}

fn offline_fallback(url: &Url) -> BookmarkMetadata {
    let title = url
        .host_str()
        .filter(|h| !h.is_empty())
        .unwrap_or(url.as_str())
        .to_string();
    BookmarkMetadata {
        url: url.to_string(),
        title,
        description: None,
        favicon: None,
        fetched_offline_fallback: true,
    }
}

/// Extract OpenGraph / HTML title, description, and favicon from fetched HTML bytes.
pub fn parse_bookmark_html(base_url: &Url, html: &str) -> BookmarkMetadata {
    let doc = Html::parse_document(html);

    let mut og_title: Option<String> = None;
    let mut twitter_title: Option<String> = None;
    let mut og_desc: Option<String> = None;
    let mut meta_desc: Option<String> = None;
    let mut twitter_desc: Option<String> = None;

    for el in doc.select(&META_SEL) {
        let content = el
            .value()
            .attr("content")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(content) = content else {
            continue;
        };

        if let Some(prop) = el.value().attr("property") {
            match prop.trim().to_ascii_lowercase().as_str() {
                "og:title" if og_title.is_none() => og_title = Some(content.to_string()),
                "og:description" if og_desc.is_none() => og_desc = Some(content.to_string()),
                _ => {}
            }
        }
        if let Some(name) = el.value().attr("name") {
            match name.trim().to_ascii_lowercase().as_str() {
                "description" if meta_desc.is_none() => meta_desc = Some(content.to_string()),
                "twitter:title" if twitter_title.is_none() => {
                    twitter_title = Some(content.to_string());
                }
                "twitter:description" if twitter_desc.is_none() => {
                    twitter_desc = Some(content.to_string());
                }
                _ => {}
            }
        }
    }

    let html_title = doc
        .select(&TITLE_SEL)
        .next()
        .map(|el| el.text().collect::<String>())
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty());

    let fallback_domain = base_url
        .host_str()
        .filter(|h| !h.is_empty())
        .unwrap_or(base_url.as_str())
        .to_string();

    let title = og_title
        .or(twitter_title)
        .or(html_title)
        .unwrap_or(fallback_domain);

    let description = og_desc.or(meta_desc).or(twitter_desc);

    let mut favicon: Option<String> = None;
    for el in doc.select(&LINK_SEL) {
        let Some(rel) = el.value().attr("rel") else {
            continue;
        };
        let is_icon = rel.split_whitespace().any(|tok| {
            tok.eq_ignore_ascii_case("icon") || tok.eq_ignore_ascii_case("apple-touch-icon")
        });
        if !is_icon {
            continue;
        }
        let Some(href) = el.value().attr("href").map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if href.starts_with("data:image/") {
            favicon = Some(href.to_string());
            break;
        }
        if let Ok(joined) = base_url.join(href) {
            if joined.scheme() == "http" || joined.scheme() == "https" {
                favicon = Some(joined.to_string());
                break;
            }
        }
    }

    BookmarkMetadata {
        url: base_url.to_string(),
        title,
        description,
        favicon,
        fetched_offline_fallback: false,
    }
}

/// Fetch OpenGraph / HTML bookmark metadata with strict SSRF protection:
/// - Rejects non-HTTP(S) schemes and loopback / private RFC1918 / link-local / CGNAT /
///   multicast host literals and DNS answers (`BookmarkError::BlockedUrl`)
/// - Disables proxies (`.no_proxy()`) and pins validated `SocketAddr`s (including trailing-dot hostnames)
/// - Validates every redirect hop (max 3 hops), enforces 5s timeout and 256KB body cap
/// - Falls back gracefully on network/offline errors while never masking `BlockedUrl`
pub async fn fetch_bookmark_metadata(raw_url: &str) -> Result<BookmarkMetadata, BookmarkError> {
    fetch_bookmark_metadata_with_ctx(raw_url, &SsrfCheckContext::default()).await
}

async fn fetch_bookmark_metadata_with_ctx(
    raw_url: &str,
    ctx: &SsrfCheckContext,
) -> Result<BookmarkMetadata, BookmarkError> {
    let trimmed = raw_url.trim();
    let initial_url =
        Url::parse(trimmed).map_err(|e| BookmarkError::InvalidUrl(e.to_string()))?;

    let mut current_url = initial_url.clone();
    let deadline = Instant::now() + REQUEST_TIMEOUT;

    for hop in 0..=MAX_REDIRECT_HOPS {
        let resolution = validate_and_resolve_dns(&current_url, ctx).await?;
        if matches!(resolution, TargetResolution::OfflineFallback) {
            return Ok(offline_fallback(&initial_url));
        }

        let Ok(client) = build_pinned_http_client(&resolution) else {
            return Ok(offline_fallback(&initial_url));
        };

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(offline_fallback(&initial_url));
        }

        let resp =
            match tokio::time::timeout(remaining, client.get(current_url.clone()).send()).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) | Err(_) => return Ok(offline_fallback(&initial_url)),
            };

        if resp.status().is_redirection() {
            let Some(loc_val) = resp.headers().get(LOCATION).and_then(|v| v.to_str().ok()) else {
                return Ok(offline_fallback(&initial_url));
            };
            let next_url = match current_url.join(loc_val.trim()) {
                Ok(u) => u,
                Err(_) => return Ok(offline_fallback(&initial_url)),
            };
            // Always validate redirect target against SSRF rules even on final hop.
            let _ = validate_url_and_host(&next_url, ctx)?;
            if hop >= MAX_REDIRECT_HOPS {
                return Ok(offline_fallback(&initial_url));
            }
            current_url = next_url;
            continue;
        }

        if !resp.status().is_success() {
            return Ok(offline_fallback(&initial_url));
        }

        let mut body_bytes = Vec::new();
        let mut response = resp;
        loop {
            let chunk_timeout = deadline.saturating_duration_since(Instant::now());
            if chunk_timeout.is_zero() {
                break;
            }
            match tokio::time::timeout(chunk_timeout, response.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    let room = MAX_BODY_BYTES.saturating_sub(body_bytes.len());
                    if room == 0 {
                        break;
                    }
                    let take = chunk.len().min(room);
                    body_bytes.extend_from_slice(&chunk[..take]);
                    if body_bytes.len() >= MAX_BODY_BYTES {
                        break;
                    }
                }
                Ok(Ok(None)) => break,
                Ok(Err(_)) | Err(_) => {
                    if body_bytes.is_empty() {
                        return Ok(offline_fallback(&initial_url));
                    }
                    break;
                }
            }
        }

        let html = String::from_utf8_lossy(&body_bytes);
        return Ok(parse_bookmark_html(&current_url, &html));
    }

    Ok(offline_fallback(&initial_url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_http_server<F>(handler: F) -> (u16, tokio::task::JoinHandle<()>)
    where
        F: Fn(String) -> Vec<u8> + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let resp = handler(req);
                    let _ = socket.write_all(&resp).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (port, handle)
    }

    fn http_response(status_line: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
        let mut raw = format!("HTTP/1.1 {status_line}\r\nConnection: close\r\n");
        for (k, v) in headers {
            raw.push_str(&format!("{k}: {v}\r\n"));
        }
        raw.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        let mut bytes = raw.into_bytes();
        bytes.extend_from_slice(body);
        bytes
    }

    #[tokio::test]
    async fn test_bookmark_fetcher_blocks_ssrf_private_and_loopback_ips() {
        let blocked_urls = [
            "http://127.0.0.1:8080",
            "http://localhost/admin",
            "http://localhost./admin",
            "http://169.254.169.254/latest",
            "http://10.0.0.1",
            "http://[::1]",
            "file:///etc/passwd",
            "http://100.64.0.1/cgnat",
            "http://172.16.5.4/internal",
            "http://192.168.1.1/router",
            "http://[::ffff:127.0.0.1]/mapped",
            "http://0.0.0.0/unspec",
            "http://0x7f000001/hex",
            "http://2130706433/int",
        ];

        for target in blocked_urls {
            let res = fetch_bookmark_metadata(target).await;
            assert!(
                matches!(res, Err(BookmarkError::BlockedUrl(_))),
                "expected BlockedUrl for '{target}', got {res:?}"
            );
        }

        // Verify local loopback listener is NEVER connected to when blocked.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let probe_url = format!("http://127.0.0.1:{port}/secret");
        let res = fetch_bookmark_metadata(&probe_url).await;
        assert!(matches!(res, Err(BookmarkError::BlockedUrl(_))));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), listener.accept())
                .await
                .is_err(),
            "socket connection attempted before SSRF check"
        );

        let base = Url::parse("https://example.com/articles/rust").unwrap();
        let html = r#"
<!doctype html>
<html>
  <head>
    <title>Fallback Page Title</title>
    <meta property="og:title" content="OpenGraph Rust Title" />
    <meta property="og:description" content="Fast and safe systems programming." />
    <link rel="icon" href="/assets/favicon.png" />
  </head>
  <body><p>Hello</p></body>
</html>
"#;
        let parsed = parse_bookmark_html(&base, html);
        assert_eq!(parsed.title, "OpenGraph Rust Title");
        assert_eq!(
            parsed.description.as_deref(),
            Some("Fast and safe systems programming.")
        );
        assert_eq!(
            parsed.favicon.as_deref(),
            Some("https://example.com/assets/favicon.png")
        );
        assert!(!parsed.fetched_offline_fallback);

        let html_title_only = r#"
<html><head><title>Plain Title Only</title><meta name="description" content="Meta desc"></head></html>
"#;
        let parsed_plain = parse_bookmark_html(&base, html_title_only);
        assert_eq!(parsed_plain.title, "Plain Title Only");
        assert_eq!(parsed_plain.description.as_deref(), Some("Meta desc"));
    }

    #[tokio::test]
    async fn test_bookmark_trailing_dot_pinning_redirect_ssrf_cap_and_256kb_limit() {
        let hit_final = Arc::new(AtomicUsize::new(0));
        let hit_final_srv = hit_final.clone();

        let (port, handle) = spawn_mock_http_server(move |req| {
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            match path {
                "/trailing-dot" => http_response(
                    "200 OK",
                    &[("Content-Type", "text/html")],
                    b"<html><head><title>Pinned Trailing Dot</title></head></html>",
                ),
                "/ssrf-redirect" => http_response(
                    "302 Found",
                    &[("Location", "http://169.254.169.254/latest/meta-data")],
                    b"",
                ),
                "/hop0" => http_response("302 Found", &[("Location", "/hop1")], b""),
                "/hop1" => http_response("302 Found", &[("Location", "/hop2")], b""),
                "/hop2" => http_response("302 Found", &[("Location", "/hop3")], b""),
                "/hop3" => http_response("302 Found", &[("Location", "/hop4")], b""),
                "/hop4" => {
                    hit_final_srv.fetch_add(1, Ordering::SeqCst);
                    http_response(
                        "200 OK",
                        &[("Content-Type", "text/html")],
                        b"<html><head><title>Too Deep</title></head></html>",
                    )
                }
                "/ok3" => http_response(
                    "200 OK",
                    &[("Content-Type", "text/html")],
                    b"<html><head><title>Reached Within 3 Hops</title></head></html>",
                ),
                "/r3_0" => http_response("302 Found", &[("Location", "/r3_1")], b""),
                "/r3_1" => http_response("302 Found", &[("Location", "/r3_2")], b""),
                "/r3_2" => http_response("302 Found", &[("Location", "/ok3")], b""),
                "/large" => {
                    let mut body = b"<html><head><title>Large Page</title><meta property=\"og:description\" content=\"Top desc\"></head><body>".to_vec();
                    body.extend(vec![b'A'; 400 * 1024]);
                    body.extend_from_slice(b"</body></html>");
                    http_response("200 OK", &[("Content-Type", "text/html")], &body)
                }
                _ => http_response("500 Internal Server Error", &[], b"err"),
            }
        })
        .await;

        let mut overrides = std::collections::HashMap::new();
        overrides.insert(
            "rebind.attacker.example".to_string(),
            vec![SocketAddr::from(([127, 0, 0, 1], port))],
        );
        let ctx = SsrfCheckContext {
            allowed_test_loopback_port: Some(port),
            test_dns_overrides: overrides,
        };

        // 1. Trailing-dot host uses pinned SocketAddr instead of falling through to live DNS.
        let trailing = fetch_bookmark_metadata_with_ctx(
            &format!("http://rebind.attacker.example.:{port}/trailing-dot"),
            &ctx,
        )
        .await
        .unwrap();
        assert!(!trailing.fetched_offline_fallback);
        assert_eq!(trailing.title, "Pinned Trailing Dot");

        // 2. Redirect hop to private/link-local IP is rejected with BlockedUrl.
        let ssrf_redir = fetch_bookmark_metadata_with_ctx(
            &format!("http://127.0.0.1:{port}/ssrf-redirect"),
            &ctx,
        )
        .await;
        assert!(matches!(ssrf_redir, Err(BookmarkError::BlockedUrl(_))));

        // 3. 3 redirects succeed; 4th redirect exceeds MAX_REDIRECT_HOPS and falls back cleanly.
        let within_cap = fetch_bookmark_metadata_with_ctx(
            &format!("http://127.0.0.1:{port}/r3_0"),
            &ctx,
        )
        .await
        .unwrap();
        assert!(!within_cap.fetched_offline_fallback);
        assert_eq!(within_cap.title, "Reached Within 3 Hops");

        let over_cap = fetch_bookmark_metadata_with_ctx(
            &format!("http://127.0.0.1:{port}/hop0"),
            &ctx,
        )
        .await
        .unwrap();
        assert!(over_cap.fetched_offline_fallback);
        assert_eq!(hit_final.load(Ordering::SeqCst), 0);

        // 4. 400KB response is truncated at 256KB cap and still parses head metadata.
        let large = fetch_bookmark_metadata_with_ctx(
            &format!("http://127.0.0.1:{port}/large"),
            &ctx,
        )
        .await
        .unwrap();
        assert!(!large.fetched_offline_fallback);
        assert_eq!(large.title, "Large Page");
        assert_eq!(large.description.as_deref(), Some("Top desc"));

        // 5. HTTP 500 degrades to offline fallback with domain title (no external DNS).
        let server_err = fetch_bookmark_metadata_with_ctx(
            &format!("http://rebind.attacker.example:{port}/boom"),
            &ctx,
        )
        .await
        .unwrap();
        assert!(server_err.fetched_offline_fallback);
        assert_eq!(server_err.title, "rebind.attacker.example");

        // 6. Mixed DNS answer containing any blocked IP (on unallowed port) is rejected.
        let mut mixed_ctx = ctx.clone();
        mixed_ctx.test_dns_overrides.insert(
            "dual-stack.example".to_string(),
            vec![
                SocketAddr::from(([93, 184, 216, 34], 80)),
                SocketAddr::from(([127, 0, 0, 1], 8080)),
            ],
        );
        let mixed_res =
            fetch_bookmark_metadata_with_ctx("http://dual-stack.example./", &mixed_ctx).await;
        assert!(matches!(mixed_res, Err(BookmarkError::BlockedUrl(_))));

        handle.abort();
    }
}
