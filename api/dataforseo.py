"""Parameterized DataForSEO API client and mention analysis helpers."""

from __future__ import annotations

import re
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import requests
from requests.auth import HTTPBasicAuth


BASE_URL = "https://api.dataforseo.com/v3"

PLATFORMS: List[Tuple[str, str]] = [
    ("google", "Google AI Mode"),
    ("chat_gpt", "ChatGPT"),
    ("perplexity", "Perplexity"),
    ("gemini", "Gemini"),
    ("claude", "Claude"),
]

PLATFORM_LABELS: Dict[str, str] = dict(PLATFORMS)

LLM_MODEL_MAP: Dict[str, str] = {
    "chat_gpt": "gpt-4.1-mini",
    "perplexity": "sonar",
    "gemini": "gemini-2.0-flash",
    "claude": "claude-haiku-4-5",
}

AUTH_ERROR_CODES = {40100, 40101, 40300}
RATE_LIMIT_CODES = {40202, 42900}

_DOMAIN_PATTERN = re.compile(
    r"\b(?:https?://)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{1,63})+\.[a-z]{2,24}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,15})\b",
    re.IGNORECASE,
)

_NON_DOMAIN_TLDS = {
    "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "pdf", "csv",
    "json", "xml", "html", "css", "js", "py", "md", "txt", "zip",
}


class DataForSeoAuthError(Exception):
    """Raised when DataForSEO rejects the provided API credentials."""


class DataForSeoConnectionError(Exception):
    """Raised when the DataForSEO API cannot be reached."""


def normalize_domain(domain: str) -> str:
    """Normalize a domain or URL to bare lowercase hostname without www."""
    raw = (domain or "").strip().lower()
    if not raw:
        return ""
    if "://" in raw:
        parsed = urlparse(raw)
        host = parsed.netloc or parsed.path
    else:
        host = raw.split("/")[0].split("?")[0].split("#")[0]
    if host.startswith("www."):
        host = host[4:]
    return host.strip(".")


def find_line_position(text: str, terms: List[str]) -> Optional[int]:
    """Return the 1-based line number of the first non-empty line matching any term."""
    clean_terms = [t.strip().lower() for t in terms if t and t.strip()]
    if not text or not clean_terms:
        return None
    non_empty_lines = [line.strip() for line in text.splitlines() if line.strip()]
    for idx, line in enumerate(non_empty_lines, start=1):
        low = line.lower()
        if any(term in low for term in clean_terms):
            return idx
    return None


def detect_brand_mention(
    text: str,
    brand_domain: str,
    brand_name: str,
) -> Tuple[Optional[bool], Optional[int]]:
    """Check case-insensitively whether brand_domain or brand_name appears in text."""
    if not text or not text.strip():
        return None, None
    norm_domain = normalize_domain(brand_domain)
    terms = []
    if norm_domain:
        terms.append(norm_domain)
    if brand_domain and brand_domain.strip().lower() != norm_domain:
        terms.append(brand_domain.strip().lower())
    if brand_name and brand_name.strip():
        terms.append(brand_name.strip().lower())

    low_text = text.lower()
    if any(term in low_text for term in terms):
        pos = find_line_position(text, terms)
        return True, pos
    return False, None


def detect_competitor_mentions(
    text: str,
    competitors: List[str],
) -> Dict[str, Optional[int]]:
    """Return a mapping of competitor domain -> 1-based line position if mentioned."""
    found: Dict[str, Optional[int]] = {}
    if not text or not text.strip():
        return found
    low_text = text.lower()
    for comp in competitors:
        norm = normalize_domain(comp)
        if not norm:
            continue
        if norm in low_text:
            found[norm] = find_line_position(text, [norm])
    return found


