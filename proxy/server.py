#!/usr/bin/env python3
"""
Web Novel Browser — Lightweight Local Proxy Server (Plan B)

Supports:
  - kakuyomu.jp
  - ncode.syosetu.com
  - novel18.syosetu.com (automatically attaches Cookie: over18=yes)

Usage:
  python3 server.py --host 127.0.0.1 --port 8765 --token YOUR_SECRET_TOKEN

Environment variables:
  WNB_HOST            Bind host (default: 127.0.0.1)
  WNB_PORT            Bind port (default: 8765)
  WNB_TOKEN           Optional shared secret required in X-Proxy-Token header
  WNB_ALLOWED_ORIGIN  CORS Access-Control-Allow-Origin (default: *)
  WNB_CACHE_TTL       In-memory cache TTL in seconds (default: 60)
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from bs4 import BeautifulSoup, NavigableString, Tag

VERSION = "1.0.0"

ALLOWED_HOSTS = {
    "kakuyomu.jp",
    "ncode.syosetu.com",
    "novel18.syosetu.com",
}

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

ALLOWED_INLINE_TAGS = {"ruby", "rb", "rt", "rp", "em", "br", "span"}


class TTLCache:
    def __init__(self, ttl: int = 60, max_items: int = 128) -> None:
        self.ttl = max(0, ttl)
        self.max_items = max_items
        self._lock = threading.Lock()
        self._data: dict[str, tuple[float, Any]] = {}

    def get(self, key: str) -> Any | None:
        if self.ttl <= 0:
            return None
        now = time.time()
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return None
            expires_at, value = entry
            if now > expires_at:
                del self._data[key]
                return None
            return value

    def set(self, key: str, value: Any) -> None:
        if self.ttl <= 0:
            return
        now = time.time()
        with self._lock:
            if len(self._data) >= self.max_items:
                # Evict oldest item
                oldest = min(self._data.items(), key=lambda kv: kv[1][0])[0]
                del self._data[oldest]
            self._data[key] = (now + self.ttl, value)


def normalize_target_url(raw_url: str, page: int | None = None) -> tuple[str, urllib.parse.ParseResult]:
    raw_url = raw_url.strip()
    if not raw_url:
        raise ValueError("URL が空です。")
    if not re.match(r"^https?://", raw_url, re.IGNORECASE):
        raw_url = "https://" + raw_url

    parsed = urllib.parse.urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https"):
        raise ValueError("http または https の URL のみ対応しています。")
    if host not in ALLOWED_HOSTS:
        raise ValueError(
            f"未対応のドメインです: {host}（対応: {', '.join(sorted(ALLOWED_HOSTS))}）"
        )

    # Upgrade to https and strip fragment
    query = parsed.query
    if page is not None and page > 1 and host in ("ncode.syosetu.com", "novel18.syosetu.com"):
        qs = urllib.parse.parse_qs(query)
        qs["p"] = [str(page)]
        query = urllib.parse.urlencode(qs, doseq=True)

    normalized = urllib.parse.urlunparse(("https", host, parsed.path or "/", "", query, ""))
    return normalized, urllib.parse.urlparse(normalized)


def fetch_html(url: str) -> tuple[str, str]:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7",
        "Accept-Encoding": "gzip",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-User": "?1",
    }
    if host == "kakuyomu.jp":
        m = re.match(r"^/works/(\d+)/episodes/\d+", parsed.path)
        headers["Referer"] = f"https://{host}/works/{m.group(1)}" if m else f"https://{host}/"
    elif host in ("ncode.syosetu.com", "novel18.syosetu.com"):
        m = re.match(r"^/([a-zA-Z0-9]+)/\d+", parsed.path)
        headers["Referer"] = f"https://{host}/{m.group(1)}/" if m else f"https://{host}/"
    if host == "novel18.syosetu.com":
        headers["Cookie"] = "over18=yes"

    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            final_url = resp.geturl()
            final_host = (urllib.parse.urlparse(final_url).hostname or "").lower()
            if final_host not in ALLOWED_HOSTS:
                raise ValueError(f"リダイレクト先が許可ドメイン外です: {final_host}")
            raw_bytes = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                raw_bytes = gzip.decompress(raw_bytes)
            charset = resp.headers.get_content_charset() or "utf-8"
            try:
                text = raw_bytes.decode(charset, errors="replace")
            except LookupError:
                text = raw_bytes.decode("utf-8", errors="replace")
            return final_url, text
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"対象サイトから HTTP {e.code} エラーが返りました。") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"対象サイトへの接続に失敗しました: {e.reason}") from e


def sanitize_inline_node(node: Any) -> str:
    if isinstance(node, NavigableString):
        return html.escape(str(node))
    if not isinstance(node, Tag):
        return ""
    tag = node.name.lower()
    if tag in ("script", "style", "noscript"):
        return ""
    if tag == "br":
        return "<br>"
    inner = "".join(sanitize_inline_node(child) for child in node.children)
    if tag in ALLOWED_INLINE_TAGS:
        return f"<{tag}>{inner}</{tag}>"
    return inner


def extract_paragraphs(container: Tag | None) -> tuple[list[str], list[str]]:
    """Return (plain_paragraphs, safe_html_paragraphs)."""
    if container is None:
        return [], []
    p_tags = container.find_all("p")
    plain_list: list[str] = []
    html_list: list[str] = []

    if p_tags:
        for p in p_tags:
            safe = sanitize_inline_node(p).strip()
            plain = p.get_text("", strip=False).strip("\r\n")
            is_blank = (not plain.strip()) and (not safe or re.fullmatch(r"(?:<br>\s*)+", safe, re.IGNORECASE) is not None)
            if is_blank:
                # Preserve intentional blank line as a single spacer (collapse consecutive blank lines)
                if html_list and html_list[-1] != "":
                    html_list.append("")
                    plain_list.append("")
                continue
            html_list.append(safe)
            plain_list.append(plain)
    else:
        raw_html = sanitize_inline_node(container)
        for line in re.split(r"<br\s*/?>|\r?\n", raw_html):
            line_clean = line.strip()
            plain_line = BeautifulSoup(line_clean, "html.parser").get_text("", strip=False)
            html_list.append(line_clean)
            plain_list.append(plain_line)

    # Trim leading/trailing empty lines
    while html_list and html_list[0] == "":
        html_list.pop(0)
        plain_list.pop(0)
    while html_list and html_list[-1] == "":
        html_list.pop()
        plain_list.pop()
    return plain_list, html_list


def clean_text(el: Tag | None) -> str:
    if el is None:
        return ""
    return re.sub(r"\s+", " ", el.get_text(" ", strip=True)).strip()


# ---------------------------------------------------------------------------
# Kakuyomu Parser
# ---------------------------------------------------------------------------

def strip_trailing_date(text: str) -> str:
    cleaned = re.sub(r"\s*\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?\s*$", "", text)
    cleaned = re.sub(r"\s*\d{4}/\d{1,2}/\d{1,2}(?:\s*\d{1,2}:\d{2})?\s*$", "", cleaned)
    return cleaned.strip() or text.strip()


def parse_kakuyomu_work(url: str, soup: BeautifulSoup, work_id: str) -> dict[str, Any]:
    work_url = f"https://kakuyomu.jp/works/{work_id}"
    title = ""
    author = ""
    synopsis = ""
    episodes: list[dict[str, Any]] = []

    # 1) Try __NEXT_DATA__ (handles tableOfContents, tableOfContentsV2, parameterized Apollo keys)
    next_script = soup.find("script", id="__NEXT_DATA__")
    if next_script and next_script.string:
        try:
            data = json.loads(next_script.string)
            apollo = (
                data.get("props", {})
                .get("pageProps", {})
                .get("__APOLLO_STATE__", {})
            )
            work_obj = apollo.get(f"Work:{work_id}")
            if isinstance(work_obj, dict):
                title = work_obj.get("title") or ""
                synopsis = work_obj.get("introduction") or work_obj.get("catchphrase") or ""
                author_ref = work_obj.get("author", {})
                if isinstance(author_ref, dict) and "__ref" in author_ref:
                    author_obj = apollo.get(author_ref["__ref"], {})
                    author = author_obj.get("activityName") or author_obj.get("name") or ""

                toc_refs: list[Any] = []
                for k, v in work_obj.items():
                    if k.startswith("tableOfContents") and isinstance(v, list) and v:
                        toc_refs = v
                        break

                seen_ep_ids: set[str] = set()

                def collect_from_toc_obj(toc_obj: dict[str, Any]) -> None:
                    chapter_title = ""
                    chap_ref = toc_obj.get("chapter")
                    if isinstance(chap_ref, dict) and "__ref" in chap_ref:
                        chap_obj = apollo.get(chap_ref["__ref"], {})
                        chapter_title = chap_obj.get("title") or ""

                    ep_refs = toc_obj.get("episodeUnions") or toc_obj.get("episodes") or []
                    for ep_ref in ep_refs:
                        ep_obj = apollo.get(ep_ref.get("__ref", ""), {}) if isinstance(ep_ref, dict) else {}
                        ep_id = str(ep_obj.get("id") or "")
                        ep_title = ep_obj.get("title") or ""
                        if ep_id and ep_title and ep_id not in seen_ep_ids:
                            seen_ep_ids.add(ep_id)
                            episodes.append(
                                {
                                    "title": ep_title,
                                    "url": f"https://kakuyomu.jp/works/{work_id}/episodes/{ep_id}",
                                    "chapter": chapter_title,
                                    "publishedAt": ep_obj.get("publishedAt") or "",
                                }
                            )

                for toc_ref in toc_refs:
                    toc_obj = apollo.get(toc_ref.get("__ref", ""), {}) if isinstance(toc_ref, dict) else {}
                    if isinstance(toc_obj, dict):
                        collect_from_toc_obj(toc_obj)

                if not episodes:
                    for k, v in apollo.items():
                        if k.startswith("TableOfContentsChapter:") and isinstance(v, dict):
                            collect_from_toc_obj(v)

                if not episodes:
                    raw_eps = [
                        v for k, v in apollo.items()
                        if k.startswith("Episode:") and isinstance(v, dict) and v.get("id") and v.get("title")
                    ]
                    raw_eps.sort(key=lambda e: str(e.get("publishedAt") or ""))
                    for ep_obj in raw_eps:
                        ep_id = str(ep_obj["id"])
                        if ep_id not in seen_ep_ids:
                            seen_ep_ids.add(ep_id)
                            episodes.append(
                                {
                                    "title": ep_obj["title"],
                                    "url": f"https://kakuyomu.jp/works/{work_id}/episodes/{ep_id}",
                                    "chapter": "",
                                    "publishedAt": ep_obj.get("publishedAt") or "",
                                }
                            )
        except Exception:
            pass

    # 2) DOM fallback if __NEXT_DATA__ did not yield episodes
    if not title:
        h1 = soup.select_one("#workTitle a, #workTitle, h1")
        title = clean_text(h1) or "無題"
    if not author:
        author_el = soup.select_one("#workAuthor-activityName a, #workAuthor-activityName, a[href^='/users/']")
        author = clean_text(author_el)
    if not synopsis:
        syn_el = soup.select_one("#introduction, .widget-work-introduction")
        synopsis = clean_text(syn_el)

    if not episodes:
        seen: set[str] = set()
        current_chapter = ""
        for el in soup.select(".widget-toc-chapter, .widget-toc-episode a, a[href*='/episodes/']"):
            if "widget-toc-chapter" in (el.get("class") or []):
                current_chapter = clean_text(el)
                continue
            href = el.get("href") or ""
            if f"/works/{work_id}/episodes/" not in href:
                continue
            full_ep_url = urllib.parse.urljoin("https://kakuyomu.jp", href).split("?")[0]
            if full_ep_url in seen:
                continue
            seen.add(full_ep_url)
            ep_title_el = el.select_one(".widget-toc-episode-titleLabel")
            if ep_title_el:
                ep_title = clean_text(ep_title_el)
            else:
                parts = [
                    str(child) for child in el.descendants
                    if isinstance(child, NavigableString) and child.find_parent("time") is None
                ]
                ep_title = strip_trailing_date(re.sub(r"\s+", " ", "".join(parts)).strip())
            episodes.append(
                {
                    "title": ep_title or "無題",
                    "url": full_ep_url,
                    "chapter": current_chapter,
                    "publishedAt": "",
                }
            )

    return {
        "type": "work",
        "site": "kakuyomu",
        "workId": f"kakuyomu:{work_id}",
        "workUrl": work_url,
        "title": title,
        "author": author,
        "synopsis": synopsis,
        "episodes": episodes,
        "tocPage": 1,
        "tocTotalPages": 1,
        "nextTocPage": None,
    }


def parse_kakuyomu_episode(url: str, soup: BeautifulSoup, work_id: str) -> dict[str, Any]:
    work_url = f"https://kakuyomu.jp/works/{work_id}"

    ep_title = clean_text(soup.select_one(".widget-episodeTitle, header h1"))
    chapter_title = clean_text(soup.select_one(".chapterTitle, .widget-episodeTitle-chapter"))

    invalid_titles = {"閉じる", "戻る", "目次", "作品トップ", ""}
    work_title = ""
    for sel in ("#contentMain-header-workTitle a", "#contentMain-header-workTitle", "#workTitle a", "#workTitle"):
        cand = clean_text(soup.select_one(sel))
        if cand and cand not in invalid_titles:
            work_title = cand
            break
    if not work_title:
        for a in soup.select(f"a[href='/works/{work_id}']"):
            cand = clean_text(a)
            if cand and cand not in invalid_titles:
                work_title = cand
                break
    if not work_title:
        og_title = soup.find("meta", attrs={"property": "og:title"})
        if og_title and og_title.get("content"):
            parts = [p.strip() for p in og_title["content"].split(" - ") if p.strip() and p.strip() != "カクヨム"]
            if len(parts) >= 2 and parts[0] == ep_title:
                work_title = parts[1]
            elif parts:
                work_title = parts[-1]

    author_el = soup.select_one("#contentMain-header-author, a[href^='/users/']")
    author = clean_text(author_el)

    body_container = soup.select_one(".widget-episodeBody")
    plain_body, html_body = extract_paragraphs(body_container)

    prev_el = soup.select_one("#contentMain-previousEpisode a, a[id*='previousEpisode']")
    next_el = soup.select_one("#contentMain-readNextEpisode a, a[id*='readNextEpisode']")
    prev_url = urllib.parse.urljoin("https://kakuyomu.jp", prev_el["href"]) if prev_el and prev_el.get("href") else None
    next_url = urllib.parse.urljoin("https://kakuyomu.jp", next_el["href"]) if next_el and next_el.get("href") else None

    return {
        "type": "episode",
        "site": "kakuyomu",
        "workId": f"kakuyomu:{work_id}",
        "workUrl": work_url,
        "workTitle": work_title or "カクヨム作品",
        "author": author,
        "episodeUrl": url,
        "episodeTitle": ep_title or "無題",
        "chapterTitle": chapter_title,
        "body": plain_body,
        "bodyHtml": html_body,
        "preface": [],
        "prefaceHtml": [],
        "afterword": [],
        "afterwordHtml": [],
        "prevUrl": prev_url,
        "nextUrl": next_url,
        "episodeNumber": None,
    }


def parse_kakuyomu(url: str, html_text: str) -> dict[str, Any]:
    soup = BeautifulSoup(html_text, "html.parser")
    parsed = urllib.parse.urlparse(url)
    ep_match = re.match(r"^/works/(\d+)/episodes/(\d+)", parsed.path)
    if ep_match:
        return parse_kakuyomu_episode(url, soup, ep_match.group(1))

    work_match = re.match(r"^/works/(\d+)", parsed.path)
    if work_match:
        return parse_kakuyomu_work(url, soup, work_match.group(1))

    raise ValueError("カクヨムの作品トップまたはエピソードの URL を指定してください（例: https://kakuyomu.jp/works/...）。")


# ---------------------------------------------------------------------------
# Syosetu / Nocturne Parser
# ---------------------------------------------------------------------------

def parse_syosetu_episode(
    url: str,
    soup: BeautifulSoup,
    site: str,
    base_origin: str,
    ncode: str,
    ep_num: int | None,
) -> dict[str, Any]:
    work_url = f"{base_origin}/{ncode}/"

    # Episode title
    ep_title = clean_text(soup.select_one(".p-novel__title, .novel_subtitle"))

    # Work title
    work_title = ""
    for sel in (
        f".c-announce a[href='/{ncode}/']",
        f".contents1 a[href='/{ncode}/']",
        ".c-announce-box a",
        ".contents1 a",
    ):
        el = soup.select_one(sel)
        if el and clean_text(el):
            work_title = clean_text(el)
            break

    if not work_title:
        # Short story (短編) has title in .p-novel__title directly
        work_title = ep_title or ncode

    # Author
    author = ""
    for sel in (".p-novel__author a", ".p-novel__author", ".novel_writername a", ".novel_writername"):
        el = soup.select_one(sel)
        if el and clean_text(el):
            author = re.sub(r"^作者[：:]\s*", "", clean_text(el))
            break

    # Chapter title
    chapter_title = clean_text(soup.select_one(".chapter_title, .p-novel__chapter-title"))

    # Preface / Body / Afterword
    preface_el = soup.select_one(".p-novel__text--preface, #novel_p")
    afterword_el = soup.select_one(".p-novel__text--afterword, #novel_a")

    body_el = None
    for candidate in soup.select(".p-novel__text"):
        classes = set(candidate.get("class") or [])
        if "p-novel__text--preface" not in classes and "p-novel__text--afterword" not in classes:
            body_el = candidate
            break
    if body_el is None:
        body_el = soup.select_one(".p-novel__body, #novel_honbun")

    preface_plain, preface_html = extract_paragraphs(preface_el)
    body_plain, body_html = extract_paragraphs(body_el)
    afterword_plain, afterword_html = extract_paragraphs(afterword_el)

    # Prev / Next URLs
    prev_url = None
    next_url = None
    prev_el = soup.select_one("a.c-pager__item--before, a.c-pager__item--prev")
    next_el = soup.select_one("a.c-pager__item--next")
    if prev_el and prev_el.get("href"):
        prev_url = urllib.parse.urljoin(base_origin, prev_el["href"])
    if next_el and next_el.get("href"):
        next_url = urllib.parse.urljoin(base_origin, next_el["href"])

    # Fallback for older layout
    if not prev_url or not next_url:
        for a in soup.select(".novel_bn a"):
            txt = clean_text(a)
            href = a.get("href")
            if not href:
                continue
            if "前へ" in txt and not prev_url:
                prev_url = urllib.parse.urljoin(base_origin, href)
            elif "次へ" in txt and not next_url:
                next_url = urllib.parse.urljoin(base_origin, href)

    if not prev_url and ep_num and ep_num > 1:
        prev_url = f"{base_origin}/{ncode}/{ep_num - 1}/"

    return {
        "type": "episode",
        "site": site,
        "workId": f"{site}:{ncode}",
        "workUrl": work_url,
        "workTitle": work_title,
        "author": author,
        "episodeUrl": url,
        "episodeTitle": ep_title or work_title,
        "chapterTitle": chapter_title,
        "body": body_plain,
        "bodyHtml": body_html,
        "preface": preface_plain,
        "prefaceHtml": preface_html,
        "afterword": afterword_plain,
        "afterwordHtml": afterword_html,
        "prevUrl": prev_url,
        "nextUrl": next_url,
        "episodeNumber": ep_num,
    }


def parse_syosetu_work(
    url: str,
    soup: BeautifulSoup,
    site: str,
    base_origin: str,
    ncode: str,
) -> dict[str, Any]:
    work_url = f"{base_origin}/{ncode}/"

    title = clean_text(soup.select_one(".p-novel__title, .novel_title")) or ncode
    author_el = soup.select_one(".p-novel__author a, .p-novel__author, .novel_writername a, .novel_writername")
    author = re.sub(r"^作者[：:]\s*", "", clean_text(author_el)) if author_el else ""
    synopsis = clean_text(soup.select_one("#novel_ex, .p-novel__summary"))

    episodes: list[dict[str, Any]] = []
    current_chapter = ""

    # New layout (.p-eplist)
    eplist = soup.select_one(".p-eplist")
    if eplist:
        for child in eplist.children:
            if not isinstance(child, Tag):
                continue
            classes = set(child.get("class") or [])
            if "p-eplist__chapter-title" in classes:
                current_chapter = clean_text(child)
            elif "p-eplist__sublist" in classes:
                a = child.select_one("a.p-eplist__subtitle, a")
                if not a or not a.get("href"):
                    continue
                pub_el = child.select_one(".p-eplist__update")
                episodes.append(
                    {
                        "title": clean_text(a) or "無題",
                        "url": urllib.parse.urljoin(base_origin, a["href"]),
                        "chapter": current_chapter,
                        "publishedAt": clean_text(pub_el),
                    }
                )
    else:
        # Legacy layout (.index_box)
        index_box = soup.select_one(".index_box")
        if index_box:
            for child in index_box.children:
                if not isinstance(child, Tag):
                    continue
                classes = set(child.get("class") or [])
                if "chapter_title" in classes:
                    current_chapter = clean_text(child)
                elif "novel_sublist2" in classes:
                    a = child.select_one("a")
                    if not a or not a.get("href"):
                        continue
                    pub_el = child.select_one(".long_update")
                    episodes.append(
                        {
                            "title": clean_text(a) or "無題",
                            "url": urllib.parse.urljoin(base_origin, a["href"]),
                            "chapter": current_chapter,
                            "publishedAt": clean_text(pub_el),
                        }
                    )

    # Pagination
    qs = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    try:
        toc_page = max(1, int(qs.get("p", ["1"])[0]))
    except ValueError:
        toc_page = 1

    toc_total_pages = toc_page
    next_toc_page = None

    next_pager = soup.select_one("a.c-pager__item--next")
    if next_pager and next_pager.get("href"):
        m = re.search(r"[?&]p=(\d+)", next_pager["href"])
        if m:
            next_toc_page = int(m.group(1))
            toc_total_pages = max(toc_total_pages, next_toc_page)

    last_pager = soup.select_one("a.c-pager__item--last")
    if last_pager and last_pager.get("href"):
        m = re.search(r"[?&]p=(\d+)", last_pager["href"])
        if m:
            toc_total_pages = max(toc_total_pages, int(m.group(1)))

    return {
        "type": "work",
        "site": site,
        "workId": f"{site}:{ncode}",
        "workUrl": work_url,
        "title": title,
        "author": author,
        "synopsis": synopsis,
        "episodes": episodes,
        "tocPage": toc_page,
        "tocTotalPages": toc_total_pages,
        "nextTocPage": next_toc_page,
    }


def parse_syosetu(url: str, html_text: str) -> dict[str, Any]:
    soup = BeautifulSoup(html_text, "html.parser")
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    site = "nocturne" if host == "novel18.syosetu.com" else "syosetu"
    base_origin = f"https://{host}"

    # Check if age gate somehow blocked it
    if soup.select_one(".p-age-check, #age_check") or "年齢確認" in (soup.title.string if soup.title and soup.title.string else ""):
        raise RuntimeError("年齢確認ページが返されました（Cookie: over18=yes の付与を確認してください）。")

    ep_match = re.match(r"^/([a-zA-Z0-9]+)/(\d+)/?$", parsed.path)
    if ep_match:
        return parse_syosetu_episode(
            url, soup, site, base_origin, ep_match.group(1).lower(), int(ep_match.group(2))
        )

    work_match = re.match(r"^/([a-zA-Z0-9]+)/?$", parsed.path)
    if work_match:
        ncode = work_match.group(1).lower()
        # Detect short story (短編: body exists directly on /<ncode>/)
        has_eplist = soup.select_one(".p-eplist, .index_box") is not None
        has_body = soup.select_one(".p-novel__body, .p-novel__text, #novel_honbun") is not None
        if has_body and not has_eplist:
            return parse_syosetu_episode(url, soup, site, base_origin, ncode, 1)
        return parse_syosetu_work(url, soup, site, base_origin, ncode)

    raise ValueError("なろう／ノクターンの作品トップまたはエピソードの URL を指定してください（例: https://ncode.syosetu.com/n1234ab/）。")


def fetch_and_parse(raw_url: str, page: int | None = None) -> dict[str, Any]:
    target_url, parsed = normalize_target_url(raw_url, page=page)
    final_url, html_text = fetch_html(target_url)
    host = (urllib.parse.urlparse(final_url).hostname or "").lower()
    if host == "kakuyomu.jp":
        return parse_kakuyomu(final_url, html_text)
    if host in ("ncode.syosetu.com", "novel18.syosetu.com"):
        return parse_syosetu(final_url, html_text)
    raise ValueError(f"未対応のドメインです: {host}")


# ---------------------------------------------------------------------------
# HTTP Server
# ---------------------------------------------------------------------------

def make_handler(token: str, allowed_origin: str, cache: TTLCache):
    class ProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send_cors_headers(self) -> None:
            origin = self.headers.get("Origin")
            if allowed_origin == "*" and origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            else:
                self.send_header("Access-Control-Allow-Origin", allowed_origin)
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Proxy-Token, Authorization")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "86400")

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _check_auth(self) -> bool:
            if not token:
                return True
            hdr = self.headers.get("X-Proxy-Token", "").strip()
            if hdr == token:
                return True
            auth = self.headers.get("Authorization", "").strip()
            if auth.lower().startswith("bearer ") and auth[7:].strip() == token:
                return True
            return False

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "web-novel-browser-proxy",
                        "version": VERSION,
                        "endpoints": ["/api/health", "/api/fetch?url=..."],
                    },
                )
                return

            if not self._check_auth():
                self._send_json(401, {"ok": False, "error": "認証トークンが一致しません。設定画面のトークンを確認してください。"})
                return

            if path == "/api/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "version": VERSION,
                        "sites": sorted(ALLOWED_HOSTS),
                        "authRequired": bool(token),
                    },
                )
                return

            if path == "/api/fetch":
                raw_url = (qs.get("url") or [""])[0]
                page_str = (qs.get("page") or [""])[0]
                refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                page = None
                if page_str:
                    try:
                        page = max(1, int(page_str))
                    except ValueError:
                        self._send_json(400, {"ok": False, "error": "page パラメータは整数で指定してください。"})
                        return

                cache_key = f"{raw_url}|p={page or 1}"
                if not refresh:
                    cached = cache.get(cache_key)
                    if cached is not None:
                        self._send_json(200, {"ok": True, "cached": True, "data": cached})
                        return

                try:
                    data = fetch_and_parse(raw_url, page=page)
                    cache.set(cache_key, data)
                    self._send_json(200, {"ok": True, "cached": False, "data": data})
                except ValueError as e:
                    self._send_json(400, {"ok": False, "error": str(e)})
                except RuntimeError as e:
                    self._send_json(502, {"ok": False, "error": str(e)})
                except Exception as e:
                    self._send_json(500, {"ok": False, "error": f"解析エラー: {e}"})
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def log_message(self, format: str, *args: Any) -> None:
            sys.stderr.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {self.address_string()} - {format % args}\n")

    return ProxyHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Web Novel Browser local proxy server")
    parser.add_argument("--host", default=os.environ.get("WNB_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("WNB_PORT", "8765")))
    parser.add_argument("--token", default=os.environ.get("WNB_TOKEN", ""))
    parser.add_argument("--allowed-origin", default=os.environ.get("WNB_ALLOWED_ORIGIN", "*"))
    parser.add_argument("--cache-ttl", type=int, default=int(os.environ.get("WNB_CACHE_TTL", "60")))
    args = parser.parse_args()

    cache = TTLCache(ttl=args.cache_ttl)
    handler = make_handler(args.token, args.allowed_origin, cache)
    server = ThreadingHTTPServer((args.host, args.port), handler)

    print(f"Web Novel Browser Proxy v{VERSION}")
    print(f"  Listening : http://{args.host}:{args.port}")
    print(f"  Auth      : {'ENABLED (X-Proxy-Token required)' if args.token else 'DISABLED (set --token or WNB_TOKEN for safety)'}")
    print(f"  Allowed   : {', '.join(sorted(ALLOWED_HOSTS))}")
    print("  Press Ctrl+C to stop.")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping proxy server...")
        server.server_close()


if __name__ == "__main__":
    main()
