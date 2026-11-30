use crate::vault::bookmark::is_blocked_ip;
use reqwest::header::{ACCEPT, CONTENT_TYPE, LOCATION};
use reqwest::redirect::Policy;
use scraper::{ElementRef, Html, Node, Selector};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use url::{Host, Url};

const DEFAULT_SEARCH_LIMIT: usize = 6;
const MIN_SEARCH_LIMIT: usize = 1;
const MAX_SEARCH_LIMIT: usize = 10;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_SEARCH_BODY_BYTES: usize = 1024 * 1024;

const DEFAULT_MAX_FETCH_CHARS: usize = 8_000;
const MIN_FETCH_CHARS: usize = 500;
const MAX_FETCH_CHARS: usize = 24_000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_FETCH_BODY_BYTES: usize = 1536 * 1024;
const MAX_REDIRECT_HOPS: usize = 5;
const MIN_PREFERRED_CONTAINER_CHARS: usize = 200;
const MAX_SUB_BUFFER_DEPTH: usize = 128;

const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

static TITLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("title").expect("valid title selector"));
static ARTICLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("article").expect("valid article selector"));
static MAIN_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("main").expect("valid main selector"));
static BODY_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("body").expect("valid body selector"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchResponse {
    pub query: String,
    pub source: String,
    pub results: Vec<WebSearchResultItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebFetchResponse {
    pub url: String,
    pub final_url: String,
    pub status: u16,
    pub content_type: String,
    pub title: Option<String>,
    pub content: String,
    pub truncated: bool,
}

enum TargetResolution {
    LiteralIp,
    PinnedDomain {
        raw_domain: String,
        clean_domain: String,
        addrs: Vec<SocketAddr>,
    },
}

#[derive(Clone, Default)]
struct SsrfCheckContext {
    #[cfg(test)]
    allowed_test_loopback_port: Option<u16>,
    #[cfg(test)]
    test_dns_overrides: std::collections::HashMap<String, Vec<SocketAddr>>,
}

/// Search the public web via Bing RSS (primary `www.bing.com`, fallback `cn.bing.com`).
pub async fn web_search(query: &str, limit: Option<usize>) -> Result<WebSearchResponse, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Search query must not be empty.".to_string());
    }

    let primary_url = Url::parse_with_params(
        "https://www.bing.com/search",
        &[("q", trimmed), ("format", "rss")],
    )
    .map_err(|err| format!("Failed to build primary search URL: {err}"))?
    .to_string();

    let fallback_url = Url::parse_with_params(
        "https://cn.bing.com/search",
        &[("q", trimmed), ("format", "rss")],
    )
    .map_err(|err| format!("Failed to build fallback search URL: {err}"))?
    .to_string();

    let endpoints = [("bing-rss", primary_url), ("bing-cn-rss", fallback_url)];
    web_search_with_endpoints(trimmed, limit, &endpoints).await
}

async fn web_search_with_endpoints(
    query: &str,
    limit: Option<usize>,
    endpoints: &[(&str, String)],
) -> Result<WebSearchResponse, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Search query must not be empty.".to_string());
    }
    if endpoints.is_empty() {
        return Err("No web search endpoints configured.".to_string());
    }

    let clamped_limit = limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(MIN_SEARCH_LIMIT, MAX_SEARCH_LIMIT);

    let client = build_search_client(endpoints)?;

    let mut last_error: Option<String> = None;
    let mut empty_success_source: Option<String> = None;

    for (source, endpoint_url) in endpoints {
        let deadline = Instant::now() + SEARCH_TIMEOUT;
        let resp = match tokio::time::timeout(
            SEARCH_TIMEOUT,
            client
                .get(endpoint_url)
                .header(
                    ACCEPT,
                    "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
                )
                .send(),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                last_error = Some(format!("{source}: request error: {err}"));
                continue;
            }
            Err(_) => {
                last_error = Some(format!("{source}: request timed out"));
                continue;
            }
        };

        if !resp.status().is_success() {
            last_error = Some(format!("{source}: HTTP {}", resp.status().as_u16()));
            continue;
        }

        let body_bytes = match read_capped_body(resp, MAX_SEARCH_BODY_BYTES, deadline).await {
            Ok((bytes, _)) => bytes,
            Err(err) => {
                last_error = Some(format!("{source}: {err}"));
                continue;
            }
        };

        let xml = String::from_utf8_lossy(&body_bytes);
        let items = parse_rss_items(&xml, clamped_limit);
        if !items.is_empty() {
            return Ok(WebSearchResponse {
                query: trimmed.to_string(),
                source: (*source).to_string(),
                results: items,
            });
        }

        if looks_like_rss_xml(&xml) {
            if empty_success_source.is_none() {
                empty_success_source = Some((*source).to_string());
            }
        } else {
            last_error = Some(format!("{source}: response did not contain valid RSS XML"));
        }
    }

    if let Some(source) = empty_success_source {
        return Ok(WebSearchResponse {
            query: trimmed.to_string(),
            source,
            results: Vec::new(),
        });
    }

    Err(format!(
        "Web search failed across all endpoints: {}",
        last_error.unwrap_or_else(|| "unknown error".to_string())
    ))
}

fn build_search_client(endpoints: &[(&str, String)]) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .timeout(SEARCH_TIMEOUT)
        .user_agent(BROWSER_USER_AGENT);

    #[cfg(test)]
    let builder = if endpoints.iter().all(|(_, endpoint)| {
        Url::parse(endpoint)
            .ok()
            .and_then(|u| u.host_str().map(|h| h == "127.0.0.1" || h == "::1"))
            .unwrap_or(false)
    }) {
        builder.no_proxy()
    } else {
        builder
    };

    #[cfg(not(test))]
    let _ = endpoints;

    builder
        .build()
        .map_err(|err| format!("Failed to initialize HTTP client for web search: {err}"))
}

async fn read_capped_body(
    mut response: reqwest::Response,
    max_bytes: usize,
    deadline: Instant,
) -> Result<(Vec<u8>, bool), String> {
    let mut body_bytes = Vec::new();
    let mut truncated = false;

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            if body_bytes.is_empty() {
                return Err("timed out reading response body".to_string());
            }
            truncated = true;
            break;
        }

        match tokio::time::timeout(remaining, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if chunk.is_empty() {
                    continue;
                }
                let room = max_bytes.saturating_sub(body_bytes.len());
                if room == 0 {
                    truncated = true;
                    break;
                }
                if chunk.len() > room {
                    body_bytes.extend_from_slice(&chunk[..room]);
                    truncated = true;
                    break;
                }
                body_bytes.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => break,
            Ok(Err(err)) => {
                if body_bytes.is_empty() {
                    return Err(format!("error reading response body: {err}"));
                }
                truncated = true;
                break;
            }
            Err(_) => {
                if body_bytes.is_empty() {
                    return Err("timed out reading response body".to_string());
                }
                truncated = true;
                break;
            }
        }
    }

    Ok((body_bytes, truncated))
}

fn looks_like_rss_xml(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("<rss") || lower.contains("<channel") || lower.contains("<feed")
}