def compute_share_of_voice(
    results: List[Dict[str, Any]],
    brand_domain: str,
    brand_name: str,
    competitors: List[str],
) -> List[Dict[str, Any]]:
    """Compute total_mentions, avg_position, and share_of_voice locally from collected responses."""
    total_checks = len(results)
    norm_brand = normalize_domain(brand_domain)
    tracked: List[Tuple[str, List[str]]] = []

    brand_terms = [t for t in [norm_brand, (brand_name or "").strip().lower()] if t]
    if norm_brand:
        tracked.append((norm_brand, brand_terms))

    seen = {norm_brand} if norm_brand else set()
    for comp in competitors:
        norm_comp = normalize_domain(comp)
        if norm_comp and norm_comp not in seen:
            seen.add(norm_comp)
            tracked.append((norm_comp, [norm_comp]))

    metrics: List[Dict[str, Any]] = []
    for domain, terms in tracked:
        mention_count = 0
        positions: List[int] = []
        for row in results:
            text = row.get("ai_response_text") or ""
            if not text.strip():
                continue
            low = text.lower()
            if any(term in low for term in terms):
                mention_count += 1
                pos = find_line_position(text, terms)
                if pos is not None:
                    positions.append(pos)

        avg_pos = round(sum(positions) / len(positions), 2) if positions else None
        sov = round((mention_count / total_checks) * 100.0, 1) if total_checks > 0 else 0.0
        metrics.append(
            {
                "domain": domain,
                "total_mentions": mention_count,
                "avg_position": avg_pos,
                "share_of_voice": sov,
                "is_brand": domain == norm_brand,
            }
        )

    metrics.sort(key=lambda m: (-m["total_mentions"], not m["is_brand"], m["domain"]))
    return metrics


def extract_top_domains(
    results: List[Dict[str, Any]],
    brand_domain: str,
    limit: int = 10,
) -> List[Dict[str, Any]]:
    """Scan all AI responses and cited URLs to rank the most frequently mentioned domains."""
    norm_brand = normalize_domain(brand_domain)
    counts: Dict[str, int] = {}

    for row in results:
        seen_in_row = set()
        text = row.get("ai_response_text") or ""
        for match in _DOMAIN_PATTERN.findall(text):
            dom = normalize_domain(match)
            if not dom or "." not in dom:
                continue
            tld = dom.rsplit(".", 1)[-1]
            if tld in _NON_DOMAIN_TLDS:
                continue
            seen_in_row.add(dom)

        for url in row.get("sources_cited") or []:
            dom = normalize_domain(str(url))
            if dom and "." in dom:
                seen_in_row.add(dom)

        for dom in seen_in_row:
            counts[dom] = counts.get(dom, 0) + 1

    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
    return [
        {
            "domain": dom,
            "count": cnt,
            "is_brand": dom == norm_brand,
        }
        for dom, cnt in ranked
    ]


