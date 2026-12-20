"""Multi-source web research for news, fact-checking and deeper answers.

The model gets several real pages with excerpts rather than a single search
snippet, so it can compare sources and say when they disagree instead of
inventing a confident answer.
"""

from __future__ import annotations

import html
import ipaddress
import re
import socket
import urllib.parse
from html.parser import HTMLParser
from typing import Any

# This exact string matters: DuckDuckGo serves a bot challenge (202, no
# results) for some shorter Chrome tokens, so keep the full, working form.
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _remote_url_allowed(url: str) -> bool:
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    host = parsed.hostname.lower()
    if host in {"localhost", "localhost.localdomain"}:
        return False
    try:
        addresses = [ipaddress.ip_address(host)]
    except ValueError:
        try:
            resolved = socket.getaddrinfo(host, parsed.port, type=socket.SOCK_STREAM)
        except (socket.gaierror, OSError, OverflowError):
            return False
        addresses = []
        for item in resolved:
            try:
                addresses.append(ipaddress.ip_address(item[4][0]))
            except (ValueError, TypeError, IndexError):
                return False
    return bool(addresses) and all(
        not (
            address.is_loopback
            or address.is_private
            or address.is_link_local
            or address.is_reserved
            or address.is_multicast
            or address.is_unspecified
        )
        for address in addresses
    )


class _VisibleText(HTMLParser):
    """Pull readable text out of a page, skipping scripts and styling."""

    SKIP = {"script", "style", "noscript", "svg", "template", "iframe"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skipping = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self.SKIP:
            self._skipping += 1
        elif tag in {"p", "div", "br", "li", "h1", "h2", "h3", "article", "section", "tr"}:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self.SKIP and self._skipping:
            self._skipping -= 1

    def handle_data(self, data: str) -> None:
        if not self._skipping and data.strip():
            self.parts.append(data)


def _extract_text(markup: str, limit: int = 1400) -> str:
    parser = _VisibleText()
    try:
        parser.feed(markup)
    except Exception:
        pass
    raw = "".join(parser.parts)
    text = re.sub(r"[ \t]+", " ", raw)
    text = re.sub(r"\s*\n\s*", "\n", text)
    text = re.sub(r"\n{2,}", "\n", text).strip()
    return text[:limit]


async def _search(query: str) -> list[dict[str, str]]:
    from aiohttp import ClientSession, ClientTimeout

    import urllib.parse

    url = f"https://html.duckduckgo.com/html/?q={urllib.parse.quote_plus(query)}"
    async with ClientSession(timeout=ClientTimeout(total=15)) as session:
        async with session.get(url, headers={"User-Agent": USER_AGENT}) as response:
            response.raise_for_status()
            content = await response.text()
    pattern = re.compile(
        r'<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>'
        r"[\s\S]*?<a[^>]+class=\"[^\"]*result__snippet[^\"]*\"[^>]*>(.*?)</a>",
        re.IGNORECASE,
    )

    def clean(value: str) -> str:
        return html.unescape(re.sub(r"<[^>]+>", "", value)).strip()

    results: list[dict[str, str]] = []
    for match in pattern.finditer(content):
        results.append(
            {
                "title": clean(match.group(2)),
                "url": clean(match.group(1)),
                "snippet": clean(match.group(3)),
            }
        )
        if len(results) >= 8:
            break
    return results


async def _fetch(url: str) -> str:
    from aiohttp import ClientSession, ClientTimeout

    if not _remote_url_allowed(url):
        return ""
    async with ClientSession(timeout=ClientTimeout(total=12)) as session:
        async with session.get(
            url,
            headers={"User-Agent": USER_AGENT},
            allow_redirects=False,
        ) as response:
            if response.status in {301, 302, 303, 307, 308}:
                location = response.headers.get("Location", "")
                redirect = urllib.parse.urljoin(str(response.url), location)
                if not _remote_url_allowed(redirect):
                    return ""
                async with session.get(
                    redirect,
                    headers={"User-Agent": USER_AGENT},
                    allow_redirects=False,
                ) as redirect_response:
                    if redirect_response.status >= 400:
                        return ""
                    content_type = redirect_response.headers.get("Content-Type", "")
                    if "text/html" not in content_type and "text/plain" not in content_type:
                        return ""
                    return _extract_text(await redirect_response.text())
            if response.status >= 400:
                return ""
            content_type = response.headers.get("Content-Type", "")
            if "text/html" not in content_type and "text/plain" not in content_type:
                return ""
            return _extract_text(await response.text())


async def _news_search(query: str, limit: int = 6) -> list[dict[str, str]]:
    """Google News RSS: structured, keyless, and reliable when search HTML
    comes back as a bot challenge or simply has no result markup."""
    import urllib.parse
    import xml.etree.ElementTree as ET

    from aiohttp import ClientSession, ClientTimeout

    url = (
        "https://news.google.com/rss/search?q="
        + urllib.parse.quote_plus(query)
        + "&hl=en-US&gl=US&ceid=US:en"
    )
    async with ClientSession(timeout=ClientTimeout(total=15)) as session:
        async with session.get(url, headers={"User-Agent": USER_AGENT}) as response:
            response.raise_for_status()
            raw = await response.text()
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return []
    rows: list[dict[str, str]] = []
    for item in root.iter("item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        if not title or not link:
            continue
        source = item.find("source")
        source_name = (source.text or "").strip() if source is not None else ""
        published = (item.findtext("pubDate") or "").strip()
        rows.append(
            {
                "title": title,
                "url": link,
                "snippet": " · ".join(part for part in (source_name, published) if part),
            }
        )
        if len(rows) >= limit:
            break
    return rows


async def research(query: str, sources: int = 3) -> list[dict[str, str]]:
    """Search, then read the top few pages. Returns title/url/excerpt rows."""
    clean_query = " ".join(str(query or "").split())
    if not clean_query:
        raise ValueError("A research query is required.")
    wanted = max(1, min(int(sources or 3), 5))
    results = await _search(clean_query)
    if not results:
        # Search HTML may be rate-limited or challenged; news RSS always answers.
        results = await _news_search(clean_query, wanted + 3)
    if not results:
        return []
    picked = results[:wanted]
    rows: list[dict[str, str]] = []
    for result in picked:
        excerpt = ""
        try:
            excerpt = await _fetch(result["url"])
        except Exception:
            excerpt = ""
        rows.append(
            {
                "title": result["title"],
                "url": result["url"],
                "snippet": result["snippet"],
                "excerpt": excerpt or result["snippet"],
            }
        )
    return rows