/// Parse RSS `<item>` blocks cleanly into deduplicated `WebSearchResultItem` entries.
pub fn parse_rss_items(xml: &str, limit: usize) -> Vec<WebSearchResultItem> {
    if limit == 0 {
        return Vec::new();
    }

    let mut results = Vec::new();
    let mut seen_urls = HashSet::new();

    for item_xml in find_xml_tag_blocks(xml, "item") {
        let raw_title = extract_xml_tag_raw(item_xml, "title").unwrap_or_default();
        let raw_link = extract_xml_tag_raw(item_xml, "link").unwrap_or_default();
        let raw_desc = extract_xml_tag_raw(item_xml, "description").unwrap_or_default();
        let raw_pub_date = extract_xml_tag_raw(item_xml, "pubDate");

        let title = clean_rss_text(raw_title);
        let link = clean_rss_plain_value(raw_link);
        if title.is_empty() && link.is_empty() {
            continue;
        }

        let Ok(parsed_url) = Url::parse(&link) else {
            continue;
        };
        if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
            continue;
        }

        let dedup_key = normalize_dedup_url(&parsed_url);
        if !seen_urls.insert(dedup_key) {
            continue;
        }

        let final_title = if title.is_empty() {
            link.clone()
        } else {
            title
        };
        let snippet = clean_rss_text(raw_desc);
        let published_at = raw_pub_date
            .map(clean_rss_plain_value)
            .filter(|s| !s.is_empty());

        results.push(WebSearchResultItem {
            title: final_title,
            url: link,
            snippet,
            published_at,
        });

        if results.len() >= limit {
            break;
        }
    }

    results
}

fn normalize_dedup_url(url: &Url) -> String {
    let mut cloned = url.clone();
    cloned.set_fragment(None);
    let path = cloned.path().to_string();
    if path.len() > 1 && path.ends_with('/') {
        let trimmed = path.trim_end_matches('/');
        cloned.set_path(if trimmed.is_empty() { "/" } else { trimmed });
    }
    let mut out = cloned.to_string();
    if cloned.path() == "/" && cloned.query().is_none() && out.ends_with('/') {
        out.pop();
    }
    out
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    starts_with_ignore_ascii_case_bytes(haystack.as_bytes(), needle.as_bytes())
}

fn starts_with_ignore_ascii_case_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle))
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn find_tag_end(xml: &str, start: usize) -> Option<(usize, bool)> {
    let bytes = xml.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            let mut prev = i;
            while prev > start && bytes[prev - 1].is_ascii_whitespace() {
                prev -= 1;
            }
            let self_closing = prev > start && bytes[prev - 1] == b'/';
            return Some((i + 1, self_closing));
        }
        i += 1;
    }

    None
}

fn find_xml_tag_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let mut blocks = Vec::new();
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let tag_len = tag_bytes.len();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i..].starts_with(b"<![CDATA[") {
            if let Some(end_rel) = find_subslice(&bytes[i + 9..], b"]]>") {
                i = i + 9 + end_rel + 3;
                continue;
            }
            break;
        }
        if bytes[i..].starts_with(b"<!--") {
            if let Some(end_rel) = find_subslice(&bytes[i + 4..], b"-->") {
                i = i + 4 + end_rel + 3;
                continue;
            }
            break;
        }

        if bytes[i] == b'<'
            && i + 1 + tag_len <= bytes.len()
            && starts_with_ignore_ascii_case_bytes(&bytes[i + 1..], tag_bytes)
        {
            let after_name = i + 1 + tag_len;
            let boundary_ok = bytes
                .get(after_name)
                .is_some_and(|b| *b == b'>' || *b == b'/' || b.is_ascii_whitespace());
            if boundary_ok {
                if let Some((content_start, self_closing)) = find_tag_end(xml, after_name) {
                    if self_closing {
                        i = content_start;
                        continue;
                    }
                    if let Some((close_start, close_end)) =
                        find_closing_xml_tag(xml, content_start, tag)
                    {
                        blocks.push(&xml[content_start..close_start]);
                        i = close_end;
                        continue;
                    }
                    break;
                }
            }
        }
        i += 1;
    }

    blocks
}

fn find_closing_xml_tag(xml: &str, from: usize, tag: &str) -> Option<(usize, usize)> {
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let tag_len = tag_bytes.len();
    let mut i = from;

    while i < bytes.len() {
        if bytes[i..].starts_with(b"<![CDATA[") {
            if let Some(end_rel) = find_subslice(&bytes[i + 9..], b"]]>") {
                i = i + 9 + end_rel + 3;
                continue;
            }
            return None;
        }
        if bytes[i..].starts_with(b"<!--") {
            if let Some(end_rel) = find_subslice(&bytes[i + 4..], b"-->") {
                i = i + 4 + end_rel + 3;
                continue;
            }
            return None;
        }

        if bytes[i] == b'<'
            && bytes.get(i + 1) == Some(&b'/')
            && i + 2 + tag_len <= bytes.len()
            && starts_with_ignore_ascii_case_bytes(&bytes[i + 2..], tag_bytes)
        {
            let mut j = i + 2 + tag_len;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b'>') {
                return Some((i, j + 1));
            }
        }
        i += 1;
    }

    None
}

fn extract_xml_tag_raw<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    find_xml_tag_blocks(xml, tag).into_iter().next()
}

fn split_cdata_segments(raw: &str) -> Vec<(bool, &str)> {
    let mut segments = Vec::new();
    let mut rest = raw;

    while let Some(start) = rest.find("<![CDATA[") {
        if start > 0 {
            segments.push((false, &rest[..start]));
        }
        let after_open = &rest[start + 9..];
        if let Some(end) = after_open.find("]]>") {
            segments.push((true, &after_open[..end]));
            rest = &after_open[end + 3..];
        } else {
            segments.push((true, after_open));
            return segments;
        }
    }

    if !rest.is_empty() {
        segments.push((false, rest));
    }

    segments
}

fn clean_rss_plain_value(raw: &str) -> String {
    let mut out = String::new();
    for (is_cdata, seg) in split_cdata_segments(raw) {
        if is_cdata {
            out.push_str(seg);
        } else {
            out.push_str(&decode_xml_entities(seg));
        }
    }
    out.trim().to_string()
}

fn clean_rss_text(raw: &str) -> String {
    let mut combined = String::new();
    for (is_cdata, seg) in split_cdata_segments(raw) {
        if is_cdata {
            let stripped = strip_html_tags(seg);
            combined.push_str(&decode_xml_entities(&stripped));
        } else {
            let decoded = decode_xml_entities(seg);
            combined.push_str(&strip_html_tags(&decoded));
        }
    }
    collapse_inline_whitespace(&combined)
}

fn collapse_inline_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }

    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];

        let semi_pos = after_amp.find(';').filter(|&pos| pos > 0 && pos <= 16);
        if let Some(semi) = semi_pos {
            let entity = &after_amp[..semi];
            if let Some(decoded) = decode_single_entity(entity) {
                out.push_str(&decoded);
                rest = &after_amp[semi + 1..];
                continue;
            }
        }

        out.push('&');
        rest = after_amp;
    }

    out.push_str(rest);
    out
}