class DataForSeoClient:
    """HTTP client for DataForSEO SERP AI Mode and LLM Responses APIs."""

    def __init__(self, login: str, password: str, timeout: int = 120) -> None:
        self.auth = HTTPBasicAuth(login.strip(), password)
        self.timeout = timeout
        self.session = requests.Session()
        self.session.auth = self.auth
        self.session.headers.update({"Content-Type": "application/json"})

    def verify_credentials(self) -> None:
        """Verify credentials via the lightweight DataForSEO user_data endpoint."""
        url = f"{BASE_URL}/appendix/user_data"
        try:
            resp = self.session.get(url, timeout=20)
        except requests.RequestException as exc:
            raise DataForSeoConnectionError(
                f"Could not connect to DataForSEO API: {exc}"
            ) from exc

        if resp.status_code in (401, 403):
            raise DataForSeoAuthError(
                "DataForSEO authentication failed. Check your login and password."
            )
        try:
            data = resp.json()
        except ValueError:
            if not resp.ok:
                raise DataForSeoConnectionError(
                    f"DataForSEO returned HTTP {resp.status_code}."
                )
            return

        status_code = data.get("status_code")
        if status_code in AUTH_ERROR_CODES:
            raise DataForSeoAuthError(
                "DataForSEO authentication failed. Check your login and password."
            )

    def _post_with_retries(
        self,
        endpoint: str,
        payload: List[Dict[str, Any]],
        status_callback: Optional[Callable[[str], None]] = None,
    ) -> Dict[str, Any]:
        """POST to DataForSEO with rate-limit backoff (3 retries) and timeout retry (1 retry)."""
        url = f"{BASE_URL}/{endpoint.lstrip('/')}"
        rate_retries = 0
        timeout_retries = 0

        while True:
            try:
                resp = self.session.post(url, json=payload, timeout=self.timeout)
            except requests.Timeout as exc:
                if timeout_retries < 1:
                    timeout_retries += 1
                    if status_callback:
                        status_callback("Request timed out, retrying...")
                    continue
                raise RuntimeError(f"Request timed out after retry: {exc}") from exc
            except requests.RequestException as exc:
                raise RuntimeError(f"Network error: {exc}") from exc

            if resp.status_code in (401, 403):
                raise DataForSeoAuthError(
                    "DataForSEO authentication failed. Check your login and password."
                )

            if resp.status_code == 429:
                if rate_retries < 3:
                    wait_seconds = 2 ** (rate_retries + 1)
                    rate_retries += 1
                    if status_callback:
                        status_callback("Rate limited, retrying...")
                    time.sleep(wait_seconds)
                    continue
                raise RuntimeError("Rate limit exceeded after 3 retries (HTTP 429).")

            if not resp.ok:
                raise RuntimeError(
                    f"HTTP {resp.status_code}: {resp.text[:200]}"
                )

            try:
                data = resp.json()
            except ValueError as exc:
                raise RuntimeError("Invalid JSON response from DataForSEO.") from exc

            root_code = data.get("status_code")
            if root_code in AUTH_ERROR_CODES:
                raise DataForSeoAuthError(
                    "DataForSEO authentication failed. Check your login and password."
                )
            if root_code in RATE_LIMIT_CODES:
                if rate_retries < 3:
                    wait_seconds = 2 ** (rate_retries + 1)
                    rate_retries += 1
                    if status_callback:
                        status_callback("Rate limited, retrying...")
                    time.sleep(wait_seconds)
                    continue
                raise RuntimeError(
                    f"Rate limit exceeded (DataForSEO code {root_code})."
                )

            return data

    @staticmethod
    def _parse_google_ai_mode(data: Dict[str, Any]) -> Tuple[str, List[str], Optional[str]]:
        """Extract markdown text and cited reference URLs from Google AI Mode response."""
        tasks = data.get("tasks") or []
        if not tasks:
            return "", [], "No tasks returned by DataForSEO."

        task = tasks[0]
        task_code = task.get("status_code")
        if task_code in AUTH_ERROR_CODES:
            raise DataForSeoAuthError(
                "DataForSEO authentication failed. Check your login and password."
            )
        if task_code and task_code >= 40000:
            return "", [], task.get("status_message") or f"API error {task_code}"

        results = task.get("result") or []
        if not results:
            return "", [], None

        items = results[0].get("items") or []
        if not items:
            return "", [], None

        markdown_parts: List[str] = []
        urls: List[str] = []
        seen_urls = set()

        for item in items:
            if not isinstance(item, dict):
                continue
            md = item.get("markdown")
            if md and isinstance(md, str):
                markdown_parts.append(md.strip())
            refs = item.get("references") or []
            for ref in refs:
                if isinstance(ref, dict):
                    url = ref.get("url")
                elif isinstance(ref, str):
                    url = ref
                else:
                    url = None
                if url and url not in seen_urls:
                    seen_urls.add(url)
                    urls.append(url)

        full_text = "\n\n".join(p for p in markdown_parts if p)
        return full_text, urls, None

    @staticmethod
    def _parse_llm_response(data: Dict[str, Any]) -> Tuple[str, List[str], Optional[str]]:
        """Extract sections[].text and sections[].annotations[].url from LLM Responses API."""
        tasks = data.get("tasks") or []
        if not tasks:
            return "", [], "No tasks returned by DataForSEO."

        task = tasks[0]
        task_code = task.get("status_code")
        if task_code in AUTH_ERROR_CODES:
            raise DataForSeoAuthError(
                "DataForSEO authentication failed. Check your login and password."
            )
        if task_code and task_code >= 40000:
            return "", [], task.get("status_message") or f"API error {task_code}"

        results = task.get("result") or []
        if not results:
            return "", [], None

        items = results[0].get("items") or []
        if not items:
            return "", [], None

        text_parts: List[str] = []
        urls: List[str] = []
        seen_urls = set()

        for item in items:
            if not isinstance(item, dict):
                continue
            sections = item.get("sections") or []
            for section in sections:
                if not isinstance(section, dict):
                    continue
                sec_text = section.get("text")
                if sec_text and isinstance(sec_text, str):
                    text_parts.append(sec_text.strip())
                annotations = section.get("annotations") or []
                for ann in annotations:
                    if isinstance(ann, dict):
                        url = ann.get("url")
                    elif isinstance(ann, str):
                        url = ann
                    else:
                        url = None
                    if url and url not in seen_urls:
                        seen_urls.add(url)
                        urls.append(url)

        full_text = "\n\n".join(p for p in text_parts if p)
        return full_text, urls, None

    def query_platform(
        self,
        platform: str,
        keyword: str,
        country: str,
        language: str,
        brand_domain: str,
        brand_name: str,
        competitors: List[str],
        status_callback: Optional[Callable[[str], None]] = None,
    ) -> Dict[str, Any]:
        """Run a single parameterized DataForSEO query for one keyword and platform."""
        if platform == "google":
            endpoint = "serp/google/ai_mode/live/advanced"
            payload = [
                {
                    "keyword": keyword,
                    "location_name": country,
                    "language_code": language,
                }
            ]
            parser = self._parse_google_ai_mode
        elif platform in LLM_MODEL_MAP:
            endpoint = f"ai_optimization/{platform}/llm_responses/live"
            payload = [
                {
                    "user_prompt": keyword,
                    "model_name": LLM_MODEL_MAP[platform],
                    "web_search": True,
                    "max_output_tokens": 1000,
                }
            ]
            parser = self._parse_llm_response
        else:
            raise ValueError(f"Unsupported platform: {platform}")

        try:
            raw = self._post_with_retries(
                endpoint, payload, status_callback=status_callback
            )
            text, urls, api_err = parser(raw)
        except DataForSeoAuthError:
            raise
        except Exception as exc:
            return {
                "keyword": keyword,
                "platform": platform,
                "mentioned": None,
                "mention_position": None,
                "sources_cited": [],
                "competitor_mentions": {},
                "ai_response_text": "",
                "status": "error",
                "error_message": str(exc),
            }

        if api_err:
            return {
                "keyword": keyword,
                "platform": platform,
                "mentioned": None,
                "mention_position": None,
                "sources_cited": urls,
                "competitor_mentions": {},
                "ai_response_text": "",
                "status": "error",
                "error_message": api_err,
            }

        if not text.strip():
            return {
                "keyword": keyword,
                "platform": platform,
                "mentioned": None,
                "mention_position": None,
                "sources_cited": urls,
                "competitor_mentions": {},
                "ai_response_text": "",
                "status": "empty",
                "error_message": "No response data returned.",
            }

        mentioned, position = detect_brand_mention(text, brand_domain, brand_name)
        comp_mentions = detect_competitor_mentions(text, competitors)
        return {
            "keyword": keyword,
            "platform": platform,
            "mentioned": mentioned,
            "mention_position": position,
            "sources_cited": urls,
            "competitor_mentions": comp_mentions,
            "ai_response_text": text,
            "status": "ok",
            "error_message": None,
        }