fn decode_single_entity(entity: &str) -> Option<String> {
    if let Some(num) = entity.strip_prefix('#') {
        let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
            if hex.is_empty() || hex.len() > 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            u32::from_str_radix(hex, 16).ok()?
        } else {
            if num.is_empty() || num.len() > 7 || !num.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            num.parse::<u32>().ok()?
        };
        if code == 0 {
            return None;
        }
        return char::from_u32(code).map(|ch| ch.to_string());
    }

    match entity.to_ascii_lowercase().as_str() {
        "amp" => Some("&".to_string()),
        "lt" => Some("<".to_string()),
        "gt" => Some(">".to_string()),
        "quot" => Some("\"".to_string()),
        "apos" => Some("'".to_string()),
        "nbsp" => Some(" ".to_string()),
        _ => None,
    }
}

fn strip_html_tags(input: &str) -> String {
    if !input.contains('<') {
        return input.to_string();
    }

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if input[i..].starts_with("<!--") {
            if let Some(end_rel) = input[i + 4..].find("-->") {
                i = i + 4 + end_rel + 3;
                continue;
            }
        }

        if bytes[i] == b'<' {
            let is_closing = bytes.get(i + 1) == Some(&b'/');
            let name_start = if is_closing { i + 2 } else { i + 1 };
            if bytes
                .get(name_start)
                .is_some_and(|b| b.is_ascii_alphabetic())
            {
                let mut name_end = name_start;
                while name_end < bytes.len()
                    && (bytes[name_end].is_ascii_alphanumeric()
                        || bytes[name_end] == b'-'
                        || bytes[name_end] == b':')
                {
                    name_end += 1;
                }
                if let Some((tag_end, _)) = find_tag_end(input, name_end) {
                    let tag_name = input[name_start..name_end].to_ascii_lowercase();
                    if matches!(
                        tag_name.as_str(),
                        "br" | "p"
                            | "div"
                            | "li"
                            | "tr"
                            | "td"
                            | "th"
                            | "h1"
                            | "h2"
                            | "h3"
                            | "h4"
                            | "h5"
                            | "h6"
                            | "hr"
                            | "blockquote"
                            | "pre"
                            | "section"
                            | "article"
                            | "dt"
                            | "dd"
                    ) {
                        out.push(' ');
                    }
                    i = tag_end;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().expect("valid char boundary");
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_ip_blocked_with_ctx(ip: IpAddr, port: u16, ctx: &SsrfCheckContext) -> bool {
    #[cfg(test)]
    if ip.is_loopback() && ctx.allowed_test_loopback_port == Some(port) {
        return false;
    }
    let _ = (port, ctx);
    is_blocked_ip(ip)
}

fn validate_url_and_host<'a>(url: &'a Url, ctx: &SsrfCheckContext) -> Result<Host<&'a str>, String> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!(
            "Blocked URL (SSRF protection): unsupported URL scheme '{}'",
            url.scheme()
        ));
    }

    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "Blocked URL (SSRF protection): embedded URL credentials are not allowed".to_string(),
        );
    }

    let port = url.port_or_known_default().unwrap_or(80);
    let host = url
        .host()
        .ok_or_else(|| format!("Invalid URL: missing host in '{url}'"))?;

    match &host {
        Host::Ipv4(v4) => {
            if is_ip_blocked_with_ctx(IpAddr::V4(*v4), port, ctx) {
                return Err(format!(
                    "Blocked URL (SSRF protection): blocked IPv4 address {v4}"
                ));
            }
        }
        Host::Ipv6(v6) => {
            if is_ip_blocked_with_ctx(IpAddr::V6(*v6), port, ctx) {
                return Err(format!(
                    "Blocked URL (SSRF protection): blocked IPv6 address [{v6}]"
                ));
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
                return Err(format!(
                    "Blocked URL (SSRF protection): blocked local hostname '{domain}'"
                ));
            }
        }
    }

    Ok(host)
}

async fn validate_and_resolve_dns(
    url: &Url,
    timeout: Duration,
    ctx: &SsrfCheckContext,
) -> Result<TargetResolution, String> {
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
                    return Err(format!("DNS resolution returned no addresses for '{domain}'"));
                }
                for addr in override_addrs {
                    if is_ip_blocked_with_ctx(addr.ip(), addr.port(), ctx) {
                        return Err(format!(
                            "Blocked URL (SSRF protection): host '{domain}' resolved to blocked IP {}",
                            addr.ip()
                        ));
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
                    timeout,
                    tokio::net::lookup_host((clean_domain.as_str(), port)),
                )
                .await;
                match lookup_res {
                    Ok(Ok(iter)) => iter.collect(),
                    Ok(Err(err)) => {
                        return Err(format!("DNS resolution failed for '{domain}': {err}"));
                    }
                    Err(_) => {
                        return Err(format!("DNS resolution timed out for '{domain}'"));
                    }
                }
            };

            if addrs.is_empty() {
                return Err(format!("DNS resolution returned no addresses for '{domain}'"));
            }

            for addr in &addrs {
                if is_ip_blocked_with_ctx(addr.ip(), addr.port(), ctx) {
                    return Err(format!(
                        "Blocked URL (SSRF protection): host '{domain}' resolved to blocked IP {}",
                        addr.ip()
                    ));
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

fn build_pinned_fetch_client(
    resolution: &TargetResolution,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(timeout)
        .user_agent(BROWSER_USER_AGENT);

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

    builder
        .build()
        .map_err(|err| format!("Failed to initialize HTTP client for web fetch: {err}"))
}

fn is_allowed_content_type(raw_content_type: &str) -> bool {
    let mime = raw_content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    if mime.is_empty() || mime.starts_with("text/") {
        return true;
    }

    if mime.starts_with("image/")
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime.starts_with("font/")
    {
        return false;
    }

    matches!(
        mime.as_str(),
        "application/xhtml+xml"
            | "application/xml"
            | "application/json"
            | "application/rss+xml"
            | "application/atom+xml"
    ) || mime.ends_with("+xml")
        || mime.ends_with("+json")
}

fn is_html_content(raw_content_type: &str, body: &str) -> bool {
    let mime = raw_content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    if mime == "text/html" || mime == "application/xhtml+xml" {
        return true;
    }

    if mime.is_empty() {
        let trimmed = body.trim_start();
        return starts_with_ignore_ascii_case(trimmed, "<!doctype html")
            || starts_with_ignore_ascii_case(trimmed, "<html")
            || starts_with_ignore_ascii_case(trimmed, "<head")
            || starts_with_ignore_ascii_case(trimmed, "<body");
    }

    false
}

/// Fetch a public web page with strict SSRF protection, DNS pinning, redirect validation,
/// byte/character caps, and clean HTML-to-readable-text extraction.
pub async fn web_fetch(raw_url: &str, max_chars: Option<usize>) -> Result<WebFetchResponse, String> {
    web_fetch_with_ctx(raw_url, max_chars, &SsrfCheckContext::default()).await
}

async fn web_fetch_with_ctx(
    raw_url: &str,
    max_chars: Option<usize>,
    ctx: &SsrfCheckContext,
) -> Result<WebFetchResponse, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty.".to_string());
    }

    let initial_url =
        Url::parse(trimmed).map_err(|err| format!("Invalid URL '{trimmed}': {err}"))?;
    let clamped_max_chars = max_chars
        .unwrap_or(DEFAULT_MAX_FETCH_CHARS)
        .clamp(MIN_FETCH_CHARS, MAX_FETCH_CHARS);

    let mut current_url = initial_url.clone();
    let deadline = Instant::now() + FETCH_TIMEOUT;

    for hop in 0..=MAX_REDIRECT_HOPS {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("Timed out fetching '{current_url}'."));
        }

        let resolution = validate_and_resolve_dns(&current_url, remaining, ctx).await?;
        let client = build_pinned_fetch_client(&resolution, remaining)?;

        let remaining_req = deadline.saturating_duration_since(Instant::now());
        if remaining_req.is_zero() {
            return Err(format!("Timed out fetching '{current_url}'."));
        }

        let resp = match tokio::time::timeout(
            remaining_req,
            client
                .get(current_url.clone())
                .header(
                    ACCEPT,
                    "text/html, application/xhtml+xml, application/xml;q=0.9, text/plain;q=0.8, application/json;q=0.8, */*;q=0.5",
                )
                .send(),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                return Err(format!("Failed to fetch '{current_url}': {err}"));
            }
            Err(_) => {
                return Err(format!("Timed out fetching '{current_url}'."));
            }
        };

        let status = resp.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            let loc_val = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!(
                        "Redirect response (HTTP {}) missing Location header for '{current_url}'.",
                        status.as_u16()
                    )
                })?;

            let next_url = current_url.join(loc_val).map_err(|err| {
                format!("Invalid redirect Location '{loc_val}' from '{current_url}': {err}")
            })?;

            // Validate redirect target against SSRF rules even on the final allowed hop.
            let _ = validate_url_and_host(&next_url, ctx)?;
            if hop >= MAX_REDIRECT_HOPS {
                return Err(format!(
                    "Too many redirects (exceeded {MAX_REDIRECT_HOPS} hops) fetching '{trimmed}'."
                ));
            }
            current_url = next_url;
            continue;
        }

        if status.as_u16() >= 400 {
            return Err(format!(
                "HTTP {} error fetching '{current_url}'.",
                status.as_u16()
            ));
        }

        if !status.is_success() {
            return Err(format!(
                "Unexpected HTTP {} status fetching '{current_url}'.",
                status.as_u16()
            ));
        }

        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_string();

        if !is_allowed_content_type(&content_type) {
            return Err(format!(
                "Unsupported non-text Content-Type '{content_type}' for '{current_url}'."
            ));
        }

        let (body_bytes, byte_truncated) =
            read_capped_body(resp, MAX_FETCH_BODY_BYTES, deadline)
                .await
                .map_err(|err| format!("Failed reading '{current_url}': {err}"))?;

        let raw_text = String::from_utf8_lossy(&body_bytes);
        let (title, extracted) = if is_html_content(&content_type, &raw_text) {
            extract_readable_html(&raw_text)
        } else {
            (None, normalize_plain_text(&raw_text))
        };

        let (content, char_truncated) = truncate_chars(&extracted, clamped_max_chars);

        return Ok(WebFetchResponse {
            url: initial_url.to_string(),
            final_url: current_url.to_string(),
            status: status.as_u16(),
            content_type,
            title,
            content,
            truncated: byte_truncated || char_truncated,
        });
    }

    Err(format!(
        "Too many redirects (exceeded {MAX_REDIRECT_HOPS} hops) fetching '{trimmed}'."
    ))
}

/// Extract document `<title>` and readable plain text from HTML, skipping non-content subtrees
/// and preferring `<article>` or `<main>` when substantial.
pub fn extract_readable_html(html: &str) -> (Option<String>, String) {
    let doc = Html::parse_document(html);

    let title = doc
        .select(&TITLE_SEL)
        .next()
        .map(|el| el.text().collect::<String>())
        .map(|s| collapse_inline_whitespace(&s))
        .filter(|s| !s.is_empty());

    if let Some(article_text) = extract_best_container(&doc, &ARTICLE_SEL) {
        if article_text.chars().count() >= MIN_PREFERRED_CONTAINER_CHARS {
            return (title, article_text);
        }
    }

    if let Some(main_text) = extract_best_container(&doc, &MAIN_SEL) {
        if main_text.chars().count() >= MIN_PREFERRED_CONTAINER_CHARS {
            return (title, main_text);
        }
    }

    let root = doc
        .select(&BODY_SEL)
        .next()
        .unwrap_or_else(|| doc.root_element());

    let stripped = extract_from_element(root, true);
    if !stripped.is_empty() {
        return (title, stripped);
    }

    let full = extract_from_element(root, false);
    (title, full)
}

fn extract_best_container(doc: &Html, selector: &Selector) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    for el in doc.select(selector) {
        let text = extract_from_element(el, false);
        let len = text.chars().count();
        if best.as_ref().is_none_or(|(best_len, _)| len > *best_len) {
            best = Some((len, text));
        }
    }
    best.map(|(_, text)| text)
}

enum WalkFrame<'a> {
    Element(ElementRef<'a>),
    Text(&'a str),
    Emit(&'static str),
    FinishHeading { level: usize, saved_pre_depth: usize },
    FinishListItem { saved_pre_depth: usize },
    FinishPre,
}

fn push_children_reversed<'a>(el: ElementRef<'a>, stack: &mut Vec<WalkFrame<'a>>) {
    for child in el.children().rev() {
        match child.value() {
            Node::Text(text) => stack.push(WalkFrame::Text(text)),
            Node::Element(_) => {
                if let Some(child_el) = ElementRef::wrap(child) {
                    stack.push(WalkFrame::Element(child_el));
                }
            }
            _ => {}
        }
    }
}

fn extract_from_element(root: ElementRef<'_>, skip_chrome: bool) -> String {
    let mut buffers: Vec<String> = vec![String::new()];
    let mut pre_depth: usize = 0;
    let mut stack: Vec<WalkFrame<'_>> = vec![WalkFrame::Element(root)];

    while let Some(frame) = stack.pop() {
        match frame {
            WalkFrame::Text(text) => {
                let out = buffers.last_mut().expect("at least root buffer");
                if pre_depth > 0 {
                    out.push_str(text);
                } else {
                    push_inline_text(out, text);
                }
            }
            WalkFrame::Emit(literal) => {
                buffers
                    .last_mut()
                    .expect("at least root buffer")
                    .push_str(literal);
            }
            WalkFrame::FinishHeading {
                level,
                saved_pre_depth,
            } => {
                pre_depth = saved_pre_depth;
                let inner = buffers.pop().expect("matching heading buffer");
                let cleaned = collapse_inline_whitespace(&inner);
                if !cleaned.is_empty() {
                    let out = buffers.last_mut().expect("at least root buffer");
                    out.push_str("\n\n");
                    for _ in 0..level {
                        out.push('#');
                    }
                    out.push(' ');
                    out.push_str(&cleaned);
                    out.push_str("\n\n");
                }
            }
            WalkFrame::FinishListItem { saved_pre_depth } => {
                pre_depth = saved_pre_depth;
                let inner = buffers.pop().expect("matching list item buffer");
                let cleaned = normalize_extracted_lines(&inner);
                if !cleaned.is_empty() {
                    let out = buffers.last_mut().expect("at least root buffer");
                    out.push_str("\n- ");
                    out.push_str(&cleaned);
                    out.push('\n');
                }
            }
            WalkFrame::FinishPre => {
                pre_depth = pre_depth.saturating_sub(1);
                let inner = buffers.pop().expect("matching pre buffer");
                if !inner.trim().is_empty() {
                    let out = buffers.last_mut().expect("at least root buffer");
                    out.push_str("\n\n");
                    out.push_str(&inner);
                    out.push_str("\n\n");
                }
            }
            WalkFrame::Element(el) => {
                let tag = el.value().name();

                if matches!(
                    tag,
                    "script" | "style" | "noscript" | "svg" | "template" | "iframe" | "head"
                ) {
                    continue;
                }

                if skip_chrome && matches!(tag, "nav" | "footer" | "aside") {
                    continue;
                }

                match tag {
                    "br" => {
                        buffers.last_mut().expect("at least root buffer").push('\n');
                        continue;
                    }
                    "hr" => {
                        buffers
                            .last_mut()
                            .expect("at least root buffer")
                            .push_str("\n\n---\n\n");
                        continue;
                    }
                    "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
                        if buffers.len() < MAX_SUB_BUFFER_DEPTH =>
                    {
                        let level = tag.as_bytes()[1].saturating_sub(b'0') as usize;
                        let saved_pre_depth = pre_depth;
                        pre_depth = 0;
                        buffers.push(String::new());
                        stack.push(WalkFrame::FinishHeading {
                            level,
                            saved_pre_depth,
                        });
                        push_children_reversed(el, &mut stack);
                        continue;
                    }
                    "li" if buffers.len() < MAX_SUB_BUFFER_DEPTH => {
                        let saved_pre_depth = pre_depth;
                        pre_depth = 0;
                        buffers.push(String::new());
                        stack.push(WalkFrame::FinishListItem { saved_pre_depth });
                        push_children_reversed(el, &mut stack);
                        continue;
                    }
                    "pre" if buffers.len() < MAX_SUB_BUFFER_DEPTH => {
                        pre_depth += 1;
                        buffers.push(String::new());
                        stack.push(WalkFrame::FinishPre);
                        push_children_reversed(el, &mut stack);
                        continue;
                    }
                    "td" | "th" => {
                        let out = buffers.last_mut().expect("at least root buffer");
                        if out
                            .rsplit('\n')
                            .next()
                            .is_some_and(|last_line| !last_line.trim().is_empty())
                        {
                            out.push_str(" | ");
                        }
                        push_children_reversed(el, &mut stack);
                        continue;
                    }
                    _ => {}
                }

                let is_paragraph_block = matches!(tag, "p" | "blockquote" | "section" | "article");
                let is_line_block = matches!(
                    tag,
                    "div"
                        | "tr"
                        | "ul"
                        | "ol"
                        | "li"
                        | "table"
                        | "header"
                        | "main"
                        | "figure"
                        | "figcaption"
                        | "dt"
                        | "dd"
                );

                if is_paragraph_block {
                    buffers
                        .last_mut()
                        .expect("at least root buffer")
                        .push_str("\n\n");
                    stack.push(WalkFrame::Emit("\n\n"));
                } else if is_line_block {
                    buffers.last_mut().expect("at least root buffer").push('\n');
                    stack.push(WalkFrame::Emit("\n"));
                }

                push_children_reversed(el, &mut stack);
            }
        }
    }

    let raw = buffers.pop().unwrap_or_default();
    normalize_extracted_lines(&raw)
}

fn push_inline_text(out: &mut String, text: &str) {
    let mut prev_space = out.ends_with([' ', '\t', '\n']);
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
}

fn normalize_extracted_lines(raw: &str) -> String {
    let normalized_newlines = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut out_lines: Vec<String> = Vec::new();
    let mut consecutive_empty = 0usize;

    for line in normalized_newlines.split('\n') {
        let collapsed = collapse_inline_whitespace(line);
        if collapsed.is_empty() {
            if !out_lines.is_empty() && consecutive_empty == 0 {
                out_lines.push(String::new());
                consecutive_empty = 1;
            }
        } else {
            out_lines.push(collapsed);
            consecutive_empty = 0;
        }
    }

    while out_lines.last().is_some_and(String::is_empty) {
        out_lines.pop();
    }

    out_lines.join("\n")
}

fn normalize_plain_text(raw: &str) -> String {
    let normalized_newlines = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut out_lines: Vec<&str> = Vec::new();
    let mut consecutive_empty = 0usize;

    for line in normalized_newlines.split('\n') {
        let trimmed_end = line.trim_end_matches([' ', '\t']);
        if trimmed_end.trim().is_empty() {
            if !out_lines.is_empty() && consecutive_empty == 0 {
                out_lines.push("");
                consecutive_empty = 1;
            }
        } else {
            out_lines.push(trimmed_end);
            consecutive_empty = 0;
        }
    }

    while out_lines.last().is_some_and(|l| l.is_empty()) {
        out_lines.pop();
    }

    out_lines.join("\n")
}

fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    let truncated = chars.next().is_some();
    (prefix, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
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

    #[test]
    fn test_parse_rss_items_handles_cdata_entities_cjk_html_dedup_and_limit() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0">
          <channel>
            <title>Bing Search</title>
            <ITEM>
              <Title><![CDATA[<b>Rust</b> &amp; Tauri 2.0 指南]]></Title>
              <LINK>https://example.com/rust-guide?lang=zh&amp;ref=1</LINK>
              <Description><![CDATA[<p>构建本地 <strong>Markdown</strong> 知识库 &amp; AI 助手。</p><p>支持中文搜索&#xFF01;</p>]]></Description>
              <pubDate>Mon, 20 Oct 2026 12:00:00 GMT</pubDate>
            </ITEM>
            <item>
              <title>Duplicate URL with trailing slash and fragment</title>
              <link>https://EXAMPLE.com/rust-guide?lang=zh&amp;ref=1#section</link>
              <description>Should be deduplicated</description>
            </item>
            <item>
              <title>Entities &quot;Quotes&quot; &amp; &apos;Apos&apos; &#65; &#x4E2D;&#25991;</title>
              <link>https://docs.rs/reqwest/</link>
              <description>&lt;b&gt;Fast&lt;/b&gt; HTTP client &lt;br/&gt; 5 &lt; 10 &amp; 10 &gt; 5</description>
              <PUBDATE>Tue, 21 Oct 2026 08:30:00 GMT</PUBDATE>
            </item>
            <item>
              <title>Unsafe javascript link</title>
              <link>javascript:alert(1)</link>
              <description>Must be skipped</description>
            </item>
            <item>
              <title>Unsafe file link</title>
              <link>file:///etc/passwd</link>
              <description>Must be skipped</description>
            </item>
            <item>
              <title></title>
              <link></link>
            </item>
            <item>
              <title>Third valid item: 中文标题 🚀</title>
              <link>https://example.org/third</link>
              <description>非 CDATA 中文 &lt;b&gt;加粗&lt;/b&gt; 摘要</description>
            </item>
          </channel>
        </rss>"#;

        let items = parse_rss_items(xml, 2);
        assert_eq!(items.len(), 2);

        assert_eq!(items[0].title, "Rust & Tauri 2.0 指南");
        assert_eq!(items[0].url, "https://example.com/rust-guide?lang=zh&ref=1");
        assert_eq!(
            items[0].snippet,
            "构建本地 Markdown 知识库 & AI 助手。 支持中文搜索！"
        );
        assert_eq!(
            items[0].published_at.as_deref(),
            Some("Mon, 20 Oct 2026 12:00:00 GMT")
        );

        assert_eq!(items[1].title, "Entities \"Quotes\" & 'Apos' A 中文");
        assert_eq!(items[1].url, "https://docs.rs/reqwest/");
        assert_eq!(items[1].snippet, "Fast HTTP client 5 < 10 & 10 > 5");
        assert_eq!(
            items[1].published_at.as_deref(),
            Some("Tue, 21 Oct 2026 08:30:00 GMT")
        );

        // With higher limit, third valid item (including raw non-CDATA CJK UTF-8 & emoji) is included
        // while invalid links & duplicates stay excluded.
        let all_items = parse_rss_items(xml, 10);
        assert_eq!(all_items.len(), 3);
        assert_eq!(all_items[2].title, "Third valid item: 中文标题 🚀");
        assert_eq!(all_items[2].url, "https://example.org/third");
        assert_eq!(all_items[2].snippet, "非 CDATA 中文 加粗 摘要");
    }

    #[test]
    fn test_extract_readable_html_prefers_article_and_skips_noise() {
        let article_body = "Rust enables fearless concurrency and memory safety without a garbage collector. ".repeat(4);
        let html = format!(
            r#"<!doctype html>
            <html>
              <head>
                <title>  Rust   Async   Guide  </title>
                <style>.hidden {{ display: none; }}</style>
                <script>console.log("head secret");</script>
              </head>
              <body>
                <nav>Home | Docs | Pricing</nav>
                <aside>Subscribe to newsletter!</aside>
                <article>
                  <h1>Async Rust Overview</h1>
                  <p>{article_body}</p>
                  <script>window.evil = "must not appear";</script>
                  <noscript>Enable JavaScript</noscript>
                  <svg><text>SVG Noise</text></svg>
                  <template><p>Template hidden</p></template>
                  <iframe>Iframe fallback</iframe>
                  <ul>
                    <li>Zero-cost futures</li>
                    <li>Tokio runtime</li>
                  </ul>
                </article>
                <footer>Copyright 2026</footer>
              </body>
            </html>"#
        );

        let (title, content) = extract_readable_html(&html);
        assert_eq!(title.as_deref(), Some("Rust Async Guide"));
        assert!(content.contains("# Async Rust Overview"));
        assert!(content.contains("Rust enables fearless concurrency"));
        assert!(content.contains("- Zero-cost futures"));
        assert!(content.contains("- Tokio runtime"));
        assert!(!content.contains("must not appear"));
        assert!(!content.contains("head secret"));
        assert!(!content.contains("display: none"));
        assert!(!content.contains("Enable JavaScript"));
        assert!(!content.contains("SVG Noise"));
        assert!(!content.contains("Template hidden"));
        assert!(!content.contains("Iframe fallback"));
        assert!(!content.contains("Home | Docs | Pricing"));
        assert!(!content.contains("Subscribe to newsletter"));
        assert!(!content.contains("Copyright 2026"));
    }

    #[test]
    fn test_extract_readable_html_body_fallback_and_utf8_truncation() {
        let html = r#"<html>
          <head><title>中文页面</title></head>
          <body>
            <nav>导航栏</nav>
            <div>
              <p>第一段：你好世界。</p>
              <p>第二段：包含表情 🚀 和中文字符。</p>
            </div>
            <footer>页脚信息</footer>
          </body>
        </html>"#;

        let (title, content) = extract_readable_html(html);
        assert_eq!(title.as_deref(), Some("中文页面"));
        assert!(content.contains("第一段：你好世界。"));
        assert!(content.contains("第二段：包含表情 🚀 和中文字符。"));
        assert!(!content.contains("导航栏"));
        assert!(!content.contains("页脚信息"));

        // UTF-8 char-safe truncation never panics on multi-byte characters.
        let (short, was_truncated) = truncate_chars(&content, 12);
        assert!(was_truncated);
        assert_eq!(short.chars().count(), 12);

        // If body ONLY contains chrome elements, fallback preserves them rather than returning empty.
        let chrome_only = "<html><body><nav>Only navigation text</nav></body></html>";
        let (_, chrome_content) = extract_readable_html(chrome_only);
        assert_eq!(chrome_content, "Only navigation text");
    }

    #[test]
    fn test_extract_readable_html_handles_deeply_nested_dom_without_stack_overflow() {
        let html = format!(
            "<html><head><title>Deep</title></head><body>{}<p>ok</p>{}</body></html>",
            "<div>".repeat(5_000),
            "</div>".repeat(5_000)
        );
        let (title, content) = extract_readable_html(&html);
        assert_eq!(title.as_deref(), Some("Deep"));
        assert_eq!(content, "ok");
    }

    #[test]
    fn test_parse_rss_items_handles_malformed_xml_and_edge_case_entities() {
        // Invalid/out-of-range/surrogate/NUL entities are preserved safely without panicking.
        let edge_entities = r#"<rss><channel>
          <item/>
          <items><item><title>Ignored wrapper</title></item></items>
          <item>
            <title>Edge &#0; &#xD800; &#xDFFF; &#x110000; &#999999999999; &#; &#x; OK</title>
            <link>https://example.com/edge</link>
            <description>Malformed &lt;div attr="unclosed and valid &#65;</description>
          </item>
          <item>
            <title><![CDATA[Unclosed CDATA without terminator
            <link>https://example.com/never-closed</link>
          </item>
        </channel></rss>"#;

        let items = parse_rss_items(edge_entities, 10);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].url, "https://example.com/edge");
        assert!(items[0].title.contains("&#0;"));
        assert!(items[0].title.contains("&#xD800;"));
        assert!(items[0].title.contains("&#x110000;"));
        assert!(items[0].title.contains("&#999999999999;"));
        assert!(items[0].title.contains("OK"));
        assert!(items[0].snippet.contains("valid A"));

        // Unclosed top-level CDATA, unclosed comments, and truncated tags never panic.
        assert!(parse_rss_items("<rss><channel><![CDATA[unclosed forever", 5).is_empty());
        assert!(parse_rss_items("<rss><channel><!-- unclosed comment forever", 5).is_empty());
        assert!(parse_rss_items("<rss><item><title><!-- unclosed inside item</item>", 5).is_empty());
        assert!(parse_rss_items("<rss><item attr=\"unclosed><title>X</title>", 5).is_empty());
        assert!(parse_rss_items("<rss><item><title>No close tag<link>https://a.test", 5).is_empty());
    }

    #[tokio::test]
    async fn test_web_fetch_blocks_ssrf_targets_and_redirect_hops() {
        let blocked_urls = [
            "file:///etc/passwd",
            "ftp://example.com/file.txt",
            "http://127.0.0.1/admin",
            "http://127.0.0.1:8080/secret",
            "http://localhost/admin",
            "http://localhost./admin",
            "http://sub.localhost/admin",
            "http://device.local/status",
            "http://metadata.internal/token",
            "http://10.0.0.1/internal",
            "http://169.254.169.254/latest/meta-data",
            "http://[::1]/secret",
            "http://[::ffff:127.0.0.1]/mapped",
            "http://0x7f000001/hex",
            "http://2130706433/int",
            "http://user:pass@example.com/",
            "http://user@example.com/private",
            "http://:secret@example.com/private",
        ];

        for target in blocked_urls {
            let res = web_fetch(target, None).await;
            assert!(
                res.is_err(),
                "expected SSRF block for '{target}', got {res:?}"
            );
            let err = res.unwrap_err();
            assert!(
                err.contains("Blocked URL"),
                "expected 'Blocked URL' error for '{target}', got: {err}"
            );
        }

        // Empty URL rejected cleanly.
        assert!(web_fetch("   ", None).await.is_err());

        // Real local TCP server returning 302 redirect to http://127.0.0.1:9/secret is blocked at hop!
        let (port, handle) = spawn_mock_http_server(|req| {
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            match path {
                "/redir-ssrf" => http_response(
                    "302 Found",
                    &[("Location", "http://127.0.0.1:9/secret")],
                    b"",
                ),
                "/redir-file" => http_response(
                    "302 Found",
                    &[("Location", "file:///etc/passwd")],
                    b"",
                ),
                "/redir-creds" => http_response(
                    "302 Found",
                    &[("Location", "http://user:pass@example.com/secret")],
                    b"",
                ),
                _ => http_response("200 OK", &[("Content-Type", "text/plain")], b"ok"),
            }
        })
        .await;

        let ctx = SsrfCheckContext {
            allowed_test_loopback_port: Some(port),
            test_dns_overrides: HashMap::new(),
        };

        let redir_ip = web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/redir-ssrf"), None, &ctx).await;
        assert!(
            redir_ip
                .as_ref()
                .is_err_and(|err| err.contains("Blocked URL")),
            "expected SSRF block on redirect to 127.0.0.1:9, got {redir_ip:?}"
        );

        let redir_scheme =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/redir-file"), None, &ctx).await;
        assert!(
            redir_scheme
                .as_ref()
                .is_err_and(|err| err.contains("Blocked URL")),
            "expected SSRF block on redirect to file://, got {redir_scheme:?}"
        );

        let redir_creds =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/redir-creds"), None, &ctx).await;
        assert!(
            redir_creds
                .as_ref()
                .is_err_and(|err| err.contains("embedded URL credentials")),
            "expected SSRF block on redirect to credentialed URL, got {redir_creds:?}"
        );

        // Dual-stack DNS answer containing any blocked IP is rejected.
        let mut mixed_ctx = ctx.clone();
        mixed_ctx.test_dns_overrides.insert(
            "dual-stack.example".to_string(),
            vec![
                SocketAddr::from(([93, 184, 216, 34], 80)),
                SocketAddr::from(([127, 0, 0, 1], 9)),
            ],
        );
        let mixed = web_fetch_with_ctx("http://dual-stack.example./", None, &mixed_ctx).await;
        assert!(mixed.as_ref().is_err_and(|err| err.contains("Blocked URL")));

        handle.abort();
    }

    #[tokio::test]
    async fn test_web_search_primary_success_and_fallback_on_failure() {
        // Empty query rejected cleanly.
        let empty = web_search("   ", None).await;
        assert_eq!(empty.unwrap_err(), "Search query must not be empty.");

        let rss_ok = br#"<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Fallback Result One</title>
            <link>https://example.com/one</link>
            <description>Found via fallback endpoint</description>
            <pubDate>Wed, 22 Oct 2026 09:00:00 GMT</pubDate>
          </item>
          <item>
            <title>Fallback Result Two</title>
            <link>https://example.com/two</link>
            <description>Second result</description>
          </item>
        </channel></rss>"#;

        let rss_empty =
            br#"<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel></channel></rss>"#;

        let fallback_hits = Arc::new(AtomicUsize::new(0));
        let fallback_hits_srv = fallback_hits.clone();

        let (port, handle) = spawn_mock_http_server(move |req| {
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            match path {
                "/primary-ok" => http_response(
                    "200 OK",
                    &[("Content-Type", "application/rss+xml; charset=utf-8")],
                    rss_ok,
                ),
                "/primary-500" => http_response("500 Internal Server Error", &[], b"boom"),
                "/fallback-ok" => {
                    fallback_hits_srv.fetch_add(1, Ordering::SeqCst);
                    http_response(
                        "200 OK",
                        &[("Content-Type", "application/rss+xml; charset=utf-8")],
                        rss_ok,
                    )
                }
                "/empty-rss" => http_response(
                    "200 OK",
                    &[("Content-Type", "application/rss+xml")],
                    rss_empty,
                ),
                _ => http_response("503 Service Unavailable", &[], b"down"),
            }
        })
        .await;

        // 1. Primary 200 RSS returns immediately without touching fallback.
        let primary_res = web_search_with_endpoints(
            "rust tauri",
            Some(1),
            &[
                ("bing-rss", format!("http://127.0.0.1:{port}/primary-ok")),
                ("bing-cn-rss", format!("http://127.0.0.1:{port}/fallback-ok")),
            ],
        )
        .await
        .unwrap();
        assert_eq!(primary_res.query, "rust tauri");
        assert_eq!(primary_res.source, "bing-rss");
        assert_eq!(primary_res.results.len(), 1);
        assert_eq!(primary_res.results[0].title, "Fallback Result One");
        assert_eq!(fallback_hits.load(Ordering::SeqCst), 0);

        // 2. Primary 500 falls back to secondary 200 RSS.
        let fallback_res = web_search_with_endpoints(
            "rust tauri",
            Some(6),
            &[
                ("bing-rss", format!("http://127.0.0.1:{port}/primary-500")),
                ("bing-cn-rss", format!("http://127.0.0.1:{port}/fallback-ok")),
            ],
        )
        .await
        .unwrap();
        assert_eq!(fallback_res.source, "bing-cn-rss");
        assert_eq!(fallback_res.results.len(), 2);
        assert_eq!(fallback_hits.load(Ordering::SeqCst), 1);

        // 3. Valid empty RSS across endpoints returns Ok with empty results.
        let empty_res = web_search_with_endpoints(
            "unmatched query",
            None,
            &[
                ("bing-rss", format!("http://127.0.0.1:{port}/empty-rss")),
                ("bing-cn-rss", format!("http://127.0.0.1:{port}/empty-rss")),
            ],
        )
        .await
        .unwrap();
        assert_eq!(empty_res.source, "bing-rss");
        assert!(empty_res.results.is_empty());

        // 4. All endpoints failing returns a clear Err.
        let all_fail = web_search_with_endpoints(
            "failing query",
            None,
            &[
                ("bing-rss", format!("http://127.0.0.1:{port}/primary-500")),
                ("bing-cn-rss", format!("http://127.0.0.1:{port}/down")),
            ],
        )
        .await;
        assert!(all_fail.is_err());

        handle.abort();
    }

    #[tokio::test]
    async fn test_web_fetch_end_to_end_html_truncation_binary_rejection_and_errors() {
        let long_para = "Readable paragraph content for truncation testing. ".repeat(30);
        let html_page = format!(
            r#"<!doctype html>
            <html>
              <head><title>Fetched Article</title></head>
              <body>
                <nav>Skip Nav</nav>
                <main>
                  <h1>Main Heading</h1>
                  <p>{long_para}</p>
                  <script>alert('ignore');</script>
                </main>
              </body>
            </html>"#
        );

        let (port, handle) = spawn_mock_http_server(move |req| {
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            match path {
                "/article" => http_response(
                    "200 OK",
                    &[("Content-Type", "text/html; charset=utf-8")],
                    html_page.as_bytes(),
                ),
                "/redirect-to-article" => {
                    http_response("302 Found", &[("Location", "/article")], b"")
                }
                "/data.json" => http_response(
                    "200 OK",
                    &[("Content-Type", "application/json")],
                    br#"{"name":"MyNotion","ok":true}"#,
                ),
                "/doc.pdf" => http_response(
                    "200 OK",
                    &[("Content-Type", "application/pdf")],
                    b"%PDF-1.7 binary content",
                ),
                "/missing" => http_response("404 Not Found", &[("Content-Type", "text/plain")], b"nope"),
                "/use-proxy" => http_response("305 Use Proxy", &[("Location", "/article")], b""),
                "/hop0" => http_response("302 Found", &[("Location", "/hop1")], b""),
                "/hop1" => http_response("302 Found", &[("Location", "/hop2")], b""),
                "/hop2" => http_response("302 Found", &[("Location", "/hop3")], b""),
                "/hop3" => http_response("302 Found", &[("Location", "/hop4")], b""),
                "/hop4" => http_response("302 Found", &[("Location", "/hop5")], b""),
                "/hop5" => http_response("302 Found", &[("Location", "/hop6")], b""),
                "/hop6" => http_response("200 OK", &[("Content-Type", "text/plain")], b"too deep"),
                "/huge" => {
                    let mut body = b"<html><head><title>Huge Page</title></head><body><p>".to_vec();
                    body.extend(vec![b'A'; MAX_FETCH_BODY_BYTES + 64 * 1024]);
                    body.extend_from_slice(b"</p></body></html>");
                    http_response("200 OK", &[("Content-Type", "text/html")], &body)
                }
                _ => http_response("500 Internal Server Error", &[], b"err"),
            }
        })
        .await;

        let mut overrides = HashMap::new();
        overrides.insert(
            "pinned.example".to_string(),
            vec![SocketAddr::from(([127, 0, 0, 1], port))],
        );
        let ctx = SsrfCheckContext {
            allowed_test_loopback_port: Some(port),
            test_dns_overrides: overrides,
        };

        // 1. HTML fetch with relative redirect & DNS pinning (including trailing dot).
        let fetched = web_fetch_with_ctx(
            &format!("http://pinned.example.:{port}/redirect-to-article"),
            Some(8_000),
            &ctx,
        )
        .await
        .unwrap();
        assert_eq!(fetched.status, 200);
        assert_eq!(
            fetched.final_url,
            format!("http://pinned.example.:{port}/article")
        );
        assert_eq!(fetched.title.as_deref(), Some("Fetched Article"));
        assert!(fetched.content.contains("# Main Heading"));
        assert!(!fetched.content.contains("Skip Nav"));
        assert!(!fetched.content.contains("alert('ignore')"));
        assert!(!fetched.truncated);

        // 2. max_chars truncation (clamped to min 500).
        let truncated = web_fetch_with_ctx(
            &format!("http://127.0.0.1:{port}/article"),
            Some(500),
            &ctx,
        )
        .await
        .unwrap();
        assert!(truncated.truncated);
        assert_eq!(truncated.content.chars().count(), 500);

        // 3. JSON content passes through cleanly without HTML parsing.
        let json_resp = web_fetch_with_ctx(
            &format!("http://127.0.0.1:{port}/data.json"),
            None,
            &ctx,
        )
        .await
        .unwrap();
        assert_eq!(json_resp.title, None);
        assert_eq!(json_resp.content, r#"{"name":"MyNotion","ok":true}"#);

        // 4. Binary application/pdf is rejected cleanly.
        let pdf_res =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/doc.pdf"), None, &ctx).await;
        assert!(
            pdf_res
                .as_ref()
                .is_err_and(|err| err.contains("application/pdf")),
            "expected PDF rejection, got {pdf_res:?}"
        );

        // 5. HTTP 404 returns error containing status code and URL.
        let not_found =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/missing"), None, &ctx).await;
        assert!(
            not_found
                .as_ref()
                .is_err_and(|err| err.contains("404") && err.contains("/missing")),
            "expected 404 error, got {not_found:?}"
        );

        // 6. Redirect loop/chain exceeding MAX_REDIRECT_HOPS (5) is rejected cleanly.
        let too_many =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/hop0"), None, &ctx).await;
        assert!(
            too_many
                .as_ref()
                .is_err_and(|err| err.contains("Too many redirects")),
            "expected redirect cap error, got {too_many:?}"
        );

        // 7. Response exceeding 1.5 MiB byte cap stops cleanly and sets truncated = true.
        let huge = web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/huge"), Some(24_000), &ctx)
            .await
            .unwrap();
        assert_eq!(huge.title.as_deref(), Some("Huge Page"));
        assert!(huge.truncated);
        assert_eq!(huge.content.chars().count(), 24_000);

        // 8. Non-redirect 3xx status (e.g., 305 Use Proxy) is NOT followed as a redirect.
        let use_proxy =
            web_fetch_with_ctx(&format!("http://127.0.0.1:{port}/use-proxy"), None, &ctx).await;
        assert!(
            use_proxy
                .as_ref()
                .is_err_and(|err| err.contains("305")),
            "expected 305 to not be followed as a redirect, got {use_proxy:?}"
        );

        handle.abort();
    }
}
