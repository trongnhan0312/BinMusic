import asyncio
import math
import difflib
import hashlib
import json
import re
import time
import unicodedata
from typing import Any, Awaitable, Dict, List, Optional, Set, Tuple
from urllib.parse import parse_qs, urlparse

import httpx
import yt_dlp

try:
    from ytmusicapi import YTMusic as _YTMusic
except ImportError:
    _YTMusic = None

try:
    from backend.services.cache_store import (
        LYRICS_MISS_TTL,
        LYRICS_PERSISTENT_TTL,
        SingleFlight,
        TTLCache,
        normalize_query,
        persistent_cache,
    )
except ImportError:
    from services.cache_store import (
        LYRICS_MISS_TTL,
        LYRICS_PERSISTENT_TTL,
        SingleFlight,
        TTLCache,
        normalize_query,
        persistent_cache,
    )

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
)

try:
    from backend.services.youtube_diagnostics import summarize_youtube_rejections, youtube_rejections
except ImportError:
    from services.youtube_diagnostics import summarize_youtube_rejections, youtube_rejections

STREAM_CACHE_TTL = 4 * 60 * 60  # 4 hours
HOME_CACHE_TTL = 10 * 60  # 10 minutes (strictly isolated per guest vs auth_<hash>)
SEARCH_CACHE_TTL = 15 * 60  # 15 minutes (up to 500 normalized queries)
SUGGESTIONS_CACHE_TTL = 15 * 60  # 15 minutes
LYRICS_CACHE_TTL = 24 * 60 * 60  # 24 hours in RAM (backed by 7-day SQLite persistent cache)
SPONSORBLOCK_CACHE_TTL = 24 * 60 * 60  # 24 hours in RAM
RADIO_CACHE_TTL = 30 * 60  # 30 minutes in RAM
COLLECTIONS_CACHE_TTL = 60 * 60  # 60 minutes in RAM
COLLECTION_DETAIL_TTL = 30 * 60  # 30 minutes in RAM
LYRICS_CACHE_VERSION = "v6"
_stream_cache: Dict[str, Tuple[dict, float]] = {}
_home_cache: Dict[str, Tuple[dict, float]] = {}
_HOME_CACHE_MAX_ENTRIES = 100
_search_cache: TTLCache[List[dict]] = TTLCache(max_entries=300)
_suggestions_cache: TTLCache[List[str]] = TTLCache(max_entries=300)
_lyrics_cache: TTLCache[dict] = TTLCache(max_entries=500)
_sponsorblock_cache: TTLCache[dict] = TTLCache(max_entries=500)
_radio_cache: TTLCache[List[dict]] = TTLCache(max_entries=300)
_collections_cache: TTLCache[List[dict]] = TTLCache(max_entries=10)
_collection_detail_cache: TTLCache[dict] = TTLCache(max_entries=200)
_search_sf = SingleFlight()
_suggestions_sf = SingleFlight()
_home_sf = SingleFlight()
_lyrics_sf = SingleFlight()
_sponsorblock_sf = SingleFlight()
_radio_sf = SingleFlight()
_collections_sf = SingleFlight()
_collection_detail_sf = SingleFlight()
_yt_shared_http_client: Optional[httpx.AsyncClient] = None


def set_yt_shared_http_client(client: Optional[httpx.AsyncClient]) -> None:
    global _yt_shared_http_client
    _yt_shared_http_client = client


def _get_yt_http_client() -> httpx.AsyncClient:
    global _yt_shared_http_client
    if _yt_shared_http_client is None or _yt_shared_http_client.is_closed:
        _yt_shared_http_client = httpx.AsyncClient(
            http2=True,
            timeout=httpx.Timeout(connect=5.0, read=15.0, write=15.0, pool=5.0),
            follow_redirects=True,
            limits=httpx.Limits(max_keepalive_connections=30, max_connections=60, keepalive_expiry=60.0),
        )
    return _yt_shared_http_client


def validate_video_id(candidate: Optional[str]) -> Optional[str]:
    if not candidate:
        return None
    cleaned = candidate.strip()
    return cleaned if _VIDEO_ID_RE.match(cleaned) else None


def extract_video_id_from_url(raw: str) -> Optional[str]:
    trimmed = raw.strip()
    if not trimmed.startswith(("http://", "https://")):
        return None
    parsed = urlparse(trimmed)
    host = (parsed.hostname or "").lower()
    valid_hosts = {
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
    }
    if host not in valid_hosts:
        return None

    if "youtu.be" in host:
        parts = [p for p in parsed.path.split("/") if p]
        return validate_video_id(parts[0]) if parts else None

    qs = parse_qs(parsed.query)
    if "v" in qs and qs["v"]:
        vid = validate_video_id(qs["v"][0])
        if vid:
            return vid

    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) >= 2 and parts[0].lower() in {"shorts", "embed", "live", "v"}:
        return validate_video_id(parts[1])
    return None


def parse_youtube_duration(text: Optional[str]) -> float:
    if not text or ":" not in text:
        return 0.0
    parts = [p.strip() for p in text.strip().split(":")]
    if len(parts) not in (2, 3):
        return 0.0
    try:
        nums = [int(p) for p in parts]
    except ValueError:
        return 0.0
    if any(n < 0 for n in nums):
        return 0.0
    if len(nums) == 2:
        mins, secs = nums
        return float(mins * 60 + secs) if secs < 60 else 0.0
    hours, mins, secs = nums
    return float(hours * 3600 + mins * 60 + secs) if (mins < 60 and secs < 60) else 0.0


def extract_text(obj: Any) -> Optional[str]:
    if not isinstance(obj, dict):
        return None
    simple = obj.get("simpleText")
    if isinstance(simple, str) and simple:
        return simple
    runs = obj.get("runs")
    if isinstance(runs, list):
        joined = "".join(r.get("text", "") for r in runs if isinstance(r, dict))
        return joined or None
    return None


def extract_thumbnail_url(obj: Any) -> Optional[str]:
    if isinstance(obj, dict):
        thumbs = obj.get("thumbnails")
        if isinstance(thumbs, list) and thumbs:
            last = thumbs[-1]
            if isinstance(last, dict) and isinstance(last.get("url"), str):
                url = last["url"]
                return f"https:{url}" if url.startswith("//") else url
        sources = obj.get("sources")
        if isinstance(sources, list) and sources:
            last = sources[-1]
            if isinstance(last, dict) and isinstance(last.get("url"), str):
                url = last["url"]
                return f"https:{url}" if url.startswith("//") else url
        for val in obj.values():
            found = extract_thumbnail_url(val)
            if found:
                return found
    elif isinstance(obj, list):
        for elem in obj:
            found = extract_thumbnail_url(elem)
            if found:
                return found
    return None


def parse_cookie_map(raw_cookie: Optional[str]) -> Dict[str, str]:
    """Parses raw Cookie header, Netscape cookies.txt, or JSON cookie array into {name: value}."""
    if not raw_cookie:
        return {}
    text = raw_cookie.strip()
    if not text:
        return {}

    cookie_map: Dict[str, str] = {}

    # 1. JSON array format (e.g. Cookie-Editor / EditThisCookie export)
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict) and isinstance(parsed.get("cookies"), list):
                parsed = parsed["cookies"]
            if isinstance(parsed, list):
                for entry in parsed:
                    if isinstance(entry, dict) and entry.get("name") and entry.get("value") is not None:
                        name = str(entry["name"]).strip()
                        val = str(entry["value"]).strip()
                        if name and val:
                            cookie_map[name] = val
                if cookie_map:
                    return cookie_map
            elif isinstance(parsed, dict):
                for k, v in parsed.items():
                    if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip():
                        cookie_map[k.strip()] = v.strip()
                if cookie_map:
                    return cookie_map
        except Exception:
            pass

    # 2. Netscape cookies.txt format (7 tab-separated columns)
    if "\t" in text and ("\n" in text or text.count("\t") >= 6):
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) >= 7:
                name = parts[5].strip()
                val = parts[6].strip()
                if name and val:
                    cookie_map[name] = val
        if cookie_map:
            return cookie_map

    # 3. Standard HTTP Cookie header format ("Cookie: a=1; b=2" or "a=1; b=2")
    cleaned = re.sub(r"^cookie\s*:\s*", "", text, flags=re.IGNORECASE)
    cleaned = cleaned.replace("\r", " ").replace("\n", " ").strip()
    if (cleaned.startswith('"') and cleaned.endswith('"')) or (cleaned.startswith("'") and cleaned.endswith("'")):
        cleaned = cleaned[1:-1].strip()
    for pair in cleaned.split(";"):
        if "=" in pair:
            k, v = pair.split("=", 1)
            k = k.strip()
            v = v.strip()
            if k and v:
                cookie_map[k] = v
    return cookie_map


def normalize_cookie_header(raw_cookie: Optional[str]) -> Optional[str]:
    """Converts any supported cookie format into a clean single-line HTTP Cookie header."""
    cmap = parse_cookie_map(raw_cookie)
    if not cmap:
        return None
    if not (cmap.get("SAPISID") or cmap.get("__Secure-3PAPISID") or cmap.get("__Secure-1PAPISID")):
        return None
    return "; ".join(f"{k}={v}" for k, v in cmap.items())


def make_sapisidhash_header(cookie_header: Optional[str], origin: str) -> Optional[str]:
    cookie_map = parse_cookie_map(cookie_header)
    if not cookie_map:
        return None
    sapisid = cookie_map.get("SAPISID") or cookie_map.get("__Secure-3PAPISID") or cookie_map.get("__Secure-1PAPISID")
    sapisid1p = cookie_map.get("__Secure-1PAPISID")
    sapisid3p = cookie_map.get("__Secure-3PAPISID")
    if not sapisid:
        return None

    ts = int(time.time())
    parts: List[str] = []
    digest = hashlib.sha1(f"{ts} {sapisid} {origin}".encode("utf-8")).hexdigest()
    parts.append(f"SAPISIDHASH {ts}_{digest}")
    if sapisid1p:
        d1 = hashlib.sha1(f"{ts} {sapisid1p} {origin}".encode("utf-8")).hexdigest()
        parts.append(f"SAPISID1PHASH {ts}_{d1}")
    if sapisid3p:
        d3 = hashlib.sha1(f"{ts} {sapisid3p} {origin}".encode("utf-8")).hexdigest()
        parts.append(f"SAPISID3PHASH {ts}_{d3}")
    return " ".join(parts)


def _home_cache_key(mode: str, cookie_header: Optional[str], oauth_token: Optional[str]) -> str:
    norm = normalize_cookie_header(cookie_header)
    if norm:
        h = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:12]
        return f"{mode}:auth_{h}"
    if oauth_token:
        h = hashlib.sha256(oauth_token.strip().encode("utf-8")).hexdigest()[:12]
        return f"{mode}:oauth_{h}"
    return f"{mode}:guest"


def clear_home_cache(cookie_header: Optional[str] = None, oauth_token: Optional[str] = None) -> None:
    if cookie_header is None and oauth_token is None:
        _home_cache.clear()
        return
    for mode in ("music", "video"):
        _home_cache.pop(_home_cache_key(mode, cookie_header, oauth_token), None)
        _home_cache.pop(f"{mode}:guest", None)


def _is_innertube_logged_out(data: Dict[str, Any]) -> Optional[bool]:
    ctx = data.get("responseContext")
    if not isinstance(ctx, dict):
        return None
    main_ctx = ctx.get("mainAppWebResponseContext")
    if isinstance(main_ctx, dict) and isinstance(main_ctx.get("loggedOut"), bool):
        return main_ctx["loggedOut"]
    return None


def _extract_account_profile(node: Any) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Extracts (name, email_or_handle, avatar_url) from InnerTube account_menu / accounts_list responses."""
    if isinstance(node, dict):
        header = node.get("activeAccountHeaderRenderer") or node.get("accountItemRenderer")
        if isinstance(header, dict):
            name = extract_text(header.get("accountName"))
            email = (
                extract_text(header.get("email"))
                or extract_text(header.get("channelHandle"))
                or extract_text(header.get("accountByline"))
            )
            avatar = None
            photo = header.get("accountPhoto") or {}
            thumbs = photo.get("thumbnails") if isinstance(photo, dict) else None
            if isinstance(thumbs, list) and thumbs:
                for t in reversed(thumbs):
                    if isinstance(t, dict) and t.get("url"):
                        avatar = str(t["url"])
                        break
            if name or avatar or email:
                return name, email, avatar
        for val in node.values():
            found = _extract_account_profile(val)
            if any(found):
                return found
    elif isinstance(node, list):
        for elem in node:
            found = _extract_account_profile(elem)
            if any(found):
                return found
    return None, None, None


def _extract_account_name(node: Any) -> Optional[str]:
    name, _, _ = _extract_account_profile(node)
    return name


async def fetch_google_user_profile(oauth_token: str) -> dict:
    """Fetches Google/YouTube profile (name, email, avatar) via InnerTube account_menu + Google APIs."""
    token = (oauth_token or "").strip()
    if not token:
        return {"valid": False, "expired": False, "name": None, "email": None, "avatar": None}

    headers = {"Authorization": f"Bearer {token}"}
    client = _get_yt_http_client()

    async def _get_innertube_account(url: str, origin: str, client_name: str, client_ver: str) -> Tuple[Optional[str], Optional[str], Optional[str]]:
        try:
            data = await post_innertube(
                url,
                origin,
                client_name,
                client_ver,
                {"deviceTheme": "DEVICE_THEME_SUPPORTED"},
                oauth_token=token,
            )
            return _extract_account_profile(data)
        except Exception:
            return None, None, None

    async def _get_userinfo() -> Tuple[int, dict]:
        try:
            r = await client.get(
                "https://www.googleapis.com/oauth2/v2/userinfo",
                headers=headers,
                timeout=7.0,
            )
            return r.status_code, (r.json() if r.status_code == 200 else {})
        except Exception:
            return 0, {}

    async def _get_yt_channel() -> Tuple[int, dict]:
        try:
            r = await client.get(
                "https://www.googleapis.com/youtube/v3/channels",
                params={"part": "snippet", "mine": "true"},
                headers=headers,
                timeout=7.0,
            )
            return r.status_code, (r.json() if r.status_code == 200 else {})
        except Exception:
            return 0, {}

    (yt_prof, ytm_prof, tv_prof, (ui_code, ui_data), (ch_code, ch_data)) = await asyncio.gather(
        _get_innertube_account(
            "https://www.youtube.com/youtubei/v1/account/account_menu?prettyPrint=false",
            "https://www.youtube.com",
            "WEB",
            "2.20250602.01.00",
        ),
        _get_innertube_account(
            "https://music.youtube.com/youtubei/v1/account/account_menu?prettyPrint=false",
            "https://music.youtube.com",
            "WEB_REMIX",
            "1.20250602.01.00",
        ),
        _get_innertube_account(
            "https://www.youtube.com/youtubei/v1/account/accounts_list?prettyPrint=false",
            "https://www.youtube.com",
            "TVHTML5",
            "7.20250602.08.00",
        ),
        _get_userinfo(),
        _get_yt_channel(),
    )

    name = ui_data.get("name") or ui_data.get("given_name") or tv_prof[0] or yt_prof[0] or ytm_prof[0]
    email = ui_data.get("email") or tv_prof[1] or yt_prof[1] or ytm_prof[1]
    avatar = ui_data.get("picture") or tv_prof[2] or yt_prof[2] or ytm_prof[2]

    ch_items = ch_data.get("items") or []
    if ch_items and isinstance(ch_items[0], dict):
        snip = ch_items[0].get("snippet") or {}
        if not name:
            name = snip.get("title")
        if not avatar:
            thumbs = snip.get("thumbnails") or {}
            avatar = (thumbs.get("default") or thumbs.get("medium") or {}).get("url")

    if ui_code == 200 or ch_code == 200 or any(tv_prof) or any(yt_prof) or any(ytm_prof):
        return {
            "valid": True,
            "expired": False,
            "name": name,
            "email": email,
            "verifiedEmail": ui_data.get("email") if ui_data.get("verified_email") is True else None,
            "avatar": avatar,
        }

    # Final lightweight fallback via Google tokeninfo
    try:
        ti = await client.get(
            "https://oauth2.googleapis.com/tokeninfo",
            params={"access_token": token},
            timeout=6.0,
        )
        if ti.status_code == 200:
            ti_data = ti.json()
            return {
                "valid": True,
                "expired": False,
                "name": name or ti_data.get("email"),
                "email": email or ti_data.get("email"),
                "verifiedEmail": ti_data.get("email") if ti_data.get("verified_email") in (True, "true") else None,
                "avatar": avatar,
            }
        if ti.status_code in (400, 401):
            return {"valid": False, "expired": True, "name": None, "email": None, "avatar": None}
    except Exception:
        pass

    return {
        "valid": False,
        "expired": (ui_code == 401 or ch_code == 401),
        "name": None,
        "email": None,
        "avatar": None,
    }


async def resolve_valid_oauth_token(
    oauth_token: Optional[str] = None,
    refresh_token: Optional[str] = None,
) -> Tuple[Optional[str], Optional[dict]]:
    """Returns (active_access_token, refreshed_token_payload_or_None)."""
    token = (oauth_token or "").strip()
    ref = (refresh_token or "").strip()
    if token:
        prof = await fetch_google_user_profile(token)
        if prof["valid"]:
            return token, None
        if not prof["expired"] and not ref:
            return token, None
    if ref:
        try:
            refreshed = await refresh_youtube_oauth_token(ref)
            new_tok = str(refreshed.get("access_token") or "").strip()
            if new_tok:
                return new_tok, refreshed
        except Exception:
            pass
    return (token or None), None


async def verify_youtube_auth_status(
    cookie_header: Optional[str] = None,
    oauth_token: Optional[str] = None,
    refresh_token: Optional[str] = None,
) -> dict:
    """Verifies whether the supplied Google OAuth token is currently active (auto-refreshes if expired)."""
    token = (oauth_token or "").strip()
    ref = (refresh_token or "").strip()

    if token or ref:
        active_token, refreshed = await resolve_valid_oauth_token(token, ref)
        if active_token:
            prof = await fetch_google_user_profile(active_token)
            if prof["valid"]:
                result = {
                    "authenticated": True,
                    "loggedIn": True,
                    "connected": True,
                    "name": prof["name"],
                    "email": prof["email"],
                    "avatar": prof["avatar"],
                    "accountName": prof["name"],
                    "accountEmail": prof["email"],
                    "verifiedEmail": prof.get("verifiedEmail"),
                    "accountAvatar": prof["avatar"],
                    "expired": False,
                    "hasCredentials": True,
                }
                if refreshed and refreshed.get("access_token"):
                    result["newAccessToken"] = refreshed["access_token"]
                    result["expiresIn"] = refreshed.get("expires_in", 3600)
                return result
            return {
                "authenticated": False,
                "loggedIn": False,
                "connected": False,
                "name": None,
                "email": None,
                "avatar": None,
                "accountName": None,
                "accountEmail": None,
                "accountAvatar": None,
                "expired": bool(prof["expired"]),
                "hasCredentials": True,
            }
        return {
            "authenticated": False,
            "loggedIn": False,
            "connected": False,
            "name": None,
            "email": None,
            "avatar": None,
            "accountName": None,
            "accountEmail": None,
            "accountAvatar": None,
            "expired": True,
            "hasCredentials": True,
        }

    # Optional legacy cookie check only if explicitly supplied
    norm_cookie = normalize_cookie_header(cookie_header)
    if norm_cookie:
        try:
            data = await post_innertube(
                "https://music.youtube.com/youtubei/v1/account/account_menu?prettyPrint=false",
                "https://music.youtube.com",
                "WEB_REMIX",
                "1.20250602.01.00",
                {"deviceTheme": "DEVICE_THEME_SUPPORTED"},
                cookie_header=norm_cookie,
            )
            logged_out = _is_innertube_logged_out(data)
            account_name = _extract_account_name(data)
            if account_name or logged_out is False:
                return {
                    "loggedIn": True,
                    "connected": True,
                    "accountName": account_name,
                    "accountEmail": None,
                    "accountAvatar": None,
                    "expired": False,
                    "hasCredentials": True,
                }
        except Exception:
            pass

    return {
        "loggedIn": False,
        "connected": False,
        "accountName": None,
        "accountEmail": None,
        "accountAvatar": None,
        "expired": False,
        "hasCredentials": False,
    }


def _yt_oauth_creds() -> Tuple[str, str]:
    import os
    cid = os.getenv(
        "YOUTUBE_OAUTH_CLIENT_ID",
        "861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com",
    ).strip()
    csec = os.getenv("YOUTUBE_OAUTH_CLIENT_SECRET", "SboVhoG9s0rNafixCSGGKXAT").strip()
    return cid, csec


async def start_youtube_device_login() -> dict:
    cid, _ = _yt_oauth_creds()
    client = _get_yt_http_client()
    # Always request openid email profile first so Google returns name, email, and picture
    scopes = (
        "openid email profile https://www.googleapis.com/auth/youtube",
        "openid email profile https://www.googleapis.com/auth/youtube.readonly",
        "https://www.googleapis.com/auth/youtube",
    )
    last_resp = None
    for scope in scopes:
        resp = await client.post(
            "https://oauth2.googleapis.com/device/code",
            data={"client_id": cid, "scope": scope},
            timeout=12.0,
        )
        last_resp = resp
        if resp.status_code == 200:
            return resp.json()
        if resp.status_code in (400, 403):
            continue
        resp.raise_for_status()
    if last_resp is not None:
        last_resp.raise_for_status()
    raise RuntimeError("Không thể khởi tạo mã đăng nhập Google.")


async def poll_youtube_device_login(device_code: str) -> dict:
    cid, csec = _yt_oauth_creds()
    client = _get_yt_http_client()
    resp = await client.post(
        "https://oauth2.googleapis.com/token",
        data={
            "client_id": cid,
            "client_secret": csec,
            "device_code": device_code,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        },
        timeout=12.0,
    )
    data = resp.json()
    if resp.status_code == 200 and data.get("access_token"):
        prof = await fetch_google_user_profile(data["access_token"])
        clear_home_cache(oauth_token=data["access_token"])
        return {
            "status": "authorized",
            **data,
            "verifiedEmail": prof.get("verifiedEmail"),
            "user": {
                "name": prof.get("name"),
                "email": prof.get("email"),
                "avatar": prof.get("avatar"),
            },
        }
    err = data.get("error", "")
    if err in ("authorization_pending", "slow_down"):
        return {"status": "pending", "error": err}
    return {"status": "error", "error": data.get("error_description") or err or f"HTTP {resp.status_code}"}


async def refresh_youtube_oauth_token(refresh_token: str) -> dict:
    cid, csec = _yt_oauth_creds()
    client = _get_yt_http_client()
    resp = await client.post(
        "https://oauth2.googleapis.com/token",
        data={
            "client_id": cid,
            "client_secret": csec,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
        timeout=12.0,
    )
    resp.raise_for_status()
    return resp.json()


async def post_innertube(
    url: str,
    origin: str,
    client_name: str,
    client_version: str,
    extra_body: Dict[str, Any],
    cookie_header: Optional[str] = None,
    oauth_token: Optional[str] = None,
) -> Dict[str, Any]:
    headers = {
        "Content-Type": "application/json",
        "User-Agent": _USER_AGENT,
        "Origin": origin,
        "X-Origin": origin,
        "Referer": f"{origin}/",
    }
    norm_cookie = normalize_cookie_header(cookie_header)
    auth_header = make_sapisidhash_header(norm_cookie, origin) if norm_cookie else None
    if norm_cookie and auth_header:
        headers["Cookie"] = norm_cookie
        headers["Authorization"] = auth_header
        headers["X-Goog-AuthUser"] = "0"
        headers["X-Youtube-Bootstrap-Logged-In"] = "true"
    elif oauth_token:
        headers["Authorization"] = f"Bearer {oauth_token}"

    body: Dict[str, Any] = {
        "context": {
            "client": {
                "clientName": client_name,
                "clientVersion": client_version,
                "hl": "vi",
                "gl": "VN",
            }
        }
    }
    body.update(extra_body)

    client = _get_yt_http_client()
    resp = await client.post(url, headers=headers, json=body, timeout=15.0)
    resp.raise_for_status()
    return resp.json()


# ---------------------------------------------------------------------------
# Audio Stream Resolution (yt-dlp, cached)
# ---------------------------------------------------------------------------


def resolve_audio_info(video_id: str, force_refresh: bool = False) -> dict:
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(video_id)
        if cached and cached[1] > now:
            return {**cached[0], "cached": True}

    ydl_opts = {
        "format": "140/bestaudio[ext=m4a]/bestaudio",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "extract_flat": False,
        "cachedir": False,
        "extractor_args": {
            "youtube": {
                "player_client": ["ios", "android"],
            }
        },
    }

    url = f"https://www.youtube.com/watch?v={video_id}"
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        stream_url = info.get("url")
        if not stream_url:
            raise ValueError("No audio stream URL found")

        # Read accurate `dur=` from stream URL if available
        duration = float(info.get("duration") or 0)
        qs = parse_qs(urlparse(stream_url).query)
        if "dur" in qs and qs["dur"]:
            try:
                dur_param = float(qs["dur"][0])
                if dur_param > 0:
                    duration = dur_param
            except ValueError:
                pass

        payload = {
            "stream_url": stream_url,
            "duration": duration,
            "title": info.get("title") or "",
            "channelName": info.get("uploader") or info.get("channel") or "YouTube",
            "thumbnailURL": info.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
            "ext": info.get("ext") or "m4a",
            "mimeType": "audio/mp4" if (info.get("ext") in (None, "m4a", "mp4")) else "audio/webm",
            "cached": False,
        }

    # Respect YouTube `expire=` query param minus 2 minutes
    expiry = now + STREAM_CACHE_TTL
    qs = parse_qs(urlparse(payload["stream_url"]).query)
    if "expire" in qs and qs["expire"]:
        try:
            url_exp = float(qs["expire"][0]) - 120
            if url_exp > now:
                expiry = min(expiry, url_exp)
        except ValueError:
            pass

    _stream_cache[video_id] = (payload, expiry)
    return payload


def invalidate_audio_cache(video_id: str) -> None:
    _stream_cache.pop(video_id, None)


def clear_all_caches() -> None:
    _stream_cache.clear()
    _home_cache.clear()
    _search_cache.clear()
    _suggestions_cache.clear()
    _lyrics_cache.clear()
    _sponsorblock_cache.clear()
    persistent_cache.clear_all()


# ---------------------------------------------------------------------------
# Search (InnerTube + Direct URL)
# ---------------------------------------------------------------------------


def _parse_video_renderer(renderer: Dict[str, Any]) -> Optional[dict]:
    vid = validate_video_id(renderer.get("videoId"))
    if not vid:
        return None
    nav = renderer.get("navigationEndpoint") or {}
    if isinstance(nav, dict) and "reelWatchEndpoint" in nav:
        return None

    title = extract_text(renderer.get("title")) or "Không có tiêu đề"
    channel = (
        extract_text(renderer.get("ownerText"))
        or extract_text(renderer.get("longBylineText"))
        or extract_text(renderer.get("shortBylineText"))
        or "YouTube"
    )
    duration = parse_youtube_duration(extract_text(renderer.get("lengthText")))
    thumb = extract_thumbnail_url(renderer.get("thumbnail")) or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    return {
        "videoID": vid,
        "title": title,
        "channelName": channel,
        "duration": duration,
        "thumbnailURL": thumb,
    }


def _collect_search_renderers(node: Any, tracks: List[dict], seen: Set[str]) -> None:
    if isinstance(node, dict):
        if any(
            k in node
            for k in (
                "adSlotRenderer",
                "promotedSparklesWebRenderer",
                "promotedVideoRenderer",
                "channelRenderer",
                "playlistRenderer",
            )
        ):
            return
        vr = node.get("videoRenderer")
        if isinstance(vr, dict):
            parsed = _parse_video_renderer(vr)
            if parsed and parsed["videoID"] not in seen:
                seen.add(parsed["videoID"])
                tracks.append(parsed)
            return
        for val in node.values():
            _collect_search_renderers(val, tracks, seen)
    elif isinstance(node, list):
        for elem in node:
            _collect_search_renderers(elem, tracks, seen)


def _fetch_ytmusic_suggestions_sync(query: str, hl: str) -> List[str]:
    if _YTMusic is None:
        return []
    ytm = _YTMusic(language=hl)
    raw = ytm.get_search_suggestions(query)
    if not isinstance(raw, list):
        return []
    out: List[str] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
    return out[:10]


async def fetch_search_suggestions(query: str, hl: str = "vi", gl: str = "VN") -> List[str]:
    norm = normalize_query(query)
    if not norm:
        return []

    cache_key = f"{hl.lower()}:{gl.upper()}:{norm}"
    cached = _suggestions_cache.get(cache_key)
    if cached is not None:
        return cached

    async def _do_fetch() -> List[str]:
        suggestions: List[str] = []

        # Priority 1: ytmusicapi search suggestions (if available)
        if _YTMusic is not None:
            try:
                suggestions = await asyncio.wait_for(
                    asyncio.to_thread(_fetch_ytmusic_suggestions_sync, norm, hl),
                    timeout=3.0,
                )
            except Exception:
                suggestions = []

        # Priority 2: Fast YouTube Suggest endpoint fallback
        if not suggestions:
            try:
                client = _get_yt_http_client()
                resp = await client.get(
                    "https://suggestqueries.google.com/complete/search",
                    params={"client": "firefox", "ds": "yt", "hl": hl, "gl": gl, "q": norm},
                    headers={"User-Agent": _USER_AGENT},
                    timeout=3.5,
                )
                if resp.status_code == 200:
                    payload = resp.json()
                    if isinstance(payload, list) and len(payload) >= 2 and isinstance(payload[1], list):
                        suggestions = [str(s).strip() for s in payload[1] if isinstance(s, str) and s.strip()][:10]
            except Exception:
                suggestions = []

        if suggestions:
            _suggestions_cache.set(cache_key, suggestions, SUGGESTIONS_CACHE_TTL)
        return suggestions

    return await _suggestions_sf.do(cache_key, _do_fetch)


async def search_youtube(query: str) -> List[dict]:
    trimmed = query.strip()
    if not trimmed:
        return []

    direct_vid = extract_video_id_from_url(trimmed) or validate_video_id(trimmed)
    if direct_vid:
        cached_meta = await asyncio.to_thread(persistent_cache.get_track_metadata, direct_vid)
        if cached_meta and cached_meta.get("title"):
            return [cached_meta]

        async def _fetch_direct() -> List[dict]:
            try:
                data = await post_innertube(
                    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
                    "https://www.youtube.com",
                    "WEB",
                    "2.20240826.01.00",
                    {"videoId": direct_vid},
                )
                details = data.get("videoDetails") or {}
                if details.get("title"):
                    item = {
                        "videoID": direct_vid,
                        "title": details["title"],
                        "channelName": details.get("author") or "YouTube",
                        "duration": float(details.get("lengthSeconds") or 0),
                        "thumbnailURL": extract_thumbnail_url(details.get("thumbnail"))
                        or f"https://i.ytimg.com/vi/{direct_vid}/hqdefault.jpg",
                    }
                    await asyncio.to_thread(persistent_cache.set_track_metadata, direct_vid, item)
                    return [item]
            except Exception:
                pass
            return [
                {
                    "videoID": direct_vid,
                    "title": f"YouTube Video ({direct_vid})",
                    "channelName": "YouTube",
                    "duration": 0.0,
                    "thumbnailURL": f"https://i.ytimg.com/vi/{direct_vid}/hqdefault.jpg",
                }
            ]

        return await _search_sf.do(f"vid:{direct_vid}", _fetch_direct)

    # Support pasting YouTube / YouTube Music playlist URLs directly into search
    if "youtube.com" in trimmed.lower() and "list=" in trimmed:
        try:
            parsed_pl = urlparse(trimmed)
            pl_id = (parse_qs(parsed_pl.query).get("list") or [""])[0].strip()
            if pl_id and re.match(r"^[A-Za-z0-9_-]{8,120}$", pl_id):
                pl_tracks = await fetch_remote_playlist_tracks(playlist_id=pl_id)
                if pl_tracks:
                    return pl_tracks
        except Exception:
            pass

    norm_q = normalize_query(trimmed)
    cached_tracks = _search_cache.get(norm_q)
    if cached_tracks is not None:
        return cached_tracks

    async def _do_search() -> List[dict]:
        data = await post_innertube(
            "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
            "https://www.youtube.com",
            "WEB",
            "2.20240826.01.00",
            {"query": norm_q, "params": "EgIQAQ=="},
        )
        tracks: List[dict] = []
        seen: Set[str] = set()
        _collect_search_renderers(data, tracks, seen)
        if tracks:
            _search_cache.set(norm_q, tracks, SEARCH_CACHE_TTL)
        return tracks

    return await _search_sf.do(f"q:{norm_q}", _do_search)


# ---------------------------------------------------------------------------
# Smart Radio / Up Next (Anti-Duplicate Core Song Title Filter)
# ---------------------------------------------------------------------------

_BRACKET_RE = re.compile(r"\([^\)]*\)|\[[^\]]*\]|【[^】]*】|\|.*$")
_NOISE_WORDS = [
    "official music video",
    "music video",
    "lyric video",
    "sped up",
    "official",
    "lyrics",
    "lyric",
    "audio",
    "karaoke",
    "beat",
    "cover",
    "remix",
    "live",
    "slowed",
    "reverb",
    "lofi",
    "lo-fi",
    "mv",
    "m/v",
    "hd",
    "4k",
    "full",
    "acoustic",
    "instrumental",
    "mashup",
    "version",
    "ver",
]
_NOISE_PATTERNS = [re.compile(r"\b" + re.escape(w) + r"\b", re.IGNORECASE) for w in _NOISE_WORDS]


def normalize_song_title(title: str) -> str:
    cleaned = title.lower().replace("đ", "d")
    cleaned = "".join(
        ch for ch in unicodedata.normalize("NFD", cleaned) if unicodedata.category(ch) != "Mn"
    )
    cleaned = _BRACKET_RE.sub(" ", cleaned)
    for pat in _NOISE_PATTERNS:
        cleaned = pat.sub(" ", cleaned)
    cleaned = re.sub(r"[^a-z0-9\s]", " ", cleaned)
    return " ".join(cleaned.split())


def _is_duplicate_core(candidate: str, reference: str) -> bool:
    if not candidate or not reference:
        return False
    if candidate == reference:
        return True
    if len(reference) >= 4 and reference in candidate:
        return True
    if len(candidate) >= 4 and candidate in reference:
        return True
    return False


def _collect_radio_items(node: Any, panel: List[dict], secondary: List[dict], seen: Set[str], include_music_metadata: bool = False) -> None:
    if isinstance(node, dict):
        if any(
            k in node
            for k in ("adSlotRenderer", "promotedSparklesWebRenderer", "reelItemRenderer", "shortsLockupViewModel")
        ):
            return
        for key, target in (("playlistPanelVideoRenderer", panel), ("compactVideoRenderer", secondary)):
            renderer = node.get(key)
            if isinstance(renderer, dict):
                vid = validate_video_id(renderer.get("videoId"))
                if vid and vid not in seen:
                    seen.add(vid)
                    target.append(
                        {
                            "videoID": vid,
                            "title": extract_text(renderer.get("title")) or "Không có tiêu đề",
                            "channelName": extract_text(renderer.get("shortBylineText"))
                            or extract_text(renderer.get("longBylineText"))
                            or "YouTube",
                            "duration": parse_youtube_duration(extract_text(renderer.get("lengthText"))),
                            "thumbnailURL": extract_thumbnail_url(renderer.get("thumbnail"))
                            or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                        }
                    )
                    if include_music_metadata:
                        watch = (renderer.get("navigationEndpoint") or {}).get("watchEndpoint") or {}
                        config = (watch.get("watchEndpointMusicSupportedConfigs") or {}).get("watchEndpointMusicConfig") or {}
                        target[-1]["music_type"] = config.get("musicVideoType")
                        target[-1]["category_id"] = renderer.get("categoryId")
                return

        lockup = node.get("lockupViewModel")
        if isinstance(lockup, dict) and "VIDEO" in str(lockup.get("contentType", "")).upper():
            cmd = (
                lockup.get("rendererContext", {})
                .get("commandContext", {})
                .get("onTap", {})
                .get("innertubeCommand", {})
            )
            vid = validate_video_id(cmd.get("watchEndpoint", {}).get("videoId") or lockup.get("contentId"))
            if vid and vid not in seen:
                seen.add(vid)
                meta = (lockup.get("metadata") or {}).get("lockupMetadataViewModel") or {}
                title = (meta.get("title") or {}).get("content") or "Không có tiêu đề"
                rows = (meta.get("metadata") or {}).get("contentMetadataViewModel", {}).get("metadataRows") or []
                artist = "YouTube"
                if rows and isinstance(rows[0], dict):
                    parts = rows[0].get("metadataParts") or []
                    if parts and isinstance(parts[0], dict):
                        artist = (parts[0].get("text") or {}).get("content") or "YouTube"
                secondary.append(
                    {
                        "videoID": vid,
                        "title": title,
                        "channelName": artist,
                        "duration": 0.0,
                        "thumbnailURL": extract_thumbnail_url(lockup.get("contentImage"))
                        or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                    }
                )
            return

        for val in node.values():
            _collect_radio_items(val, panel, secondary, seen, include_music_metadata)
    elif isinstance(node, list):
        for elem in node:
            _collect_radio_items(elem, panel, secondary, seen, include_music_metadata)


_RADIO_NOISE_RE = re.compile(
    r"\b(official|music\s+video|mv|m/v|lyrics?|audio|hd|4k|8k|full|video|visualizer|prod\.?|ft\.?|feat\.?)\b",
    re.IGNORECASE,
)
_RADIO_BRACKET_RE = re.compile(r"(\([^)]*\)|\[[^\]]*\]|【[^】]*】|「[^」]*」)")
_RADIO_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)


def _clean_radio_title(title: str) -> str:
    s = unicodedata.normalize("NFKC", title or "").lower()
    s = _RADIO_BRACKET_RE.sub(" ", s)
    s = _RADIO_NOISE_RE.sub(" ", s)
    s = _RADIO_PUNCT_RE.sub(" ", s)
    return " ".join(s.split())


def _is_radio_title_similar(a: str, b: str) -> bool:
    if not a or not b:
        return False
    if a == b:
        return True
    if _is_duplicate_core(a, b):
        return True
    if len(a) >= 6 and len(b) >= 6:
        if difflib.SequenceMatcher(None, a, b).ratio() > 0.85:
            return True
    return False


def _normalize_artist_key(name: str) -> str:
    s = unicodedata.normalize("NFKC", name or "").lower()
    s = re.sub(r"\s*-\s*topic$", "", s)
    s = re.sub(r"\b(official|vevo|channel|music)\b", "", s)
    s = _RADIO_PUNCT_RE.sub(" ", s)
    return " ".join(s.split()) or "unknown"


def _diversify_artists(tracks: List[dict], max_consecutive: int = 2) -> List[dict]:
    """Ensures no more than `max_consecutive` tracks in a row come from the same artist."""
    remaining = list(tracks)
    ordered: List[dict] = []
    while remaining:
        picked_idx = -1
        for i, item in enumerate(remaining):
            artist = _normalize_artist_key(item.get("channelName", ""))
            if len(ordered) >= max_consecutive:
                prev_artists = [
                    _normalize_artist_key(ordered[-k].get("channelName", ""))
                    for k in range(1, max_consecutive + 1)
                ]
                if all(pa == artist for pa in prev_artists):
                    continue
            picked_idx = i
            break
        if picked_idx == -1:
            picked_idx = 0
        ordered.append(remaining.pop(picked_idx))
    return ordered


async def _fetch_raw_radio_candidates(
    video_id: str,
    cookie_header: Optional[str] = None,
) -> List[dict]:
    """Fetches raw vibe-matched radio candidates from YouTube Music InnerTube (cached 30 min + Singleflight)."""
    cache_key = video_id if not cookie_header else f"{video_id}:{hashlib.sha1(cookie_header.encode()).hexdigest()[:8]}"
    cached = _radio_cache.get(cache_key)
    if cached is not None:
        return cached

    async def _load() -> List[dict]:
        candidates: List[dict] = []
        seen = {video_id}
        sources = (
            ("https://music.youtube.com", "WEB_REMIX", "1.20250602.01.00", "RDAMVM"),
            ("https://music.youtube.com", "WEB_REMIX", "1.20250602.01.00", "RD"),
            ("https://www.youtube.com", "WEB", "2.20250602.01.00", "RD"),
        )
        for origin, client, version, prefix in sources:
            body = {"videoId": video_id, "playlistId": f"{prefix}{video_id}"}
            if client == "WEB_REMIX":
                body["isAudioOnly"] = True
            try:
                data = await asyncio.wait_for(post_innertube(
                    f"{origin}/youtubei/v1/next?prettyPrint=false", origin, client, version, body,
                    cookie_header=cookie_header,
                ), timeout=2)
            except (httpx.HTTPError, ValueError, TimeoutError):
                continue
            panel: List[dict] = []
            secondary: List[dict] = []
            _collect_radio_items(data, panel, secondary, seen)
            candidates.extend(panel + secondary)
            if len(candidates) >= 8:
                break

        if candidates:
            _radio_cache.set(cache_key, candidates, RADIO_CACHE_TTL)
        return candidates

    return await _radio_sf.do(cache_key, _load)


async def fetch_radio_tracks(
    video_id: str,
    seed_title: str = "",
    exclude_ids: Optional[List[str]] = None,
    cookie_header: Optional[str] = None,
    limit: int = 20,
    seed_duration: float = 0.0,
) -> List[dict]:
    excluded_vids: Set[str] = set(exclude_ids or [])
    excluded_vids.add(video_id)
    seed_clean = _clean_radio_title(seed_title)
    seen_titles: List[str] = [seed_clean] if seed_clean else []

    raw_candidates = await _fetch_raw_radio_candidates(video_id, cookie_header=cookie_header)
    enforce_short_song_cap = (seed_duration <= 0) or (seed_duration < 600)

    filtered: List[dict] = []
    for item in raw_candidates:
        vid = item["videoID"]
        if vid in excluded_vids:
            continue
        dur = float(item.get("duration") or 0)
        if dur > 0:
            if dur < 45:
                continue
            if enforce_short_song_cap and dur > 720:
                continue
        cleaned = _clean_radio_title(item.get("title", ""))
        if cleaned:
            if any(_is_radio_title_similar(cleaned, prev) for prev in seen_titles):
                continue
            seen_titles.append(cleaned)
        excluded_vids.add(vid)
        filtered.append(item)

    diversified = _diversify_artists(filtered, max_consecutive=2)
    return diversified[:limit]


_UP_NEXT_CACHE: TTLCache[dict] = TTLCache(max_entries=300)
_UP_NEXT_NON_MUSIC = re.compile(
    r"\b(?:highlights?|reaction|trailer|gameplay|bản tin|thời sự|review phim|tóm tắt phim|podcast)\b",
    re.IGNORECASE,
)
_UP_NEXT_MUSIC_TYPES = {"MUSIC_VIDEO_TYPE_ATV", "MUSIC_VIDEO_TYPE_OMV", "MUSIC_VIDEO_TYPE_UGC"}


def _radio_panel(node: Any) -> Optional[dict]:
    if isinstance(node, dict):
        for key in ("playlistPanelRenderer", "playlistPanelContinuation", "appendContinuationItemsAction"):
            panel = node.get(key)
            if isinstance(panel, dict):
                return panel
        for value in node.values():
            if (panel := _radio_panel(value)) is not None:
                return panel
    elif isinstance(node, list):
        for item in node:
            if (panel := _radio_panel(item)) is not None:
                return panel
    return None


async def fetch_up_next(
    video_id: str, continuation: Optional[str], exclude_ids: List[str], limit: int,
    allow_long: bool = False, cookie_header: Optional[str] = None, oauth_token: Optional[str] = None,
    seed_title: str = "", seed_artist: str = "",
) -> dict:
    excluded = {*exclude_ids, video_id}
    cursor = continuation
    seen_cursors = {cursor}
    tracks = []
    seed_name = _clean_radio_title(seed_title)

    def add_candidates(items: List[dict]) -> None:
        for item in sorted(items, key=lambda track: track.get("music_type") != "MUSIC_VIDEO_TYPE_ATV"):
            vid = item["videoID"]
            if vid in excluded or (seed_name and _clean_radio_title(item["title"]) == seed_name):
                continue
            kind = item.get("music_type")
            category = str(item.get("category_id") or "")
            duration = item.get("duration") or 0
            is_music = kind in _UP_NEXT_MUSIC_TYPES or category == "10"
            if not allow_long and (duration > 900 or (duration <= 0 and kind != "MUSIC_VIDEO_TYPE_ATV")
                                   or (kind and not is_music) or (category and category != "10")
                                   or (not is_music and (_UP_NEXT_NON_MUSIC.search(item["title"])
                                                         or item["channelName"] == "YouTube"))):
                continue
            excluded.add(vid)
            tracks.append({key: value for key, value in item.items() if key not in ("music_type", "category_id")})
            if len(tracks) >= limit:
                break

    for _ in range(3):
        key = hashlib.sha256(json.dumps([video_id, cursor, allow_long, cookie_header, oauth_token]).encode()).hexdigest()
        page = _UP_NEXT_CACHE.get(key)
        if page is None:
            body = {"continuation": cursor} if cursor else {
                "videoId": video_id, "playlistId": f"RDAMVM{video_id}", "params": "wAEB", "isAudioOnly": not allow_long,
            }
            async def load_page() -> dict:
                args = ("https://music.youtube.com/youtubei/v1/next?prettyPrint=false",
                        "https://music.youtube.com", "WEB_REMIX", "1.20250602.01.00", body)
                try:
                    data = await post_innertube(*args, cookie_header=cookie_header, oauth_token=oauth_token)
                except httpx.HTTPStatusError as exc:
                    if not (cookie_header or oauth_token) or exc.response.status_code not in (401, 403):
                        raise
                    data = await post_innertube(*args)
                panel = _radio_panel(data) or data
                items: List[dict] = []
                _collect_radio_items(panel, items, [], set(), include_music_metadata=True)
                result = {"items": items, "continuation": _extract_continuation_token(panel)}
                _UP_NEXT_CACHE.set(key, result, RADIO_CACHE_TTL)
                return result

            try:
                page = await asyncio.wait_for(_radio_sf.do(f"up-next:{key}", load_page), timeout=5)
            except (httpx.HTTPError, ValueError, TimeoutError):
                cursor = None
                break
        add_candidates(page["items"])
        cursor = page["continuation"]
        if not cursor or cursor in seen_cursors:
            cursor = None
            break
        if len(tracks) >= limit:
            break
        seen_cursors.add(cursor)
    if len(tracks) < min(8, limit):
        async def bounded(source: Awaitable[List[dict]]) -> List[dict]:
            try:
                return await asyncio.wait_for(source, timeout=5)
            except (httpx.HTTPError, ValueError, TimeoutError):
                return []

        alternate = bounded(fetch_radio_tracks(
            video_id, seed_title=seed_title, cookie_header=cookie_header,
            limit=40, exclude_ids=list(excluded), seed_duration=900 if allow_long else 0,
        ))
        artist = _clean_lyrics_artist(seed_artist)
        if artist and artist.lower() != "youtube":
            related, artist_tracks = await asyncio.gather(alternate, bounded(search_youtube(f"{artist} official audio")))
            add_candidates(related)
            if len(tracks) < limit:
                add_candidates(artist_tracks)
        else:
            add_candidates(await alternate)
    return {"tracks": tracks[:limit], "continuation": cursor}


# ---------------------------------------------------------------------------
# Home Feed (Music + Video + Playlists/Mixes + Continuation Pagination)
# ---------------------------------------------------------------------------


def _extract_continuation_token(node: Any) -> Optional[str]:
    if isinstance(node, dict):
        conts = node.get("continuations")
        if isinstance(conts, list) and conts:
            first = conts[0]
            if isinstance(first, dict):
                token = (first.get("nextContinuationData") or {}).get("continuation")
                if isinstance(token, str) and token:
                    return token
        cont_item = node.get("continuationItemRenderer")
        if isinstance(cont_item, dict):
            token = (
                cont_item.get("continuationEndpoint", {})
                .get("continuationCommand", {})
                .get("token")
            )
            if isinstance(token, str) and token:
                return token
        for val in node.values():
            found = _extract_continuation_token(val)
            if found:
                return found
    elif isinstance(node, list):
        for elem in node:
            found = _extract_continuation_token(elem)
            if found:
                return found
    return None


def _strip_vl(browse_id: Optional[str]) -> Optional[str]:
    if browse_id and browse_id.startswith("VL") and len(browse_id) > 2:
        return browse_id[2:]
    return None


def _find_video_id_nested(node: Any) -> Optional[str]:
    if isinstance(node, dict):
        we = node.get("watchEndpoint")
        if isinstance(we, dict):
            vid = validate_video_id(we.get("videoId"))
            if vid:
                return vid
        pid = node.get("playlistItemData")
        if isinstance(pid, dict):
            vid = validate_video_id(pid.get("videoId"))
            if vid:
                return vid
        vid = validate_video_id(node.get("videoId"))
        if vid:
            return vid
        for val in node.values():
            found = _find_video_id_nested(val)
            if found:
                return found
    elif isinstance(node, list):
        for elem in node:
            found = _find_video_id_nested(elem)
            if found:
                return found
    return None


def _duration_from_subtitle(subtitle: str) -> float:
    for part in reversed([p.strip() for p in subtitle.split("•")]):
        dur = parse_youtube_duration(part)
        if dur > 0:
            return dur
    return 0.0


def _make_playlist_item(
    browse_id: Optional[str],
    playlist_id: Optional[str],
    seed_video_id: Optional[str],
    title: str,
    subtitle: str,
    thumbnail: str,
    is_mix: bool,
) -> dict:
    pid = playlist_id or browse_id or title
    return {
        "kind": "playlist",
        "id": f"playlist-{pid}",
        "playlist": {
            "id": pid,
            "browseId": browse_id,
            "playlistId": playlist_id,
            "seedVideoId": seed_video_id,
            "title": title,
            "subtitle": subtitle or ("YouTube Mix" if is_mix else "Playlist"),
            "thumbnailURL": thumbnail
            or (f"https://i.ytimg.com/vi/{seed_video_id}/hqdefault.jpg" if seed_video_id else ""),
            "isMix": is_mix,
        },
    }


def _make_track_item(track: dict) -> dict:
    return {
        "kind": "track",
        "id": f"track-{track['videoID']}",
        "track": track,
    }


def _parse_music_two_row(item: Dict[str, Any]) -> Optional[dict]:
    title = extract_text(item.get("title")) or "Không có tiêu đề"
    subtitle = extract_text(item.get("subtitle")) or "YouTube Music"
    thumb = extract_thumbnail_url(item.get("thumbnailRenderer")) or ""
    nav = item.get("navigationEndpoint") or {}

    browse_ep = nav.get("browseEndpoint") or {}
    browse_id = browse_ep.get("browseId")
    if isinstance(browse_id, str) and (browse_id.startswith("VL") or browse_id.startswith("MPRE")):
        pid = _strip_vl(browse_id)
        is_mix = browse_id.startswith("VLRD") or (pid or "").startswith("RD") or "mix" in title.lower()
        return _make_playlist_item(browse_id, pid, None, title, subtitle, thumb, is_mix)

    watch_pl = nav.get("watchPlaylistEndpoint") or {}
    if isinstance(watch_pl.get("playlistId"), str) and watch_pl["playlistId"]:
        pid = watch_pl["playlistId"]
        is_mix = pid.startswith("RD") or "mix" in title.lower()
        return _make_playlist_item(None, pid, None, title, subtitle, thumb, is_mix)

    watch_ep = nav.get("watchEndpoint") or {}
    vid = validate_video_id(watch_ep.get("videoId"))
    if vid:
        pid = watch_ep.get("playlistId")
        dur = _duration_from_subtitle(subtitle)
        if isinstance(pid, str) and pid.startswith("RD") and dur <= 0:
            return _make_playlist_item(None, pid, vid, title, subtitle, thumb, True)
        channel = subtitle.split("•")[0].strip() or "YouTube Music"
        return _make_track_item(
            {
                "videoID": vid,
                "title": title,
                "channelName": channel,
                "duration": dur,
                "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            }
        )

    nested_vid = _find_video_id_nested(item)
    if nested_vid:
        channel = subtitle.split("•")[0].strip() or "YouTube Music"
        return _make_track_item(
            {
                "videoID": nested_vid,
                "title": title,
                "channelName": channel,
                "duration": _duration_from_subtitle(subtitle),
                "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{nested_vid}/hqdefault.jpg",
            }
        )
    return None


def _parse_music_responsive_item(item: Dict[str, Any]) -> Optional[dict]:
    title = "Không có tiêu đề"
    subtitle = "YouTube Music"
    duration = 0.0

    flex = item.get("flexColumns") or []
    if len(flex) > 0 and isinstance(flex[0], dict):
        col = flex[0].get("musicResponsiveListItemFlexColumnRenderer") or {}
        title = extract_text(col.get("text")) or title
    if len(flex) > 1 and isinstance(flex[1], dict):
        col = flex[1].get("musicResponsiveListItemFlexColumnRenderer") or {}
        subtitle = extract_text(col.get("text")) or subtitle
        duration = _duration_from_subtitle(subtitle)

    fixed = item.get("fixedColumns") or []
    if fixed and isinstance(fixed[0], dict):
        col = fixed[0].get("musicResponsiveListItemFixedColumnRenderer") or {}
        parsed = parse_youtube_duration(extract_text(col.get("text")))
        if parsed > 0:
            duration = parsed

    thumb = extract_thumbnail_url(item.get("thumbnail")) or ""
    nav = item.get("navigationEndpoint") or {}

    browse_id = (nav.get("browseEndpoint") or {}).get("browseId")
    if isinstance(browse_id, str) and (browse_id.startswith("VL") or browse_id.startswith("MPRE")):
        pid = _strip_vl(browse_id)
        is_mix = browse_id.startswith("VLRD") or (pid or "").startswith("RD")
        return _make_playlist_item(browse_id, pid, None, title, subtitle, thumb, is_mix)

    watch_pl_id = (nav.get("watchPlaylistEndpoint") or {}).get("playlistId")
    if isinstance(watch_pl_id, str) and watch_pl_id:
        return _make_playlist_item(None, watch_pl_id, None, title, subtitle, thumb, watch_pl_id.startswith("RD"))

    vid = _find_video_id_nested(item)
    if not vid:
        return None
    artist = subtitle.split("•")[0].strip() or "YouTube Music"
    return _make_track_item(
        {
            "videoID": vid,
            "title": title,
            "channelName": artist,
            "duration": duration,
            "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
        }
    )


def _collect_music_shelves(node: Any, sections: List[dict]) -> None:
    if isinstance(node, dict):
        for key in ("musicCarouselShelfRenderer", "musicShelfRenderer"):
            shelf = node.get(key)
            if isinstance(shelf, dict):
                header = shelf.get("header") or {}
                basic = header.get("musicCarouselShelfBasicHeaderRenderer") or {}
                title = extract_text(basic.get("title")) or extract_text(shelf.get("title")) or "Đề xuất âm nhạc"
                items: List[dict] = []
                seen: Set[str] = set()
                for entry in shelf.get("contents") or []:
                    if not isinstance(entry, dict):
                        continue
                    parsed = None
                    if "musicTwoRowItemRenderer" in entry:
                        parsed = _parse_music_two_row(entry["musicTwoRowItemRenderer"])
                    elif "musicResponsiveListItemRenderer" in entry:
                        parsed = _parse_music_responsive_item(entry["musicResponsiveListItemRenderer"])
                    if parsed and parsed["id"] not in seen:
                        seen.add(parsed["id"])
                        items.append(parsed)
                if items:
                    sections.append(
                        {"id": f"music-{len(sections)}-{title}", "title": title, "items": items}
                    )
                return
        for val in node.values():
            _collect_music_shelves(val, sections)
    elif isinstance(node, list):
        for elem in node:
            _collect_music_shelves(elem, sections)


def _is_ad_or_shorts(d: Dict[str, Any]) -> bool:
    if any(
        k in d
        for k in (
            "adSlotRenderer",
            "promotedSparklesWebRenderer",
            "promotedVideoRenderer",
            "reelShelfRenderer",
            "reelItemRenderer",
            "shortsLockupViewModel",
        )
    ):
        return True
    rs = d.get("richShelfRenderer")
    if isinstance(rs, dict):
        title = (extract_text(rs.get("title")) or "").lower()
        if "shorts" in title:
            return True
    return False


def _parse_video_home_renderer(d: Dict[str, Any]) -> Optional[dict]:
    vr = d.get("videoRenderer") or d.get("gridVideoRenderer")
    if isinstance(vr, dict):
        track = _parse_video_renderer(vr)
        return _make_track_item(track) if track else None

    for key, force_mix in (("playlistRenderer", False), ("radioRenderer", True)):
        pr = d.get(key)
        if isinstance(pr, dict):
            nav = pr.get("navigationEndpoint") or {}
            we = nav.get("watchEndpoint") or {}
            be = nav.get("browseEndpoint") or {}
            pid = pr.get("playlistId") or we.get("playlistId")
            bid = be.get("browseId")
            seed = validate_video_id(we.get("videoId"))
            if not pid and not bid:
                return None
            title = extract_text(pr.get("title")) or "Danh sách phát"
            channel = (
                extract_text(pr.get("shortBylineText"))
                or extract_text(pr.get("longBylineText"))
                or ("YouTube Mix" if force_mix else "Playlist")
            )
            count = extract_text(pr.get("videoCountText"))
            subtitle = " • ".join(p for p in (channel, count) if p)
            thumb = extract_thumbnail_url(pr.get("thumbnail")) or extract_thumbnail_url(pr.get("thumbnails")) or ""
            is_mix = force_mix or (isinstance(pid, str) and pid.startswith("RD"))
            return _make_playlist_item(bid, pid, seed, title, subtitle, thumb, is_mix)

    tile = d.get("tileRenderer")
    if isinstance(tile, dict):
        header = (tile.get("header") or {}).get("tileHeaderRenderer") or {}
        meta = (tile.get("metadata") or {}).get("tileMetadataRenderer") or {}
        title = extract_text(meta.get("title")) or "Không có tiêu đề"
        lines = meta.get("lines") or []
        sub_parts: List[str] = []
        for ln in lines:
            if isinstance(ln, dict):
                lr = ln.get("lineRenderer") or {}
                items_ln = lr.get("items") or []
                for it in items_ln:
                    if isinstance(it, dict):
                        txt = extract_text((it.get("lineItemRenderer") or {}).get("text"))
                        if txt:
                            sub_parts.append(txt)
        subtitle = " • ".join(sub_parts[:2])
        thumb = extract_thumbnail_url(header.get("thumbnail")) or extract_thumbnail_url(tile.get("header")) or ""
        dur_text = ""
        for ov in header.get("thumbnailOverlays") or []:
            if isinstance(ov, dict):
                tso = ov.get("thumbnailOverlayTimeStatusRenderer") or {}
                if tso.get("text"):
                    dur_text = extract_text(tso.get("text"))
                    break
        dur = parse_youtube_duration(dur_text)
        nav = tile.get("onSelectCommand") or {}
        we = nav.get("watchEndpoint") or {}
        be = nav.get("browseEndpoint") or {}
        wpe = nav.get("watchPlaylistEndpoint") or {}
        ep_vid = validate_video_id(we.get("videoId") or tile.get("contentId"))
        ep_pid = we.get("playlistId") or wpe.get("playlistId")
        ep_bid = be.get("browseId")
        ctype = str(tile.get("contentType") or "").upper()
        is_mix = (
            "RADIO" in ctype
            or "MIX" in ctype
            or (isinstance(ep_pid, str) and ep_pid.startswith("RD"))
            or "mix" in title.lower()
        )
        is_pl = "PLAYLIST" in ctype or is_mix or bool(ep_pid and not dur)
        if is_pl and (ep_pid or ep_bid):
            return _make_playlist_item(ep_bid, ep_pid, ep_vid, title, subtitle, thumb, is_mix)
        if ep_vid:
            return _make_track_item(
                {
                    "videoID": ep_vid,
                    "title": title,
                    "channelName": sub_parts[0] if sub_parts else "YouTube",
                    "duration": dur,
                    "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{ep_vid}/hqdefault.jpg",
                }
            )

    lockup = d.get("lockupViewModel")
    if isinstance(lockup, dict):
        ctype = str(lockup.get("contentType") or "").upper()
        cid = str(lockup.get("contentId") or "")
        meta = (lockup.get("metadata") or {}).get("lockupMetadataViewModel") or {}
        title = (meta.get("title") or {}).get("content") or "Không có tiêu đề"
        rows = (meta.get("metadata") or {}).get("contentMetadataViewModel", {}).get("metadataRows") or []
        sub_parts: List[str] = []
        for row in rows:
            if isinstance(row, dict):
                for part in row.get("metadataParts") or []:
                    if isinstance(part, dict):
                        txt = (part.get("text") or {}).get("content")
                        if txt:
                            sub_parts.append(txt)
        subtitle = " • ".join(sub_parts[:2])
        thumb = extract_thumbnail_url(lockup.get("contentImage")) or ""
        cmd = (
            lockup.get("rendererContext", {})
            .get("commandContext", {})
            .get("onTap", {})
            .get("innertubeCommand", {})
        )
        we = cmd.get("watchEndpoint") or {}
        be = cmd.get("browseEndpoint") or {}
        ep_vid = validate_video_id(we.get("videoId"))
        ep_pid = we.get("playlistId")
        ep_bid = be.get("browseId")

        is_mix = "MIX" in ctype or (isinstance(ep_pid, str) and ep_pid.startswith("RD")) or cid.startswith("RD")
        is_pl = "PLAYLIST" in ctype or is_mix
        if is_pl:
            pid = ep_pid or (cid or None)
            bid = ep_bid or (f"VL{pid}" if pid and not is_mix else None)
            if not pid and not bid:
                return None
            return _make_playlist_item(bid, pid, ep_vid, title, subtitle, thumb, is_mix)
        if "VIDEO" in ctype or ep_vid:
            vid = ep_vid or validate_video_id(cid)
            if not vid:
                return None
            return _make_track_item(
                {
                    "videoID": vid,
                    "title": title,
                    "channelName": subtitle or "YouTube",
                    "duration": 0.0,
                    "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                }
            )
    return None


def _collect_video_shelves(
    node: Any,
    named_sections: List[dict],
    loose_items: List[dict],
    seen: Set[str],
) -> None:
    if isinstance(node, dict):
        if _is_ad_or_shorts(node):
            return
        shelf = node.get("shelfRenderer")
        if isinstance(shelf, dict):
            title = extract_text(shelf.get("title")) or "Đề xuất"
            shelf_items: List[dict] = []
            _collect_video_shelves(shelf.get("content"), named_sections, shelf_items, seen)
            if shelf_items:
                named_sections.append(
                    {"id": f"video-shelf-{len(named_sections)}-{title}", "title": title, "items": shelf_items}
                )
            return
        parsed = _parse_video_home_renderer(node)
        if parsed and parsed["id"] not in seen:
            seen.add(parsed["id"])
            loose_items.append(parsed)
            return
        for val in node.values():
            _collect_video_shelves(val, named_sections, loose_items, seen)
    elif isinstance(node, list):
        for elem in node:
            _collect_video_shelves(elem, named_sections, loose_items, seen)


def _parse_video_sections(
    data: Dict[str, Any],
    default_title: str,
    max_primary_items: int = 36,
) -> List[dict]:
    named: List[dict] = []
    loose: List[dict] = []
    _collect_video_shelves(data, named, loose, set())
    result: List[dict] = []
    if loose:
        primary = loose[:max_primary_items]
        result.append(
            {
                "id": f"video-primary-{primary[0]['id']}",
                "title": default_title,
                "items": primary,
            }
        )
        rest = loose[max_primary_items:]
        if rest:
            result.append(
                {
                    "id": f"video-more-{rest[0]['id']}",
                    "title": "Khám phá thêm",
                    "items": rest[:24],
                }
            )
    result.extend(named)
    return result


def _merge_sections(existing: List[dict], incoming: List[dict]) -> List[dict]:
    result = [dict(s, items=list(s["items"])) for s in existing]
    by_title = {s["title"].lower(): idx for idx, s in enumerate(result)}
    for sec in incoming:
        if not sec.get("items"):
            continue
        key = sec["title"].lower()
        if key in by_title:
            target = result[by_title[key]]
            seen_ids = {i["id"] for i in target["items"]}
            for item in sec["items"]:
                if item["id"] not in seen_ids:
                    seen_ids.add(item["id"])
                    target["items"].append(item)
        else:
            by_title[key] = len(result)
            result.append(sec)
    return result


_yt_user_music_feed_cache: TTLCache[dict] = TTLCache(max_entries=200)
USER_MUSIC_FEED_TTL = 15 * 60  # 15 minutes per user


def _format_vn_view_count(raw_views: Any) -> str:
    try:
        v = int(raw_views)
    except (TypeError, ValueError):
        return ""
    if v <= 0:
        return ""
    if v >= 1_000_000_000:
        s = f"{v / 1_000_000_000:.1f}".rstrip("0").rstrip(".").replace(".", ",")
        return f"{s} T lượt xem"
    if v >= 1_000_000:
        s = f"{v / 1_000_000:.1f}".rstrip("0").rstrip(".").replace(".", ",")
        return f"{s} Tr lượt xem"
    if v >= 1_000:
        return f"{v // 1_000} N lượt xem"
    return f"{v} lượt xem"


def _parse_web_rd_mix_videos(data: Any) -> List[dict]:
    """Parses playlistPanelVideoRenderer items from www.youtube.com/youtubei/v1/next (RD{videoId})."""
    out: List[dict] = []
    seen: Set[str] = set()

    def _walk(node: Any) -> None:
        if isinstance(node, list):
            for it in node:
                _walk(it)
            return
        if not isinstance(node, dict):
            return
        panel_item = node.get("playlistPanelVideoRenderer")
        if isinstance(panel_item, dict):
            vid = validate_video_id(panel_item.get("videoId"))
            if vid and vid not in seen:
                # Skip live badges
                badges = panel_item.get("badges") or []
                is_live = any(
                    "LIVE" in str(b).upper() or "TRỰC TIẾP" in str(b).upper()
                    for b in badges
                )
                len_text = _runs_text(panel_item.get("lengthText"))
                dur = _parse_duration_text(len_text) if len_text else 0
                if not is_live and (dur == 0 or dur >= 60):
                    title = _runs_text(panel_item.get("title")).strip()
                    channel = (
                        _runs_text(panel_item.get("shortBylineText")).strip()
                        or _runs_text(panel_item.get("longBylineText")).strip()
                        or "YouTube"
                    )
                    if title:
                        seen.add(vid)
                        out.append(
                            {
                                "videoID": vid,
                                "title": title,
                                "channelName": channel,
                                "duration": dur,
                                "thumbnailURL": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                            }
                        )
            return
        for val in node.values():
            if isinstance(val, (dict, list)):
                _walk(val)

    _walk(data)
    return out


async def get_valid_google_access_token(
    device_id: Optional[str] = None,
    user_email: Optional[str] = None,
    header_access_token: Optional[str] = None,
    header_refresh_token: Optional[str] = None,
) -> Tuple[Optional[str], Optional[str], Optional[dict], Optional[str]]:
    """
    Resolves a valid Google OAuth access_token by checking headers AND SQLite `devices` (via X-Device-Id / user_email).
    Automatically refreshes expired access_token using refresh_token and updates SQLite.
    Returns (access_token, refresh_token, refreshed_oauth_dict, resolved_email).
    """
    from backend.services.licensing import licensing_store

    stored = None
    if device_id or user_email:
        try:
            stored = await asyncio.to_thread(
                licensing_store.get_device_google_tokens_sync, device_id, user_email
            )
        except Exception:
            stored = None

    resolved_email = user_email or (stored.get("user_email") if stored else None)
    access_tok = (header_access_token or "").strip() or (stored.get("access_token") if stored else None)
    refresh_tok = (header_refresh_token or "").strip() or (stored.get("refresh_token") if stored else None)
    stored_exp = stored.get("expires_at") if stored else None
    refreshed_oauth: Optional[dict] = None

    # Persist header tokens into SQLite so X-Device-Id lookup always has fresh tokens
    if header_access_token and (device_id or resolved_email):
        try:
            await asyncio.to_thread(
                licensing_store.save_device_google_tokens_sync,
                device_id,
                resolved_email,
                access_tok,
                refresh_tok,
                None,
            )
        except Exception:
            pass

    # If access_token is missing or expired (and we have a refresh_token), refresh now
    is_expired = stored_exp is not None and stored_exp <= time.time() + 60 and not header_access_token
    if (not access_tok or is_expired) and refresh_tok:
        try:
            refreshed = await refresh_youtube_oauth_token(refresh_tok)
            new_tok = (refreshed or {}).get("access_token")
            if new_tok:
                access_tok = str(new_tok)
                refreshed_oauth = refreshed
                try:
                    await asyncio.to_thread(
                        licensing_store.save_device_google_tokens_sync,
                        device_id,
                        resolved_email,
                        access_tok,
                        refresh_tok,
                        int(refreshed.get("expires_in") or 3600),
                    )
                except Exception:
                    pass
        except Exception:
            pass

    return access_tok, refresh_tok, refreshed_oauth, resolved_email


async def build_youtube_user_music_feed(
    access_token: str,
    user_cache_key: Optional[str] = None,
    force_refresh: bool = False,
    refresh_token: Optional[str] = None,
    device_id: Optional[str] = None,
    user_email: Optional[str] = None,
) -> Tuple[Optional[dict], Optional[str], Optional[dict]]:
    """
    Builds a personalized YouTube Home -> Music feed strictly from the signed-in user's YouTube account:
      1. Liked Music (YouTube Data API v3 myRating=like)
      2. New Music Uploads from Subscribed Channels (subscriptions -> UU... uploads playlist -> videos)
      3. YouTube Web Mix (www.youtube.com/youtubei/v1/next RD{seed}, client WEB — NO music.youtube.com)
    Auto-refreshes access_token on 401 Unauthorized and retries once.
    Returns (payload_or_none, fallback_reason_or_none, refreshed_oauth_or_none).
    """
    if not access_token:
        return None, "no_linked_token", None
    cache_id = user_cache_key or hashlib.sha256(access_token.encode()).hexdigest()[:20]
    if not force_refresh:
        cached = _yt_user_music_feed_cache.get(cache_id)
        if cached is not None:
            return cached, None, None

    active_token = access_token
    refreshed_oauth: Optional[dict] = None
    client = _get_yt_http_client()

    async def _yt_api_status(url: str, params: dict, tok: str) -> Tuple[int, Optional[dict]]:
        try:
            r = await client.get(url, params=params, headers={"Authorization": f"Bearer {tok}"}, timeout=8.0)
            if r.status_code == 200:
                return 200, r.json()
            return r.status_code, None
        except Exception:
            return 0, None

    async def _yt_api(url: str, params: dict) -> Optional[dict]:
        _, data = await _yt_api_status(url, params, active_token)
        return data

    def _video_item_to_track(item: dict) -> Optional[Tuple[dict, str, bool]]:
        vid = validate_video_id(item.get("id"))
        if not vid:
            return None
        snip = item.get("snippet") or {}
        if str(snip.get("liveBroadcastContent") or "none").lower() == "live":
            return None
        dur = _parse_iso8601_duration((item.get("contentDetails") or {}).get("duration"))
        if 0 < dur < 60:
            return None
        cat_id = str(snip.get("categoryId") or "")
        is_music_cat = cat_id == "10"
        thumbs = snip.get("thumbnails") or {}
        thumb = (
            (thumbs.get("high") or thumbs.get("medium") or thumbs.get("standard") or {}).get("url")
            or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
        )
        stats = item.get("statistics") or {}
        view_text = _format_vn_view_count(stats.get("viewCount"))
        track = {
            "videoID": vid,
            "title": snip.get("title") or "Không có tiêu đề",
            "channelName": snip.get("channelTitle") or "YouTube",
            "duration": dur,
            "thumbnailURL": thumb,
            "viewCountText": view_text,
            "categoryId": cat_id,
        }
        return track, cat_id, is_music_cat

    # Step 1 & Step 2a in parallel: Liked videos + Subscriptions (with automatic 401 refresh + retry)
    (likes_code, likes_data), (subs_code, subs_data) = await asyncio.gather(
        _yt_api_status(
            "https://www.googleapis.com/youtube/v3/videos",
            {"part": "snippet,contentDetails,statistics", "myRating": "like", "maxResults": 30},
            active_token,
        ),
        _yt_api_status(
            "https://www.googleapis.com/youtube/v3/subscriptions",
            {"part": "snippet", "mine": "true", "maxResults": 30, "order": "relevance"},
            active_token,
        ),
    )

    if (likes_code == 401 or subs_code == 401) and refresh_token:
        try:
            refreshed = await refresh_youtube_oauth_token(refresh_token)
            new_tok = (refreshed or {}).get("access_token")
            if new_tok:
                active_token = str(new_tok)
                refreshed_oauth = refreshed
                try:
                    from backend.services.licensing import licensing_store
                    await asyncio.to_thread(
                        licensing_store.save_device_google_tokens_sync,
                        device_id,
                        user_email,
                        active_token,
                        refresh_token,
                        int(refreshed.get("expires_in") or 3600),
                    )
                except Exception:
                    pass
                (likes_code, likes_data), (subs_code, subs_data) = await asyncio.gather(
                    _yt_api_status(
                        "https://www.googleapis.com/youtube/v3/videos",
                        {"part": "snippet,contentDetails,statistics", "myRating": "like", "maxResults": 30},
                        active_token,
                    ),
                    _yt_api_status(
                        "https://www.googleapis.com/youtube/v3/subscriptions",
                        {"part": "snippet", "mine": "true", "maxResults": 30, "order": "relevance"},
                        active_token,
                    ),
                )
        except Exception:
            pass

    if likes_data is None and subs_data is None:
        if likes_code == 401 or subs_code == 401:
            return None, "youtube_api_401_expired", refreshed_oauth
        if likes_code == 403 or subs_code == 403:
            return None, "youtube_data_api_rejected", refreshed_oauth
        return None, f"youtube_api_error_{likes_code}_{subs_code}", refreshed_oauth

    liked_tracks: List[dict] = []
    liked_channels: Set[str] = set()
    for item in (likes_data or {}).get("items") or []:
        parsed = _video_item_to_track(item)
        if not parsed:
            continue
        track, _, is_music_cat = parsed
        dur = track["duration"]
        # Keep categoryId == "10" (Music) or music-length 90s-900s videos
        if is_music_cat or (90 <= dur <= 900):
            liked_tracks.append(track)
            if track["channelName"]:
                liked_channels.add(track["channelName"].lower())

    # Step 2b: Pick 6-8 subscribed channels (preferring music/liked channels) and fetch UU... uploads
    sub_channel_ids: List[str] = []
    sub_items = (subs_data or {}).get("items") or []
    music_hint_re = re.compile(
        r"(?:music|official|vevo|records|entertainment|audio|band|singer|rap|dj|remix|vpop|m-tp|prod)",
        re.IGNORECASE,
    )
    scored_subs: List[Tuple[int, str]] = []
    for sub in sub_items:
        snip = sub.get("snippet") or {}
        cid = str((snip.get("resourceId") or {}).get("channelId") or "")
        if not cid.startswith("UC"):
            continue
        title = str(snip.get("title") or "")
        desc = str(snip.get("description") or "")
        score = 0
        if title.lower() in liked_channels:
            score += 3
        if music_hint_re.search(title) or music_hint_re.search(desc[:160]):
            score += 2
        scored_subs.append((score, cid))
    scored_subs.sort(key=lambda x: x[0], reverse=True)
    sub_channel_ids = [cid for _, cid in scored_subs[:8]]

    async def _fetch_uploads_ids(channel_id: str) -> List[str]:
        uploads_pl = "UU" + channel_id[2:]
        data = await _yt_api(
            "https://www.googleapis.com/youtube/v3/playlistItems",
            {"part": "contentDetails", "playlistId": uploads_pl, "maxResults": 6},
        )
        vids: List[str] = []
        for it in (data or {}).get("items") or []:
            vid = validate_video_id((it.get("contentDetails") or {}).get("videoId"))
            if vid:
                vids.append(vid)
        return vids

    async def _fetch_web_rd_mix(seed_vid: str) -> List[dict]:
        try:
            data = await post_innertube(
                "https://www.youtube.com/youtubei/v1/next?prettyPrint=false",
                "https://www.youtube.com",
                "WEB",
                "2.20250602.01.00",
                {"videoId": seed_vid, "playlistId": f"RD{seed_vid}"},
            )
            return [t for t in _parse_web_rd_mix_videos(data) if t["videoID"] != seed_vid]
        except Exception:
            return []

    seed_ids = [t["videoID"] for t in liked_tracks[:4]]
    uploads_tasks = [_fetch_uploads_ids(cid) for cid in sub_channel_ids]
    mix_tasks = [_fetch_web_rd_mix(sid) for sid in seed_ids]

    uploads_results, mix_results = await asyncio.gather(
        asyncio.gather(*uploads_tasks, return_exceptions=True),
        asyncio.gather(*mix_tasks, return_exceptions=True),
    )

    # Batch-fetch metadata for subscription upload videos to filter strictly categoryId == "10" & duration >= 60s
    raw_sub_vids: List[str] = []
    seen_sub_vids: Set[str] = set()
    for res in uploads_results:
        if isinstance(res, list):
            for v in res:
                if v not in seen_sub_vids:
                    seen_sub_vids.add(v)
                    raw_sub_vids.append(v)

    sub_tracks: List[dict] = []
    if raw_sub_vids:
        sub_meta = await _yt_api(
            "https://www.googleapis.com/youtube/v3/videos",
            {
                "part": "snippet,contentDetails,statistics",
                "id": ",".join(raw_sub_vids[:45]),
            },
        )
        for item in (sub_meta or {}).get("items") or []:
            parsed = _video_item_to_track(item)
            if not parsed:
                continue
            track, _, is_music_cat = parsed
            if is_music_cat:
                sub_tracks.append(track)

    # Collect Web Mix tracks (and if user had no liked seeds, expand from top subscription music videos!)
    mix_tracks: List[dict] = []
    for res in mix_results:
        if isinstance(res, list):
            mix_tracks.extend(res)
    if not mix_tracks and sub_tracks:
        fallback_mix_results = await asyncio.gather(
            *(_fetch_web_rd_mix(t["videoID"]) for t in sub_tracks[:3]),
            return_exceptions=True,
        )
        for res in fallback_mix_results:
            if isinstance(res, list):
                mix_tracks.extend(res)

    # Enrich Web Mix tracks with viewCountText in 1 single batch call
    if mix_tracks:
        mix_vids = list(dict.fromkeys(t["videoID"] for t in mix_tracks[:30]))
        mix_stats = await _yt_api(
            "https://www.googleapis.com/youtube/v3/videos",
            {"part": "statistics,contentDetails", "id": ",".join(mix_vids)},
        )
        stats_by_id: Dict[str, Tuple[str, int]] = {}
        for item in (mix_stats or {}).get("items") or []:
            vid = validate_video_id(item.get("id"))
            if not vid:
                continue
            vt = _format_vn_view_count((item.get("statistics") or {}).get("viewCount"))
            dur = _parse_iso8601_duration((item.get("contentDetails") or {}).get("duration"))
            stats_by_id[vid] = (vt, dur)
        enriched_mix: List[dict] = []
        for t in mix_tracks:
            vt, real_dur = stats_by_id.get(t["videoID"], ("", t["duration"]))
            if 0 < real_dur < 60:
                continue
            enriched_mix.append(
                {
                    **t,
                    "duration": real_dur or t["duration"],
                    "viewCountText": vt,
                }
            )
        mix_tracks = enriched_mix

    if not liked_tracks and not sub_tracks and not mix_tracks:
        return None, "empty_account_history", refreshed_oauth

    # Step 4: Weighted interleaving — 40% Web Mix (8), 35% Subscriptions (7), 25% Liked (5) -> 16-20 videos
    target_total = 20
    pattern = ["mix", "sub", "mix", "like", "sub", "mix", "sub", "like", "mix", "sub"]
    buckets: Dict[str, List[dict]] = {
        "mix": list(mix_tracks),
        "sub": list(sub_tracks),
        "like": list(liked_tracks),
    }
    cursors = {"mix": 0, "sub": 0, "like": 0}
    seen_vids: Set[str] = set()
    seen_titles: Set[str] = set()
    final_tracks: List[dict] = []

    def _pop_next(bucket_name: str) -> Optional[dict]:
        arr = buckets[bucket_name]
        idx = cursors[bucket_name]
        while idx < len(arr):
            cand = arr[idx]
            idx += 1
            vid = cand["videoID"]
            tnorm = _clean_radio_title(cand.get("title", ""))
            if vid in seen_vids or (tnorm and tnorm in seen_titles):
                continue
            seen_vids.add(vid)
            if tnorm:
                seen_titles.add(tnorm)
            cursors[bucket_name] = idx
            return cand
        cursors[bucket_name] = idx
        return None

    for step in range(target_total * 2):
        if len(final_tracks) >= target_total:
            break
        bname = pattern[step % len(pattern)]
        picked = _pop_next(bname)
        if picked is None:
            for alt in ("mix", "sub", "like"):
                if alt != bname:
                    picked = _pop_next(alt)
                    if picked is not None:
                        break
        if picked is None:
            break
        final_tracks.append(picked)

    if not final_tracks:
        return None, "empty_account_history", refreshed_oauth

    payload = {
        "section": {
            "id": "video-youtube-account-music",
            "title": "Đề xuất cho bạn",
            "items": [_make_track_item(t) for t in final_tracks],
        },
        "recommendation_source": "youtube_account_music",
        "tracks": final_tracks,
        "liked_tracks": liked_tracks,
    }
    if not youtube_rejections.get():
        _yt_user_music_feed_cache.set(cache_id, payload, USER_MUSIC_FEED_TTL)
    return payload, None, refreshed_oauth


async def fetch_oauth_user_sections(oauth_token: str) -> List[dict]:
    """Fetches the signed-in Google/YouTube user's liked music, personal playlists, and subscribed channels."""
    headers = {"Authorization": f"Bearer {oauth_token}"}
    client = _get_yt_http_client()

    async def _req(url: str, params: dict) -> Optional[dict]:
        try:
            r = await client.get(url, params=params, headers=headers, timeout=9.0)
            return r.json() if r.status_code == 200 else None
        except Exception:
            return None

    likes_data, pl_data, subs_data = await asyncio.gather(
        _req(
            "https://www.googleapis.com/youtube/v3/videos",
            {"part": "snippet,contentDetails", "myRating": "like", "maxResults": 20},
        ),
        _req(
            "https://www.googleapis.com/youtube/v3/playlists",
            {"part": "snippet,contentDetails", "mine": "true", "maxResults": 16},
        ),
        _req(
            "https://www.googleapis.com/youtube/v3/subscriptions",
            {"part": "snippet", "mine": "true", "maxResults": 12, "order": "relevance"},
        ),
    )

    return await build_oauth_user_sections(likes_data, pl_data, subs_data)


async def build_oauth_user_sections(likes_data, pl_data, subs_data) -> List[dict]:
    sections: List[dict] = []
    # 1. Liked music / videos (prioritize YouTube Music categoryId == "10")
    seed_artists: List[str] = []
    if likes_data:
        music_likes: List[dict] = []
        all_likes: List[dict] = []
        for item in likes_data.get("items") or []:
            vid = validate_video_id(item.get("id"))
            if not vid:
                continue
            snip = item.get("snippet") or {}
            thumbs = snip.get("thumbnails") or {}
            thumb = (
                (thumbs.get("high") or thumbs.get("medium") or thumbs.get("default") or {}).get("url")
                or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            )
            dur = _parse_iso8601_duration((item.get("contentDetails") or {}).get("duration"))
            channel = snip.get("channelTitle") or "YouTube"
            entry = _make_track_item(
                {
                    "videoID": vid,
                    "title": snip.get("title") or "Không có tiêu đề",
                    "channelName": channel,
                    "duration": dur,
                    "thumbnailURL": thumb,
                }
            )
            all_likes.append(entry)
            if str(snip.get("categoryId") or "") == "10":
                music_likes.append(entry)
                if channel and channel not in seed_artists:
                    seed_artists.append(channel)
        chosen_likes = music_likes if len(music_likes) >= 3 else all_likes
        if chosen_likes:
            sections.append(
                {
                    "id": "oauth-liked",
                    "title": "Nhạc bạn đã thích" if music_likes else "Video bạn đã thích",
                    "items": chosen_likes[:16],
                }
            )

    # 2. User's personal YouTube playlists
    if pl_data:
        pl_items = []
        for item in pl_data.get("items") or []:
            pid = item.get("id")
            if not pid:
                continue
            snip = item.get("snippet") or {}
            thumbs = snip.get("thumbnails") or {}
            thumb = (thumbs.get("high") or thumbs.get("medium") or thumbs.get("default") or {}).get("url") or ""
            count = (item.get("contentDetails") or {}).get("itemCount", 0)
            pl_items.append(
                _make_playlist_item(
                    f"VL{pid}",
                    pid,
                    None,
                    snip.get("title") or "Playlist của bạn",
                    f"{count} bài hát",
                    thumb,
                    False,
                )
            )
        if pl_items:
            sections.append(
                {"id": "oauth-playlists", "title": "Playlist YouTube của bạn", "items": pl_items}
            )

    # Keep subscribed channels accessible even when track discovery is unavailable.
    sub_channels: List[str] = []
    subscription_items = []
    seen_channels: Set[str] = set()
    for item in (subs_data or {}).get("items") or []:
        snip = item.get("snippet") or {}
        title = str(snip.get("title") or "").strip()
        channel_id = str((snip.get("resourceId") or {}).get("channelId") or "")
        if title and title not in sub_channels:
            sub_channels.append(title)
        if not title or not re.fullmatch(r"UC[A-Za-z0-9_-]{22}", channel_id) or channel_id in seen_channels:
            continue
        seen_channels.add(channel_id)
        uploads = "UU" + channel_id[2:]
        thumbnail = extract_thumbnail_url(snip.get("thumbnails")) or ""
        subscription_items.append(_make_playlist_item(
            f"VL{uploads}", uploads, None, title, "Video từ kênh bạn theo dõi", thumbnail, False,
        ))
    if subscription_items:
        sections.append({
            "id": "oauth-subscriptions", "title": "Kênh YouTube bạn theo dõi", "items": subscription_items,
        })

    taste_queries = (sub_channels[:2] or seed_artists[:2])
    if taste_queries:
        rec_items: List[dict] = []
        seen_rec: Set[str] = set()
        for artist_name in taste_queries:
            try:
                found = await search_youtube(f"{artist_name} music")
                for t in found[:6]:
                    vid = t.get("videoID")
                    if vid and vid not in seen_rec:
                        seen_rec.add(vid)
                        rec_items.append(_make_track_item(t))
            except Exception:
                continue
        if rec_items:
            sections.append(
                {
                    "id": "oauth-subs-recs",
                    "title": "Từ kênh bạn theo dõi" if sub_channels else "Đề xuất theo gu của bạn",
                    "items": rec_items[:12],
                }
            )

    return sections


def _parse_iso8601_duration(iso: Optional[str]) -> float:
    if not iso or not iso.startswith("PT"):
        return 0.0
    m = re.match(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", iso)
    if not m:
        return 0.0
    h = int(m.group(1) or 0)
    mins = int(m.group(2) or 0)
    secs = int(m.group(3) or 0)
    return float(h * 3600 + mins * 60 + secs)


def _convert_ytmusic_home_shelves(raw_shelves: List[Dict[str, Any]]) -> List[dict]:
    """Converts ytmusicapi get_home() shelf dicts into BinMusic HomeSection format."""
    sections: List[dict] = []
    for idx, shelf in enumerate(raw_shelves):
        if not isinstance(shelf, dict):
            continue
        title = str(shelf.get("title") or "Đề xuất âm nhạc").strip()
        contents = shelf.get("contents") or []
        items: List[dict] = []
        seen: Set[str] = set()
        for entry in contents:
            if not isinstance(entry, dict):
                continue
            item_title = str(entry.get("title") or "Không có tiêu đề").strip()
            thumbs = entry.get("thumbnails") or []
            thumb = ""
            if isinstance(thumbs, list) and thumbs and isinstance(thumbs[-1], dict):
                thumb = str(thumbs[-1].get("url") or "")

            vid = validate_video_id(entry.get("videoId"))
            pid = entry.get("playlistId")
            bid = entry.get("browseId")

            if vid and not (isinstance(pid, str) and pid.startswith("RD") and not entry.get("artists")):
                artists = entry.get("artists") or []
                artist_names = [
                    str(a.get("name") or "").strip()
                    for a in artists
                    if isinstance(a, dict) and str(a.get("name") or "").strip()
                ]
                channel = ", ".join(artist_names) or "YouTube Music"
                dur = float(entry.get("duration_seconds") or 0) or parse_youtube_duration(entry.get("duration"))
                if not item_title:
                    continue
                parsed = _make_track_item(
                    {
                        "videoID": vid,
                        "title": item_title,
                        "channelName": channel,
                        "duration": dur,
                        "thumbnailURL": thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                    }
                )
            elif pid or (isinstance(bid, str) and (bid.startswith("VL") or bid.startswith("MPRE"))):
                pl_id = str(pid) if pid else _strip_vl(bid)
                if not pl_id and not (isinstance(bid, str) and (bid.startswith("VL") or bid.startswith("MPRE"))):
                    continue
                is_mix = (
                    (pl_id or "").startswith("RD")
                    or (isinstance(bid, str) and bid.startswith("VLRD"))
                    or "mix" in item_title.lower()
                )
                desc = str(entry.get("description") or "").strip()
                if not desc:
                    authors = entry.get("author") or entry.get("artists") or []
                    if isinstance(authors, list):
                        desc = ", ".join(a.get("name", "") for a in authors if isinstance(a, dict) and a.get("name"))
                parsed = _make_playlist_item(bid, pl_id, vid, item_title, desc, thumb, is_mix)
            else:
                # Skip non-playable entries (artist profiles, podcast hubs, etc.)
                continue

            if parsed and parsed["id"] not in seen:
                seen.add(parsed["id"])
                items.append(parsed)
        if items:
            sections.append({"id": f"ytm-{idx}-{title}", "title": title, "items": items})
    return sections


def _fetch_ytmusicapi_home_sync(norm_cookie: str, limit: int = 8) -> List[dict]:
    if _YTMusic is None:
        return []
    auth_header = make_sapisidhash_header(norm_cookie, "https://music.youtube.com")
    if not auth_header:
        return []
    auth_dict = {
        "User-Agent": _USER_AGENT,
        "Accept": "*/*",
        "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
        "Content-Type": "application/json",
        "X-Goog-AuthUser": "0",
        "x-origin": "https://music.youtube.com",
        "Origin": "https://music.youtube.com",
        "Cookie": norm_cookie,
        "Authorization": auth_header,
    }
    ytm = _YTMusic(auth=json.dumps(auth_dict), language="vi")
    raw_home = ytm.get_home(limit=limit)
    return _convert_ytmusic_home_shelves(raw_home or [])


async def fetch_home_page(
    mode: str = "music",
    continuation: Optional[str] = None,
    cookie_header: Optional[str] = None,
    oauth_token: Optional[str] = None,
) -> dict:
    norm_cookie = normalize_cookie_header(cookie_header)
    if mode == "video":
        extra = {"continuation": continuation} if continuation else {"browseId": "FEwhat_to_watch"}
        data = await post_innertube(
            "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
            "https://www.youtube.com",
            "WEB",
            "2.20250602.01.00",
            extra,
            cookie_header=norm_cookie,
            oauth_token=oauth_token,
        )
        logged_out = _is_innertube_logged_out(data)
        cookie_expired = bool(norm_cookie and logged_out is True)
        personalized = bool((norm_cookie and logged_out is False) or (oauth_token and not norm_cookie and logged_out is not True))
        default_title = (
            "Khám phá thêm"
            if continuation
            else ("Đề xuất cho bạn" if personalized else "Video thịnh hành")
        )
        return {
            "sections": _parse_video_sections(data, default_title),
            "continuationToken": _extract_continuation_token(data),
            "personalized": personalized,
            "cookieExpired": cookie_expired,
        }

    extra = {"continuation": continuation} if continuation else {"browseId": "FEmusic_home"}
    data = await post_innertube(
        "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false",
        "https://music.youtube.com",
        "WEB_REMIX",
        "1.20250602.01.00",
        extra,
        cookie_header=norm_cookie,
        oauth_token=oauth_token,
    )
    logged_out = _is_innertube_logged_out(data)
    cookie_expired = bool(norm_cookie and logged_out is True)
    personalized = bool((norm_cookie and logged_out is False) or (oauth_token and not norm_cookie and logged_out is not True))
    sections: List[dict] = []
    _collect_music_shelves(data, sections)
    return {
        "sections": sections,
        "continuationToken": _extract_continuation_token(data),
        "personalized": personalized,
        "cookieExpired": cookie_expired,
    }


def _extract_music_chip_command(node: Any) -> Optional[Dict[str, Any]]:
    """Finds the exact InnerTube command (continuation or browseEndpoint) for the 'Music' / 'Âm nhạc' chip on YouTube Home."""
    if isinstance(node, dict):
        chip = node.get("chipCloudChipRenderer")
        if isinstance(chip, dict):
            label = extract_text(chip.get("text")).strip().lower()
            if label in ("music", "âm nhạc", "nhạc"):
                nav = chip.get("navigationEndpoint") or {}
                tok = (nav.get("continuationCommand") or {}).get("token")
                if isinstance(tok, str) and tok:
                    return {"continuation": tok}
                be = nav.get("browseEndpoint") or {}
                bid = be.get("browseId")
                if isinstance(bid, str) and bid:
                    cmd: Dict[str, Any] = {"browseId": bid}
                    if be.get("params"):
                        cmd["params"] = be["params"]
                    return cmd
        for val in node.values():
            found = _extract_music_chip_command(val)
            if found:
                return found
    elif isinstance(node, list):
        for elem in node:
            found = _extract_music_chip_command(elem)
            if found:
                return found
    return None


async def fetch_youtube_music_chip_home(
    oauth_token: Optional[str] = None,
    cookie_header: Optional[str] = None,
) -> List[dict]:
    """Fetches the exact personalized YouTube Home -> Music chip feed (My Mix, Mix - ..., Artist mixes for you)."""
    sections: List[dict] = []

    # 1. Primary: YouTube Home (FEwhat_to_watch) -> select the account's 'Music' / 'Âm nhạc' chip
    client_configs = []
    if oauth_token:
        client_configs.append(("TVHTML5", "7.20250602.08.00"))
    if cookie_header or oauth_token:
        client_configs.append(("WEB", "2.20250602.01.00"))

    for client_name, client_ver in client_configs:
        try:
            home_data = await post_innertube(
                "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                "https://www.youtube.com",
                client_name,
                client_ver,
                {"browseId": "FEwhat_to_watch"},
                cookie_header=cookie_header if client_name == "WEB" else None,
                oauth_token=oauth_token,
            )
            chip_cmd = _extract_music_chip_command(home_data)
            if chip_cmd:
                music_tab_data = await post_innertube(
                    "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                    "https://www.youtube.com",
                    client_name,
                    client_ver,
                    chip_cmd,
                    cookie_header=cookie_header if client_name == "WEB" else None,
                    oauth_token=oauth_token,
                )
                chip_secs = _parse_video_sections(music_tab_data, "Đề xuất Âm nhạc từ YouTube")
                if chip_secs:
                    sections = _merge_sections(sections, chip_secs)
                    # Follow up to 2 continuation pages so the Music tab shelf has 30-40+ real items
                    next_tok = _extract_continuation_token(music_tab_data)
                    for _ in range(2):
                        if not next_tok or sum(len(s.get("items") or []) for s in sections) >= 42:
                            break
                        try:
                            cont_data = await post_innertube(
                                "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                                "https://www.youtube.com",
                                client_name,
                                client_ver,
                                {"continuation": next_tok},
                                cookie_header=cookie_header if client_name == "WEB" else None,
                                oauth_token=oauth_token,
                            )
                            cont_secs = _parse_video_sections(cont_data, "Đề xuất Âm nhạc từ YouTube")
                            if cont_secs:
                                sections = _merge_sections(sections, cont_secs)
                            next_tok = _extract_continuation_token(cont_data)
                        except Exception:
                            break
                    break
        except Exception:
            continue

    # 2. Fallback: TVHTML5 FEtopics_music (YouTube Music topic hub for signed-in TV OAuth)
    if not sections and oauth_token:
        try:
            tv_data = await post_innertube(
                "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                "https://www.youtube.com",
                "TVHTML5",
                "7.20250602.08.00",
                {"browseId": "FEtopics_music"},
                oauth_token=oauth_token,
            )
            tv_secs = _parse_video_sections(tv_data, "Đề xuất Âm nhạc từ YouTube")
            if tv_secs:
                sections = _merge_sections(sections, tv_secs)
                next_tok = _extract_continuation_token(tv_data)
                for _ in range(2):
                    if not next_tok or sum(len(s.get("items") or []) for s in sections) >= 42:
                        break
                    try:
                        cont_data = await post_innertube(
                            "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                            "https://www.youtube.com",
                            "TVHTML5",
                            "7.20250602.08.00",
                            {"continuation": next_tok},
                            oauth_token=oauth_token,
                        )
                        cont_secs = _parse_video_sections(cont_data, "Đề xuất Âm nhạc từ YouTube")
                        if cont_secs:
                            sections = _merge_sections(sections, cont_secs)
                        next_tok = _extract_continuation_token(cont_data)
                    except Exception:
                        break
        except Exception:
            pass

    return sections


_music_home_cursors: TTLCache[str] = TTLCache(max_entries=500)
_music_home_rotations: TTLCache[int] = TTLCache(max_entries=500)
_NON_MUSIC_HOME = re.compile(
    r"\b(?:bong da|the thao|football|soccer|nba|premier league|match day|sports?|highlights?|"
    r"phim|hai kich|tieu pham|sitcom|comedy|movie|trailer|podcast|tin tuc|gameplay)\b"
)
_MUSIC_HOME_LABEL = re.compile(r"\b(?:nhac|music|audio|mv|lyric(?:s)?|song|remix|album|live session)\b")
_HOME_GENRES = (
    re.compile(r"\b(?:bolero|nhac vang|tru tinh xua)\b"),
    re.compile(r"\b(?:cai luong|vong co)\b"),
)


async def fetch_account_music_home(token: str, identity: str, refresh: bool = False) -> tuple:
    cursor = _music_home_cursors.get(identity) if refresh else None
    for continuation in ((cursor, None) if cursor else (None,)):
        try:
            page = await fetch_home_page(mode="music", continuation=continuation, oauth_token=token)
        except (httpx.HTTPError, ValueError):
            continue
        if page.get("personalized") and page.get("sections"):
            sections = page["sections"]
            next_cursor = page.get("continuationToken")
            video_ids = {
                item["track"]["videoID"]
                for section in sections for item in section["items"] if item["kind"] == "track"
            }
            if next_cursor and next_cursor != continuation and len(video_ids) < 30:
                try:
                    more = await fetch_home_page(mode="music", continuation=next_cursor, oauth_token=token)
                    if more.get("personalized") and more.get("sections"):
                        sections = _merge_sections(sections, more["sections"])
                        next_cursor = more.get("continuationToken")
                except (httpx.HTTPError, ValueError):
                    pass
            if next_cursor and next_cursor != cursor and next_cursor != continuation:
                _music_home_cursors.set(identity, next_cursor, HOME_CACHE_TTL)
            else:
                _music_home_cursors.delete(identity)
            return sections, bool(continuation)
    return [], False


def compose_account_music_home(
    music_sections: List[dict], supplemental: List[dict], evidence: List[dict],
    identity: str, refresh: bool = False, continued: bool = False,
    listening_history: Optional[List[dict]] = None,
) -> tuple:
    history = [*evidence, *(listening_history or [])]
    for section in music_sections:
        if re.search(r"nghe gan day|recently played|history|lich su", _strip_diacritics(section["title"])):
            history.extend(item["track"] for item in section["items"] if item["kind"] == "track")
    history_text = " ".join(_strip_diacritics(f"{track.get('title', '')} {track.get('channelName', '')}") for track in history)
    seen_videos: Set[str] = set()
    tracks: List[dict] = []
    remaining: List[dict] = []

    def label_matches_taste(label: str) -> bool:
        return not _NON_MUSIC_HOME.search(label) and not any(
            genre.search(label) and not genre.search(history_text) for genre in _HOME_GENRES
        )

    def add_track(track: dict, title: str, trusted_music: bool) -> None:
        video_id = track["videoID"]
        label = _strip_diacritics(f"{track.get('title', '')} {track.get('channelName', '')}")
        context = f"{label} {_strip_diacritics(title)}"
        category = str(track.get("categoryId") or "")
        if video_id in seen_videos or not label_matches_taste(context):
            return
        artist = _strip_diacritics(str(track.get("channelName") or "")).strip()
        has_music_metadata = bool(trusted_music and artist and artist not in ("youtube", "youtube music", "song", "video", "bai hat"))
        if category != "10" and not has_music_metadata and (
            (track.get("duration") or 0) > 900 or not _MUSIC_HOME_LABEL.search(label)
        ):
            return
        seen_videos.add(video_id)
        tracks.append(track)

    for section in music_sections:
        if not _NON_MUSIC_HOME.search(_strip_diacritics(section["title"])):
            for item in section["items"]:
                if item["kind"] == "track":
                    add_track(item["track"], section["title"], True)
            playlist_items = [
                item for item in section["items"]
                if item["kind"] == "playlist" and label_matches_taste(_strip_diacritics(
                    f"{section['title']} {item['playlist'].get('title', '')} {item['playlist'].get('subtitle', '')}"
                ))
            ]
            if playlist_items:
                remaining.append({**section, "items": playlist_items})

    music_end = len(tracks)
    for track in evidence:
        add_track(track, "", True)
    liked_end = len(tracks)

    for section in supplemental:
        keep = []
        for item in section["items"]:
            if item["kind"] == "track":
                add_track(item["track"], section["title"], False)
            else:
                keep.append(item)
        if keep:
            remaining.append({**section, "items": keep})

    if tracks:
        if music_end and len(tracks) > music_end:
            music = tracks[:music_end]
            liked = tracks[music_end:liked_end]
            related = tracks[liked_end:]
            tracks = []
            while music or liked or related:
                tracks.extend(music[:3] + liked[:1] + related[:1])
                del music[:3]
                del liked[:1]
                del related[:1]
        offset = _music_home_rotations.get(identity) or 0
        if refresh:
            offset = 0 if continued else (offset + max(1, min(5, len(tracks) // 2))) % len(tracks)
            _music_home_rotations.set(identity, offset, HOME_CACHE_TTL)
        tracks = tracks[offset:] + tracks[:offset]
        shelves = [{
            "id": "personalized-music-primary", "title": "Đề xuất cho bạn",
            "items": [_make_track_item(track) for track in tracks[:30]],
        }]
        if len(tracks) > 30:
            shelves.append({
                "id": "personalized-music-secondary", "title": "Gợi ý theo gu nghe",
                "items": [_make_track_item(track) for track in tracks[30:60]],
            })
        return [*shelves, *remaining], tracks[:60]
    return remaining, []


async def fetch_tv_home(access_token: str, include_video_fallback: bool = False) -> List[dict]:
    async def browse(browse_id: str, music: bool) -> List[dict]:
        origin = "https://music.youtube.com" if music else "https://www.youtube.com"
        client = "WEB_REMIX" if music else "TVHTML5"
        version = "1.20250602.01.00" if music else "7.20250602.08.00"
        title = "Nhạc bạn đã thích" if music else "YouTube"
        try:
            data = await post_innertube(
                f"{origin}/youtubei/v1/browse?prettyPrint=false", origin, client, version,
                {"browseId": browse_id}, oauth_token=access_token,
            )
        except (httpx.HTTPError, ValueError):
            return []
        sections: List[dict] = []
        if music:
            _collect_music_shelves(data, sections)
            if not sections:
                tracks: List[dict] = []
                _collect_playlist_tracks_browse(data, tracks, set())
                if tracks:
                    sections.append({"id": "tv-liked", "title": title, "items": [_make_track_item(t) for t in tracks]})
            return [{**section, "id": f"tv-liked-{index}"} for index, section in enumerate(sections or _parse_video_sections(data, title))]
        return _parse_video_sections(data, title)

    if not include_video_fallback:
        return await browse("FEmusic_liked_videos", True)
    liked, video = await asyncio.gather(browse("FEmusic_liked_videos", True), browse("FEwhat_to_watch", False))
    return liked + video


async def fetch_initial_home(
    mode: str = "music",
    cookie_header: Optional[str] = None,
    oauth_token: Optional[str] = None,
    refresh_token: Optional[str] = None,
    force_refresh: bool = False,
    device_id: Optional[str] = None,
    tv_oauth: bool = False,
    listening_history: Optional[List[dict]] = None,
) -> dict:
    norm_cookie = normalize_cookie_header(cookie_header)
    active_oauth, active_refresh, refreshed_oauth, resolved_email = await get_valid_google_access_token(
        device_id=device_id,
        header_access_token=oauth_token,
        header_refresh_token=refresh_token,
    )
    cache_key = (
        f"u:{resolved_email}:{mode}"
        if resolved_email
        else _home_cache_key(mode, norm_cookie, active_oauth)
    )
    use_tv = bool(active_oauth and (tv_oauth or (device_id and not oauth_token)))
    if use_tv:
        cache_key = f"tv:{cache_key}"
    now = time.time()
    if force_refresh:
        _home_cache.pop(cache_key, None)
        _yt_user_music_feed_cache.delete(cache_key)
    else:
        cached = _home_cache.get(cache_key)
        if cached and cached[1] > now:
            return cached[0]

    async def _build_home() -> dict:
        return await _fetch_initial_home_uncached(
            mode=mode,
            norm_cookie=norm_cookie,
            active_oauth=active_oauth,
            active_refresh=active_refresh,
            refreshed_oauth=refreshed_oauth,
            cache_key=cache_key,
            force_refresh=force_refresh,
            device_id=device_id,
            user_email=resolved_email,
            tv_oauth=use_tv,
            listening_history=listening_history,
        )

    if force_refresh:
        return await _build_home()
    return await _home_sf.do(cache_key, _build_home)


async def _fetch_initial_home_uncached(
    mode: str,
    norm_cookie: Optional[str],
    active_oauth: Optional[str],
    active_refresh: Optional[str],
    refreshed_oauth: Optional[dict],
    cache_key: str,
    force_refresh: bool = False,
    device_id: Optional[str] = None,
    user_email: Optional[str] = None,
    tv_oauth: bool = False,
    listening_history: Optional[List[dict]] = None,
) -> dict:
    merged: List[dict] = []
    token: Optional[str] = None
    personalized = False
    cookie_expired = False
    recommendation_source = "youtube_vn_popular"
    feed_source = "vn_trending_fallback"
    fallback_reason: Optional[str] = None
    personalized_tracks: List[dict] = []
    music_sections: List[dict] = []
    evidence: List[dict] = []
    continued = False
    if active_oauth:
        music_sections, continued = await fetch_account_music_home(active_oauth, cache_key, force_refresh)

    has_personalized_yt_feed = False
    if active_oauth and tv_oauth:
        merged = await fetch_tv_home(active_oauth, include_video_fallback=not music_sections)
        evidence = [
            item["track"] for section in merged if section["id"].startswith("tv-liked-")
            for item in section["items"] if item["kind"] == "track"
        ]
        feed_source = "youtube_tv_innertube"
        recommendation_source = feed_source
        fallback_reason = "empty_tv_home"
    elif active_oauth:
        # 1. Build personalized YouTube Home -> Music feed strictly from user's YouTube account
        #    (Likes + Subscriptions + www.youtube.com RD Mix — no genre filtering, no generic VN charts)
        try:
            yt_user_feed, fb_reason, retry_refreshed = await build_youtube_user_music_feed(
                access_token=active_oauth,
                user_cache_key=cache_key,
                force_refresh=force_refresh,
                refresh_token=active_refresh,
                device_id=device_id,
                user_email=user_email,
            )
            if retry_refreshed and retry_refreshed.get("access_token"):
                refreshed_oauth = retry_refreshed
                active_oauth = str(retry_refreshed["access_token"])
            if yt_user_feed and yt_user_feed.get("section"):
                personalized = True
                has_personalized_yt_feed = True
                recommendation_source = yt_user_feed.get(
                    "recommendation_source", "youtube_account_music"
                )
                feed_source = "youtube_account_personalized"
                fallback_reason = None
                evidence = yt_user_feed.get("liked_tracks") or []
                merged = _merge_sections(merged, [yt_user_feed["section"]])
            else:
                fallback_reason = fb_reason or "empty_account_history"
        except Exception as exc:
            fallback_reason = f"youtube_feed_exception:{type(exc).__name__}"

        # 2. Supplement with user's personal YouTube playlists (if any)
        try:
            user_sections = await fetch_oauth_user_sections(active_oauth)
            if user_sections:
                supplemental = (
                    [s for s in user_sections if s.get("id") != "oauth-liked"]
                    if has_personalized_yt_feed else user_sections
                )
                merged = _merge_sections(merged, supplemental)
                if merged and not has_personalized_yt_feed:
                    personalized = has_personalized_yt_feed = True
                    recommendation_source = "youtube_account_music"
                    feed_source = "youtube_account_personalized"
        except Exception:
            pass
    else:
        fallback_reason = "no_linked_token"

    if active_oauth:
        merged, personalized_tracks = compose_account_music_home(
            music_sections, merged, evidence, cache_key, force_refresh, continued, listening_history,
        )
        personalized = has_personalized_yt_feed = bool(merged)
        if music_sections and personalized_tracks:
            feed_source = "youtube_music_personalized"
            recommendation_source = "youtube_music_innertube"
            fallback_reason = None
        if not merged:
            feed_source = "vn_trending_fallback"

    # Only fall back to Vietnam YouTube Music when user is NOT logged in or has a brand-new empty YouTube account
    if not has_personalized_yt_feed:
        for page_idx in range(2):
            try:
                page = await fetch_home_page(
                    mode=mode,
                    continuation=None if page_idx == 0 else token,
                    cookie_header=norm_cookie,
                    oauth_token=active_oauth,
                )
            except Exception:
                break
            if page_idx == 0 and page.get("cookieExpired"):
                cookie_expired = True
            merged = _merge_sections(merged, page["sections"])
            token = page.get("continuationToken")
            if not token or len(merged) >= 6:
                break

    # Guest / sparse fallback (only when no personalized account feed was built)
    if not has_personalized_yt_feed and len(merged) < 3:
        if mode == "music":
            try:
                explore = await post_innertube(
                    "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false",
                    "https://music.youtube.com",
                    "WEB_REMIX",
                    "1.20250602.01.00",
                    {"browseId": "FEmusic_explore"},
                    cookie_header=norm_cookie,
                )
                extra_secs: List[dict] = []
                _collect_music_shelves(explore, extra_secs)
                merged = _merge_sections(merged, extra_secs)
            except Exception:
                pass
            if len(merged) < 2:
                for label, q in (
                    ("Nhạc Việt thịnh hành", "nhạc trẻ việt nam thịnh hành 2025"),
                    ("Chill & Lofi", "lofi chill music mix"),
                    ("Quốc tế nổi bật", "top pop hits 2025 official audio"),
                ):
                    try:
                        found = await search_youtube(q)
                        if found:
                            merged = _merge_sections(
                                merged,
                                [{"id": f"fb-{label}", "title": label, "items": [_make_track_item(t) for t in found[:12]]}],
                            )
                    except Exception:
                        pass
        else:
            try:
                trending = await post_innertube(
                    "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                    "https://www.youtube.com",
                    "WEB",
                    "2.20250602.01.00",
                    {"browseId": "FEtrending"},
                    cookie_header=norm_cookie,
                )
                merged = _merge_sections(merged, _parse_video_sections(trending, "Thịnh hành trên YouTube"))
            except Exception:
                pass
            if len(merged) < 2:
                for label, q in (
                    ("MV Âm nhạc nổi bật", "official music video việt nam 2025"),
                    ("Live & Acoustic", "live acoustic session music"),
                ):
                    try:
                        found = await search_youtube(q)
                        if found:
                            merged = _merge_sections(
                                merged,
                                [{"id": f"fb-{label}", "title": label, "items": [_make_track_item(t) for t in found[:12]]}],
                            )
                    except Exception:
                        pass

    # Sanitize home sections: strip mixed YouTube chart playlists & deduplicate against curated collections
    collection_ids: Set[str] = set()
    collection_titles: Set[str] = set()
    try:
        curated_cols = _collections_cache.get("vn_collections")
        if curated_cols is None:
            curated_cols = await fetch_home_collections(limit=16)
        for col in curated_cols or []:
            for k in (col.get("id"), col.get("playlistId"), col.get("browseId")):
                if k:
                    s = str(k).strip()
                    collection_ids.add(s)
                    if s.startswith("VL"):
                        collection_ids.add(s[2:])
            ct = _clean_radio_title(str(col.get("title") or ""))
            if ct:
                collection_titles.add(ct)
    except Exception:
        pass

    merged = _filter_home_sections(merged, collection_ids, collection_titles)

    result = {
        "sections": merged,
        "continuationToken": token,
        "personalized": personalized,
        "recommendation_source": recommendation_source,
        "feed_source": feed_source,
        "fallback_reason": fallback_reason,
        "cookieExpired": cookie_expired,
    }
    if personalized_tracks:
        result["recommendations"] = personalized_tracks
        result["trending"] = personalized_tracks
    if refreshed_oauth and refreshed_oauth.get("access_token"):
        result["newAccessToken"] = refreshed_oauth["access_token"]
        result["expiresIn"] = refreshed_oauth.get("expires_in", 3600)
    failures = youtube_rejections.get()
    if failures:
        result["fallback_reason"] = summarize_youtube_rejections(failures)
        result["upstream_errors"] = list(failures)
    if merged and not youtube_rejections.get():
        if len(_home_cache) >= _HOME_CACHE_MAX_ENTRIES:
            oldest_key = next(iter(_home_cache), None)
            if oldest_key is not None:
                _home_cache.pop(oldest_key, None)
        _home_cache[cache_key] = (result, time.time() + HOME_CACHE_TTL)
    return result


# ---------------------------------------------------------------------------
# Remote Playlist / Mix Tracks
# ---------------------------------------------------------------------------


def _collect_playlist_tracks_browse(node: Any, tracks: List[dict], seen: Set[str]) -> None:
    if isinstance(node, dict):
        if "musicResponsiveListItemRenderer" in node:
            parsed = _parse_music_responsive_item(node["musicResponsiveListItemRenderer"])
            if parsed and parsed["kind"] == "track":
                t = parsed["track"]
                if t["videoID"] not in seen:
                    seen.add(t["videoID"])
                    tracks.append(t)
            return
        if "playlistVideoRenderer" in node:
            t = _parse_video_renderer(node["playlistVideoRenderer"])
            if t and t["videoID"] not in seen:
                seen.add(t["videoID"])
                tracks.append(t)
            return
        for val in node.values():
            _collect_playlist_tracks_browse(val, tracks, seen)
    elif isinstance(node, list):
        for elem in node:
            _collect_playlist_tracks_browse(elem, tracks, seen)


async def fetch_remote_playlist_tracks(
    browse_id: Optional[str] = None,
    playlist_id: Optional[str] = None,
    seed_video_id: Optional[str] = None,
    is_mix: bool = False,
    cookie_header: Optional[str] = None,
) -> List[dict]:
    radio_mix = is_mix or (isinstance(playlist_id, str) and playlist_id.startswith("RD"))

    if not radio_mix and browse_id:
        for url, origin, cname, cver in (
            ("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false", "https://music.youtube.com", "WEB_REMIX", "1.20240826.01.00"),
            ("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", "https://www.youtube.com", "WEB", "2.20240826.01.00"),
        ):
            try:
                data = await post_innertube(url, origin, cname, cver, {"browseId": browse_id}, cookie_header)
                tracks: List[dict] = []
                _collect_playlist_tracks_browse(data, tracks, set())
                if tracks:
                    return tracks
            except Exception:
                pass

    resolved_pid = playlist_id or _strip_vl(browse_id)
    if resolved_pid:
        extra: Dict[str, Any] = {"playlistId": resolved_pid}
        if seed_video_id:
            extra["videoId"] = seed_video_id
        for url, origin, cname, cver in (
            ("https://music.youtube.com/youtubei/v1/next?prettyPrint=false", "https://music.youtube.com", "WEB_REMIX", "1.20240826.01.00"),
            ("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", "https://www.youtube.com", "WEB", "2.20240826.01.00"),
        ):
            try:
                data = await post_innertube(url, origin, cname, cver, extra, cookie_header)
                panel, secondary = [], []
                _collect_radio_items(data, panel, secondary, set())
                if panel:
                    return panel
                if secondary:
                    return secondary
            except Exception:
                pass

        vl_id = resolved_pid if resolved_pid.startswith("VL") else f"VL{resolved_pid}"
        try:
            data = await post_innertube(
                "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
                "https://www.youtube.com",
                "WEB",
                "2.20240826.01.00",
                {"browseId": vl_id},
                cookie_header,
            )
            tracks = []
            _collect_playlist_tracks_browse(data, tracks, set())
            if tracks:
                return tracks
        except Exception:
            pass

    if seed_video_id:
        return await fetch_radio_tracks(seed_video_id, cookie_header=cookie_header, limit=20)
    return []


# ---------------------------------------------------------------------------
# Lyrics (LRCLib version matching and YouTube caption fallback)
# ---------------------------------------------------------------------------

_LINE_TS_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
_WORD_TS_RE = re.compile(r"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>")

_MASHUP_NONSTOP_RE = re.compile(
    r"\b(mashup|nonstop|non[\s\-]?stop|lien\s*khuc|tuyen\s*tap|megamix|mega\s*mix|medley)\b",
    re.IGNORECASE,
)
_REMIX_VARIANT_RE = re.compile(
    r"\b(remix|vinahouse|vina\s*house|speed\s*up|sped\s*up|slowed|reverb|dj|mix|nightcore|8d|bass\s*boosted|lofi|lo[\s\-]fi|club\s*mix|edm)\b",
    re.IGNORECASE,
)
_LYRICS_NOISE_RE = re.compile(
    r"\b(?:official\s*(?:music\s*video|lyric\s*video|video|audio|m/?v)?|"
    r"music\s*video|m/?v|videos?|lyrics?|4k|hd|visualizer)\b",
    re.IGNORECASE,
)
_VERSION_PATTERNS = {
    "remix": r"\b(?:remix|vina[\s-]*house|club\s*mix)\b",
    "cover": r"\bcover\b",
    "live": r"\blive\b",
    "acoustic": r"\bacoustic\b",
    "lofi": r"\blo[\s-]*fi\b",
    "speed up": r"\b(?:speed|sped)[\s-]*up\b",
    "slowed": r"\bslowed\b",
    "nightcore": r"\bnightcore\b",
}


def _strip_diacritics(text: str) -> str:
    lowered = text.lower().replace("đ", "d")
    return "".join(
        ch for ch in unicodedata.normalize("NFD", lowered) if unicodedata.category(ch) != "Mn"
    )


def _is_mashup_or_nonstop(title: str) -> bool:
    ascii_title = _strip_diacritics(title)
    return bool(_MASHUP_NONSTOP_RE.search(ascii_title))


def _is_remix_variant(title: str, artist: str = "") -> bool:
    combined = _strip_diacritics(f"{title} {artist}")
    return bool(_REMIX_VARIANT_RE.search(combined))


def _lyric_versions(title: str) -> Set[str]:
    return {name for name, pattern in _VERSION_PATTERNS.items() if re.search(pattern, title, re.IGNORECASE)}


def _clean_lyrics_title(title: str, artist: str) -> str:
    title_parts = []
    artist_key = _normalize_vn_title(artist)
    for part in re.split(r"\s*\|\s*|\s+[-–—]\s+", title):
        part = _strip_lyrics_noise(part)
        if part and (not artist_key or _normalize_vn_title(part) != artist_key):
            title_parts.append(part)
    if not title_parts:
        return _strip_lyrics_noise(title)
    core = title_parts[0]
    missing_versions = _lyric_versions(title) - _lyric_versions(core)
    return " ".join([core, *sorted(missing_versions)])


def _strip_lyrics_noise(text: str) -> str:
    cleaned = _LYRICS_NOISE_RE.sub(" ", unicodedata.normalize("NFC", text))
    cleaned = re.sub(r"[\(\[【]\s*[\)\]】]", "", cleaned)
    return " ".join(cleaned.split()).strip(" -–—/|•·~")


def _normalize_vn_title(text: str) -> str:
    cleaned = _strip_lyrics_noise(text).lower()
    for pattern in _VERSION_PATTERNS.values():
        cleaned = re.sub(pattern, " ", cleaned)
    cleaned = re.sub(r"\boriginal(?: version)?\b|\b(?:ft\.?|feat\.?|prod\.?)\s+.*$", " ", cleaned)
    return " ".join("".join(ch if ch.isalnum() else " " for ch in cleaned).split())


def _title_match_score(target_title: str, hit: Dict[str, Any]) -> float:
    """Strict Vietnamese-preserving title validation to prevent wrong-song lyrics matches."""
    target_norm = _normalize_vn_title(target_title)
    hit_raw = str(hit.get("trackName") or hit.get("name") or "")
    hit_norm = _normalize_vn_title(hit_raw)
    if not target_norm or not hit_norm:
        return 0.0
    if target_norm == hit_norm:
        return 1.0

    t_tokens = target_norm.split()
    h_tokens = hit_norm.split()
    if not t_tokens or not h_tokens:
        return 0.0

    # Single-word titles must match exactly (with diacritics) to avoid false positives
    if len(t_tokens) == 1 or len(h_tokens) == 1:
        return 1.0 if target_norm == hit_norm else 0.0

    # Containment check (only if the shorter title covers >= 65% of words of the longer title)
    shorter_len = min(len(t_tokens), len(h_tokens))
    longer_len = max(len(t_tokens), len(h_tokens))
    if (target_norm in hit_norm or hit_norm in target_norm) and (shorter_len / longer_len) >= 0.65:
        return 0.92

    # Token-level overlap preserving Vietnamese diacritics
    t_set = set(t_tokens)
    h_set = set(h_tokens)
    overlap = len(t_set & h_set)
    ratio = overlap / max(len(t_set), len(h_set))
    return ratio if ratio >= 0.75 else 0.0


def _clean_lyrics_artist(artist: str) -> str:
    cleaned = re.sub(r"(?:\s+-\s+Topic|VEVO|\s+Channel)$", "", artist.strip(), flags=re.IGNORECASE)
    return _strip_lyrics_noise(cleaned)


def _parse_ts_groups(m: re.Match) -> float:
    mins = int(m.group(1))
    secs = int(m.group(2))
    frac_str = m.group(3)
    frac = 0.0
    if frac_str:
        if len(frac_str) == 1:
            frac = int(frac_str) / 10.0
        elif len(frac_str) == 2:
            frac = int(frac_str) / 100.0
        else:
            frac = int(frac_str) / 1000.0
    return mins * 60.0 + secs + frac


def _build_word_timings(
    raw_text: str, start_time: float, end_time: float, word_shift: float = 0.0
) -> Tuple[str, List[dict]]:
    matches = list(_WORD_TS_RE.finditer(raw_text))
    if matches:
        words: List[dict] = []
        clean_tokens: List[str] = []
        prefix = raw_text[:matches[0].start()].strip()
        if prefix:
            first_word_time = max(start_time, _parse_ts_groups(matches[0]) + word_shift)
            words.append({"id": 0, "text": prefix, "startTime": start_time, "endTime": first_word_time})
            clean_tokens.append(prefix)
        for idx, m in enumerate(matches):
            w_start = max(start_time, _parse_ts_groups(m) + word_shift)
            c_start = m.end()
            c_end = matches[idx + 1].start() if idx + 1 < len(matches) else len(raw_text)
            seg = raw_text[c_start:c_end].strip()
            if not seg:
                continue
            w_end = (
                max(w_start, _parse_ts_groups(matches[idx + 1]) + word_shift)
                if idx + 1 < len(matches) else max(w_start + 0.35, end_time)
            )
            words.append({"id": len(words), "text": seg, "startTime": w_start, "endTime": w_end})
            clean_tokens.append(seg)
        if words:
            return " ".join(clean_tokens), words

    tokens = raw_text.split()
    if not tokens:
        return raw_text, []
    total_dur = max(0.5, end_time - start_time)
    weights = [max(len(t), 2) for t in tokens]
    total_weight = sum(weights)
    words = []
    cursor = start_time
    for idx, tok in enumerate(tokens):
        span = total_dur * (weights[idx] / total_weight)
        w_end = cursor + span
        words.append({"id": idx, "text": tok, "startTime": cursor, "endTime": w_end})
        cursor = w_end
    return raw_text, words


_LRC_OFFSET_RE = re.compile(r"\[offset\s*:\s*([+-]?\d+)\s*\]", re.IGNORECASE)


def _parse_lrc(lrc: str) -> List[dict]:
    offset_sec = 0.0
    off_m = _LRC_OFFSET_RE.search(lrc)
    if off_m:
        try:
            offset_sec = int(off_m.group(1)) / 1000.0
        except ValueError:
            offset_sec = 0.0

    raw_entries: List[Tuple[float, str, float]] = []
    for line in lrc.splitlines():
        matches = list(_LINE_TS_RE.finditer(line))
        if not matches:
            continue
        text = line[matches[-1].end() :].strip()
        if not text:
            continue
        for m in matches:
            ts = max(0.0, _parse_ts_groups(m) - offset_sec)
            raw_entries.append((ts, text, _parse_ts_groups(matches[0])))

    raw_entries.sort(key=lambda x: x[0])
    out: List[dict] = []
    for idx, (start_time, raw_text, raw_start) in enumerate(raw_entries):
        next_start = raw_entries[idx + 1][0] if idx + 1 < len(raw_entries) else (start_time + 5.0)
        est = max(1.8, min(6.5, len(raw_text) * 0.11))
        end_time = max(start_time + 0.6, min(next_start, start_time + est))
        clean_text, words = _build_word_timings(raw_text, start_time, end_time, start_time - raw_start)
        out.append(
            {
                "id": idx,
                "time": start_time,
                "endTime": end_time,
                "text": clean_text,
                "words": words,
            }
        )
    return out


def _strip_lrc_to_plain_lines(raw_text: str) -> List[dict]:
    lines: List[dict] = []
    for raw_ln in raw_text.splitlines():
        clean_ln = _LINE_TS_RE.sub("", raw_ln)
        clean_ln = _WORD_TS_RE.sub("", clean_ln).strip()
        if clean_ln:
            lines.append({"id": len(lines), "time": None, "endTime": None, "text": clean_ln, "words": []})
    return lines


async def _fetch_youtube_manual_captions(video_id: str) -> Tuple[Optional[List[dict]], float]:
    """Checks for creator-uploaded (non-ASR) Vietnamese/English captions AND exact video duration."""
    valid_vid = validate_video_id(video_id)
    if not valid_vid:
        return None, 0.0
    try:
        data = await post_innertube(
            "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
            "https://www.youtube.com",
            "WEB",
            "2.20250602.01.00",
            {"videoId": valid_vid},
        )
    except Exception:
        return None, 0.0

    yt_duration = 0.0
    try:
        yt_duration = float((data.get("videoDetails") or {}).get("lengthSeconds") or 0)
    except (TypeError, ValueError):
        yt_duration = 0.0

    tracks = (
        (data.get("captions") or {})
        .get("playerCaptionsTracklistRenderer", {})
        .get("captionTracks")
        or []
    )
    if not isinstance(tracks, list) or not tracks:
        return None, yt_duration

    # Keep ONLY manual creator-uploaded captions (exclude auto-generated `kind == "asr"`)
    manual = [t for t in tracks if isinstance(t, dict) and t.get("kind") != "asr" and t.get("baseUrl")]
    if not manual:
        return None, yt_duration

    def _lang_rank(track: Dict[str, Any]) -> int:
        lang = str(track.get("languageCode") or "").lower()
        if lang == "vi" or lang.startswith("vi-"):
            return 0
        if lang == "en" or lang.startswith("en-"):
            return 1
        return 2

    manual.sort(key=_lang_rank)
    chosen = manual[0]
    base_url = str(chosen["baseUrl"])
    parsed_url = urlparse(base_url)
    if (parsed_url.scheme != "https" or parsed_url.hostname not in ("www.youtube.com", "youtube.com", "music.youtube.com")
            or parsed_url.path != "/api/timedtext"):
        return None, yt_duration
    sep = "&" if "?" in base_url else "?"
    caption_url = f"{base_url}{sep}fmt=json3"

    client = _get_yt_http_client()
    try:
        resp = await client.get(caption_url, headers={"User-Agent": _USER_AGENT},
                                timeout=6.0, follow_redirects=False)
        if resp.status_code != 200:
            return None, yt_duration
        payload = resp.json()
    except Exception:
        return None, yt_duration

    events = payload.get("events") or []
    raw_entries: List[Tuple[float, float, str, List[Tuple[float, str]]]] = []
    for ev in events:
        if not isinstance(ev, dict) or "tStartMs" not in ev:
            continue
        segs = ev.get("segs") or []
        text = "".join(str(s.get("utf8") or "") for s in segs if isinstance(s, dict))
        text = " ".join(text.replace("\n", " ").split()).strip()
        if not text:
            continue
        start_s = float(ev["tStartMs"]) / 1000.0
        dur_ms = float(ev.get("dDurationMs") or 3000)
        end_s = start_s + max(0.6, min(dur_ms / 1000.0, 10.0))
        word_cues = []
        for seg in segs:
            if not isinstance(seg, dict) or not str(seg.get("utf8") or "").strip():
                continue
            offset_ms = seg.get("tOffsetMs")
            if offset_ms is None and word_cues:
                word_cues = []
                break
            if not isinstance(offset_ms, (type(None), int, float)):
                continue
            word_cues.append((start_s + max(0.0, (offset_ms or 0) / 1000), str(seg["utf8"]).strip()))
        raw_entries.append((start_s, end_s, text, word_cues))

    if len(raw_entries) < 3:
        return None, yt_duration

    out: List[dict] = []
    for idx, (start_s, end_s, text, word_cues) in enumerate(raw_entries):
        next_start = raw_entries[idx + 1][0] if idx + 1 < len(raw_entries) else end_s
        clamped_end = max(start_s + 0.5, min(end_s, next_start))
        clean_text, words = _build_word_timings(text, start_s, clamped_end)
        if len(word_cues) > 1 and all(
            left[0] < right[0] < clamped_end for left, right in zip(word_cues, word_cues[1:])
        ):
            words = [
                {"id": word_index, "text": word, "startTime": time,
                 "endTime": word_cues[word_index + 1][0] if word_index + 1 < len(word_cues) else clamped_end}
                for word_index, (time, word) in enumerate(word_cues)
            ]
        out.append(
            {
                "id": idx,
                "time": start_s,
                "endTime": clamped_end,
                "text": clean_text,
                "words": words,
            }
        )
    return out, yt_duration


async def fetch_lyrics(
    title: str,
    artist: str = "",
    duration: float = 0.0,
    video_id: Optional[str] = None,
) -> dict:
    clean_vid = validate_video_id(video_id)
    if clean_vid and not title.strip():
        matches = await search_youtube(clean_vid)
        metadata = next((track for track in matches if track.get("videoID") == clean_vid), {})
        title = metadata.get("title") or title
        artist = artist or metadata.get("channelName") or ""
        duration = duration or float(metadata.get("duration") or 0)
    elif clean_vid and duration <= 0:
        metadata = await asyncio.to_thread(persistent_cache.get_track_metadata, clean_vid)
        duration = float((metadata or {}).get("duration") or 0)

    identity = f"vid:{clean_vid}" if clean_vid else f"q:{normalize_query(title)}:{normalize_query(artist)}"
    cache_key = f"{LYRICS_CACHE_VERSION}:{identity}:{round(duration, 1)}"

    async def resolve() -> dict:
        cached = _lyrics_cache.get(cache_key)
        if cached is not None:
            return cached
        # Use the exact key so legacy timestamps or provisional durations never cross over.
        persisted = await asyncio.to_thread(persistent_cache.get_lyrics, cache_key)
        if persisted is not None:
            _lyrics_cache.set(cache_key, persisted, LYRICS_CACHE_TTL)
            return persisted

        payload = await _fetch_lyrics_uncached(title, artist, duration, clean_vid)
        payload.setdefault("auto_offset", 0.0)
        payload.setdefault("offset_sec", 0.0)
        payload.setdefault("suggested_offset_sec", 0.0)
        payload.setdefault("lrc_duration", None)
        ttl = LYRICS_PERSISTENT_TTL if payload.get("type") != "none" else LYRICS_MISS_TTL
        _lyrics_cache.set(cache_key, payload, min(ttl, LYRICS_CACHE_TTL))
        await asyncio.to_thread(persistent_cache.set_lyrics, cache_key, clean_vid, payload, ttl)
        return payload

    payload = _lyrics_cache.get(cache_key)
    if payload is None:
        payload = await _lyrics_sf.do(cache_key, resolve)
    return payload


async def _fetch_lyrics_uncached(
    title: str,
    artist: str,
    duration: float,
    video_id: Optional[str],
) -> dict:
    if _is_mashup_or_nonstop(title):
        return {
            "type": "none", "synced": False, "isSynced": False, "lines": [], "source": "BinMusic",
            "reason": "Không hỗ trợ lời bài hát cho bản Mix/Nonstop",
        }

    is_remix = _is_remix_variant(title, artist)
    cleaned_artist = _clean_lyrics_artist(artist)
    cleaned_title = _clean_lyrics_title(title, cleaned_artist)
    versions = _lyric_versions(title)
    client = _get_yt_http_client()

    queries = [{"track_name": cleaned_title, "artist_name": cleaned_artist}] if cleaned_title else []
    if cleaned_title and cleaned_artist:
        queries.append({"track_name": cleaned_title})
    plain_hit = None
    delayed = None
    for params in queries:
        try:
            response = await client.get(
                "https://lrclib.net/api/search", params=params,
                headers={"User-Agent": "BinMusic/2.3 (Web)"}, timeout=5.0,
            )
            response.raise_for_status()
            hits = response.json()
        except (httpx.HTTPError, ValueError):
            continue
        if not isinstance(hits, list):
            continue

        candidates = []
        for hit in hits:
            if not isinstance(hit, dict) or hit.get("instrumental") or not (hit.get("syncedLyrics") or hit.get("plainLyrics")):
                continue
            title_score = _title_match_score(cleaned_title, hit)
            if title_score < 0.75:
                continue
            try:
                lrc_duration = float(hit.get("duration") or 0)
            except (TypeError, ValueError):
                continue
            if not math.isfinite(lrc_duration) or lrc_duration < 0:
                continue
            difference = abs(duration - lrc_duration) if duration and lrc_duration else float("inf")
            hit_title = str(hit.get("trackName") or hit.get("name") or "")
            matches_version = versions == _lyric_versions(f"{hit_title} {hit.get('albumName') or ''}")
            matches_artist = _normalize_vn_title(cleaned_artist) == _normalize_vn_title(str(hit.get("artistName") or ""))
            candidates.append((not matches_version, difference, not matches_artist, -title_score, lrc_duration, hit))

        candidates.sort(key=lambda item: item[:4])
        if candidates and plain_hit is None:
            for wrong_version, difference, _, _, _, hit in candidates:
                if not wrong_version and (duration <= 0 or difference <= 25):
                    plain_hit = hit
                    break
        for wrong_version, difference, _, _, lrc_duration, hit in candidates:
            delta = duration - lrc_duration
            if (wrong_version or duration <= 0 or lrc_duration <= 0
                    or difference > 25
                    or not isinstance(hit.get("syncedLyrics"), str)):
                continue
            synced = hit["syncedLyrics"]
            lines = _parse_lrc(synced)
            if not lines:
                continue
            offset = round(delta, 1) if difference > 3 else 0.0
            result = {
                "type": "synced", "synced": True, "isSynced": True, "lines": lines,
                "source": "LRCLib", "isRemix": is_remix, "synced_lyrics": synced,
                "plain_lyrics": hit.get("plainLyrics") or "\n".join(line["text"] for line in lines),
                "auto_offset": offset, "offset_sec": 0.0,
                "suggested_offset_sec": offset, "lrc_duration": lrc_duration,
            }
            if difference <= 3:
                return result
            if delayed is None or abs(offset) < abs(delayed["suggested_offset_sec"]):
                delayed = result

    if video_id:
        yt_captions, yt_duration = await _fetch_youtube_manual_captions(video_id)
        if yt_captions and (duration <= 0 or yt_duration <= 0 or abs(duration - yt_duration) <= 3):
            return {
                "type": "synced", "synced": True, "isSynced": True, "lines": yt_captions,
                "source": "YouTube Transcript", "isRemix": is_remix, "lrc_duration": yt_duration or None,
            }

    if delayed:
        return delayed

    if plain_hit:
        plain_lines = _strip_lrc_to_plain_lines(plain_hit.get("plainLyrics") or plain_hit.get("syncedLyrics") or "")
        if plain_lines:
            plain_text = "\n".join(line["text"] for line in plain_lines)
            return {
                "type": "plain", "synced": False, "isSynced": False, "lines": plain_lines,
                "plain": plain_text, "plainLyrics": plain_text, "plain_lyrics": plain_text,
                "source": "LRCLib", "isRemix": is_remix,
                "note": "Lời bài hát này chưa hỗ trợ chạy theo nhịp",
            }

    return {
        "type": "none", "synced": False, "isSynced": False, "lines": [], "source": "BinMusic",
        "reason": "Chưa tìm thấy lời cho bài hát này",
    }


# ---------------------------------------------------------------------------
# SponsorBlock API (music_offtopic, intro, outro — 1.5s timeout + 24h cache)
# ---------------------------------------------------------------------------

SPONSORBLOCK_CACHE_TTL = 24 * 60 * 60  # 24 hours
SPONSORBLOCK_EMPTY_TTL = 30 * 60  # 30 minutes for 404/empty responses


async def fetch_sponsorblock_segments(video_id: str) -> dict:
    clean_vid = validate_video_id(video_id)
    if not clean_vid:
        return {"videoID": video_id, "segments": [], "introSkipTo": None, "outroStartAt": None}

    cached = _sponsorblock_cache.get(clean_vid)
    if cached is not None:
        return cached

    async def _do_fetch() -> dict:
        empty = {"videoID": clean_vid, "segments": [], "introSkipTo": None, "outroStartAt": None}
        try:
            client = _get_yt_http_client()
            resp = await client.get(
                "https://sponsor.ajay.app/api/skipSegments",
                params={
                    "videoID": clean_vid,
                    "categories": '["music_offtopic","intro","outro"]',
                },
                headers={"User-Agent": "BinMusic/2.4"},
                timeout=1.5,
            )
            if resp.status_code == 404:
                _sponsorblock_cache.set(clean_vid, empty, SPONSORBLOCK_EMPTY_TTL)
                return empty
            if resp.status_code != 200:
                return empty

            raw = resp.json()
            if not isinstance(raw, list):
                _sponsorblock_cache.set(clean_vid, empty, SPONSORBLOCK_EMPTY_TTL)
                return empty

            segments: List[dict] = []
            intro_skip_to: Optional[float] = None
            outro_start_at: Optional[float] = None

            for item in raw:
                if not isinstance(item, dict):
                    continue
                seg = item.get("segment")
                cat = str(item.get("category") or "")
                if not isinstance(seg, list) or len(seg) < 2:
                    continue
                try:
                    start_s = float(seg[0])
                    end_s = float(seg[1])
                except (TypeError, ValueError):
                    continue
                if end_s <= start_s:
                    continue
                segments.append({"start": round(start_s, 2), "end": round(end_s, 2), "category": cat})

                if cat in ("music_offtopic", "intro") and start_s <= 15.0 and 4.0 <= end_s <= 180.0:
                    if intro_skip_to is None or end_s > intro_skip_to:
                        intro_skip_to = round(end_s, 2)

                if cat in ("outro", "music_offtopic") and start_s >= 30.0 and (end_s - start_s) >= 3.0:
                    if outro_start_at is None or start_s < outro_start_at:
                        outro_start_at = round(start_s, 2)

            payload = {
                "videoID": clean_vid,
                "segments": segments,
                "introSkipTo": intro_skip_to,
                "outroStartAt": outro_start_at,
            }
            _sponsorblock_cache.set(clean_vid, payload, SPONSORBLOCK_CACHE_TTL)
            return payload
        except Exception:
            return empty

    return await _sponsorblock_sf.do(clean_vid, _do_fetch)



# ---------------------------------------------------------------------------
# Chart Blacklist & Curated Multi-Artist Collections / Albums (Spotify-style)
# ---------------------------------------------------------------------------

_MIXED_CHART_KEYWORDS_RE = re.compile(
    r"(?:\btop\s*(?:10|20|25|40|50|100)\b|\bglobal\s*charts?\b|\bcharts?\b|"
    r"\bthịnh\s*hành\b|\bthinh\s*hanh\b|\bbảng\s*xếp\s*hạng\b|\bbang\s*xep\s*hang\b|"
    r"\bvideo\s*nhạc\s*hàng\s*đầu\b|\bvideo\s*nhac\s*hang\s*dau\b|"
    r"\btop\s*music\s*videos?\b|\btrending\b|\bdaily\s*top\b|\bmost\s*popular\b|"
    r"\btuyển\s*tập\s*tổng\s*hợp\b)",
    re.IGNORECASE,
)


def _is_mixed_chart_playlist(title: str, subtitle: str = "", playlist_id: str = "") -> bool:
    """Rejects mixed YouTube Charts (Top 20, Top 100, Global Charts, Bảng xếp hạng) that mix unrelated genres."""
    pid = (playlist_id or "").strip()
    if pid.startswith("VL"):
        pid = pid[2:]
    # YouTube Music auto-generated Top 100 / Top 20 Country & Global Charts prefix
    if pid.startswith("PL4fGSI1pDJn"):
        return True
    combined = f"{title or ''} {subtitle or ''}"
    if _MIXED_CHART_KEYWORDS_RE.search(combined):
        return True
    if _MIXED_CHART_KEYWORDS_RE.search(_strip_diacritics(combined)):
        return True
    return False


def _filter_home_sections(
    sections: List[dict],
    collection_ids: Set[str],
    collection_titles: Set[str],
) -> List[dict]:
    """Removes mixed chart playlists and any playlist overlapping with curated collections from Home recommendations."""
    cleaned_sections: List[dict] = []
    for sec in sections:
        sec_title = str(sec.get("title") or "")
        # Drop entire shelf if it's purely a generic Charts shelf
        if _MIXED_CHART_KEYWORDS_RE.search(sec_title) or _MIXED_CHART_KEYWORDS_RE.search(_strip_diacritics(sec_title)):
            # Keep track-only items if any, drop chart playlists
            filtered_items = [it for it in (sec.get("items") or []) if it.get("kind") == "track"]
        else:
            filtered_items = []
            for it in sec.get("items") or []:
                if it.get("kind") != "playlist":
                    filtered_items.append(it)
                    continue
                pl = it.get("playlist") or {}
                pl_title = str(pl.get("title") or "")
                pl_sub = str(pl.get("subtitle") or "")
                pl_ids = [
                    str(v).strip()
                    for v in (pl.get("id"), pl.get("playlistId"), pl.get("browseId"))
                    if v
                ]
                if any(_is_mixed_chart_playlist(pl_title, pl_sub, pid) for pid in (pl_ids or [""])):
                    continue
                # Deduplicate against curated collections by ID or normalized title
                normalized_ids = set()
                for pid in pl_ids:
                    normalized_ids.add(pid)
                    if pid.startswith("VL"):
                        normalized_ids.add(pid[2:])
                if normalized_ids & collection_ids:
                    continue
                norm_title = _clean_radio_title(pl_title)
                if norm_title and norm_title in collection_titles:
                    continue
                filtered_items.append(it)
        if filtered_items:
            cleaned_sections.append({**sec, "items": filtered_items})
    return cleaned_sections


_CURATED_COLLECTION_QUERIES: List[Tuple[str, str, Tuple[str, ...]]] = [
    ("Nhạc Trẻ V-Pop Hay Nhất", "V-Pop · Sơn Tùng M-TP, HIEUTHUHAI, Wren Evans", ("v-pop", "vpop", "nhac tre", "viet", "pop viet")),
    ("Ballad Việt buồn hay nhất", "Ballad Việt · Hà Anh Tuấn, Vũ., Phan Mạnh Quỳnh", ("ballad", "nhac buon", "tinh ca", "viet")),
    ("Nhạc Remix Vinahouse", "Remix & Vinahouse · Sôi động, cuốn tai", ("remix", "vinahouse", "nonstop", "dj", "edm")),
    ("Indie Việt Chill", "Indie & Chill · Ngọt, Chillies, Cá Hồi Hoang", ("indie", "chill", "acoustic", "viet")),
    ("Nhạc Lái Xe Chill", "Nhạc Lái Xe · Thư giãn trên mọi cung đường", ("lai xe", "road", "drive", "chill")),
    ("Rap Việt Hip Hop", "Rap Việt · Đen, Binz, Karik, tlinh, HIEUTHUHAI", ("rap", "hip hop", "hip-hop", "underground")),
    ("US-UK Pop Hits", "US-UK Hits · The Weeknd, Taylor Swift, Bruno Mars", ("pop", "us-uk", "us uk", "hits", "english", "quoc te")),
    ("Lofi Chill Beats", "Lofi Chill · Nhẹ nhàng tập trung & thư giãn", ("lofi", "lo-fi", "chill", "beats", "study", "instrumental")),
]


def _runs_text(obj: Any) -> str:
    if not isinstance(obj, dict):
        return ""
    if isinstance(obj.get("simpleText"), str):
        return obj["simpleText"]
    runs = obj.get("runs")
    if isinstance(runs, list):
        return "".join(str(r.get("text") or "") for r in runs if isinstance(r, dict))
    return ""


def _best_thumb_url(thumbs: Any) -> str:
    if not isinstance(thumbs, list) or not thumbs:
        return ""
    valid = [t for t in thumbs if isinstance(t, dict) and t.get("url")]
    if not valid:
        return ""
    valid.sort(key=lambda t: int(t.get("width") or 0) * int(t.get("height") or 0), reverse=True)
    return str(valid[0]["url"])


def _extract_collections_from_node(node: Any, out: List[dict], seen_ids: Set[str]) -> None:
    if isinstance(node, list):
        for item in node:
            _extract_collections_from_node(item, out, seen_ids)
        return
    if not isinstance(node, dict):
        return

    two_row = node.get("musicTwoRowItemRenderer")
    if isinstance(two_row, dict):
        nav = two_row.get("navigationEndpoint") or {}
        browse_ep = nav.get("browseEndpoint") or {}
        watch_pl_ep = nav.get("watchPlaylistEndpoint") or {}
        browse_id = str(browse_ep.get("browseId") or "")
        playlist_id = str(watch_pl_ep.get("playlistId") or "")
        if not playlist_id and browse_id.startswith("VL"):
            playlist_id = browse_id[2:]
        canonical_id = playlist_id or browse_id

        is_playlist = (
            browse_id.startswith("VL")
            or playlist_id.startswith(("PL", "RDCLAK5uy_", "OLAK5uy_"))
        )
        if is_playlist and canonical_id and canonical_id not in seen_ids:
            title = _runs_text(two_row.get("title")).strip()
            subtitle = _runs_text(two_row.get("subtitle")).strip()
            thumbs = (
                ((two_row.get("thumbnailRenderer") or {}).get("musicThumbnailRenderer") or {})
                .get("thumbnail", {})
                .get("thumbnails", [])
            )
            thumb_url = _best_thumb_url(thumbs)
            if title and thumb_url:
                seen_ids.add(canonical_id)
                out.append(
                    {
                        "id": canonical_id,
                        "browseId": browse_id or (f"VL{playlist_id}" if playlist_id else None),
                        "playlistId": playlist_id or None,
                        "title": title,
                        "subtitle": subtitle or "Tuyển tập nhiều nghệ sĩ",
                        "thumbnail": thumb_url,
                        "thumbnailURL": thumb_url,
                        "track_count": None,
                        "isCollection": True,
                    }
                )
        return

    resp_item = node.get("musicResponsiveListItemRenderer")
    if isinstance(resp_item, dict):
        nav = resp_item.get("navigationEndpoint") or {}
        browse_ep = nav.get("browseEndpoint") or {}
        browse_id = str(browse_ep.get("browseId") or "")
        if browse_id.startswith("VL"):
            playlist_id = browse_id[2:]
            canonical_id = playlist_id or browse_id
            if canonical_id and canonical_id not in seen_ids:
                flex = resp_item.get("flexColumns") or []
                title = ""
                subtitle = ""
                if len(flex) > 0:
                    title = _runs_text(
                        ((flex[0].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text"))
                    ).strip()
                if len(flex) > 1:
                    subtitle = _runs_text(
                        ((flex[1].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text"))
                    ).strip()
                thumbs = (
                    ((resp_item.get("thumbnail") or {}).get("musicThumbnailRenderer") or {})
                    .get("thumbnail", {})
                    .get("thumbnails", [])
                )
                thumb_url = _best_thumb_url(thumbs)
                tc_match = re.search(r"(\d+)\s*(bài|songs|tracks)", subtitle, re.IGNORECASE)
                track_count = int(tc_match.group(1)) if tc_match else None
                if title and thumb_url and (track_count is None or track_count >= 8):
                    seen_ids.add(canonical_id)
                    out.append(
                        {
                            "id": canonical_id,
                            "browseId": browse_id,
                            "playlistId": playlist_id,
                            "title": title,
                            "subtitle": subtitle or "Tuyển tập nhiều nghệ sĩ",
                            "thumbnail": thumb_url,
                            "thumbnailURL": thumb_url,
                            "track_count": track_count,
                            "isCollection": True,
                        }
                    )
        return

    for val in node.values():
        if isinstance(val, (dict, list)):
            _extract_collections_from_node(val, out, seen_ids)


async def fetch_home_collections(limit: int = 12, force_refresh: bool = False) -> List[dict]:
    """
    Fetches genre-matched curated playlists via YouTube Music InnerTube Search (no mixed Top 100/Top 20 charts).
    Cached for 60 minutes in RAM with Singleflight deduplication.
    """
    if not force_refresh:
        cached = _collections_cache.get("vn_collections")
        if cached is not None:
            return cached[:limit]
    else:
        _collections_cache.delete("vn_collections")

    async def _load() -> List[dict]:
        seen_ids: Set[str] = set()
        seen_titles: Set[str] = set()
        collected: List[dict] = []

        async def _search_genre_playlists(
            query: str,
            fallback_sub: str,
            match_keywords: Tuple[str, ...],
        ) -> List[dict]:
            raw_items: List[dict] = []
            # Search Community & Featured playlists on YouTube Music
            for search_params in (
                "EgeKAQQoADgBagwQDhAKEAMQBBAJEAU%3D",  # Community / Curated playlists
                "EgWKAQIoAWoMEAoQAxAEEAkQBRAK",       # Featured playlists
            ):
                try:
                    data = await post_innertube(
                        "https://music.youtube.com/youtubei/v1/search?prettyPrint=false",
                        "https://music.youtube.com",
                        "WEB_REMIX",
                        "1.20250602.01.00",
                        {"query": query, "params": search_params},
                    )
                    _extract_collections_from_node(data, raw_items, set())
                except Exception:
                    continue
                if len(raw_items) >= 6:
                    break

            clean_items: List[dict] = []
            local_seen: Set[str] = set()
            for it in raw_items:
                cid = str(it.get("id") or "").strip()
                title = str(it.get("title") or "").strip()
                sub = str(it.get("subtitle") or "").strip()
                if not cid or cid in local_seen:
                    continue
                if _is_mixed_chart_playlist(title, sub, cid):
                    continue
                # Ensure the playlist title actually belongs to the requested genre/vibe
                title_ascii = _strip_diacritics(title)
                if match_keywords and not any(kw in title_ascii for kw in match_keywords):
                    continue
                local_seen.add(cid)
                # Prefer clean genre/artist subtitle over generic "Danh sách phát • ..."
                if (
                    not sub
                    or sub.lower().startswith(("danh sách phát", "playlist", "bảng xếp hạng"))
                    or "youtube music" in sub.lower()
                ):
                    it["subtitle"] = fallback_sub
                clean_items.append(it)
                if len(clean_items) >= 2:
                    break
            return clean_items

        tasks = [_search_genre_playlists(q, label, kws) for q, label, kws in _CURATED_COLLECTION_QUERIES]
        genre_buckets = await asyncio.gather(*tasks, return_exceptions=True)

        # Round-robin across genres so the first 8 cards cover 8 distinct vibes
        max_depth = 2
        for depth in range(max_depth):
            for bucket in genre_buckets:
                if not isinstance(bucket, list) or depth >= len(bucket):
                    continue
                item = bucket[depth]
                cid = str(item.get("id") or "").strip()
                title_norm = _clean_radio_title(item.get("title", ""))
                if not cid or cid in seen_ids or (title_norm and title_norm in seen_titles):
                    continue
                seen_ids.add(cid)
                if title_norm:
                    seen_titles.add(title_norm)
                collected.append(item)
                if len(collected) >= 16:
                    break
            if len(collected) >= 16:
                break

        if collected:
            _collections_cache.set("vn_collections", collected, COLLECTIONS_CACHE_TTL)
        return collected

    result = await _collections_sf.do("vn_collections", _load)
    return result[:limit]


_external_resolve_cache: TTLCache[str] = TTLCache(max_entries=1000)
_external_resolve_sf = SingleFlight()


async def resolve_external_track_to_youtube(
    source_id: str,
    title: str,
    artist: str = "",
    duration: float = 0.0,
) -> Optional[str]:
    """
    Maps an external track (Deezer `dz_track_...` or Spotify `sp_...`) to the closest matching
    YouTube video_id via InnerTube search (`"{title} {artist} official audio"`), filtering out Shorts (< 60s).
    Persists mapping permanently in SQLite `track_mappings` so repeat plays resolve in 0ms.
    """
    clean_source_id = (source_id or "").strip()
    if not clean_source_id:
        return None

    # Layer 1: RAM cache
    mem = _external_resolve_cache.get(clean_source_id)
    if mem:
        return mem

    # Layer 2: Permanent SQLite `track_mappings` cache
    persisted = await asyncio.to_thread(persistent_cache.get_track_mapping, clean_source_id)
    if persisted:
        _external_resolve_cache.set(clean_source_id, persisted, 24 * 60 * 60)
        return persisted

    async def _resolve() -> Optional[str]:
        query = f"{title} {artist} official audio".strip()
        try:
            candidates = await search_youtube(query)
        except Exception:
            candidates = []
        if not candidates and artist:
            try:
                candidates = await search_youtube(f"{title} {artist}".strip())
            except Exception:
                candidates = []
        if not candidates:
            return None

        target_dur = float(duration or 0.0)
        best_vid: Optional[str] = None
        best_score = -1e9

        for idx, cand in enumerate(candidates[:8]):
            vid = validate_video_id(cand.get("videoID"))
            if not vid:
                continue
            cand_dur = float(cand.get("duration") or 0.0)
            # Filter out YouTube Shorts (< 60s)
            if 0 < cand_dur < 60:
                continue
            score = 10.0 - idx * 1.2
            if target_dur > 20 and cand_dur > 20:
                diff = abs(cand_dur - target_dur)
                if diff <= 5:
                    score += 8.0
                elif diff <= 15:
                    score += 4.0
                elif diff > 60:
                    score -= 6.0
            cand_title = str(cand.get("title") or "").lower()
            if any(k in cand_title for k in ("official audio", "audio", "lyrics", "official mv")):
                score += 2.0
            if score > best_score:
                best_score = score
                best_vid = vid

        if best_vid:
            _external_resolve_cache.set(clean_source_id, best_vid, 24 * 60 * 60)
            await asyncio.to_thread(persistent_cache.set_track_mapping, clean_source_id, best_vid)
        return best_vid

    return await _external_resolve_sf.do(clean_source_id, _resolve)


async def resolve_spotify_track_to_youtube(
    spotify_track_id: str,
    title: str,
    artist: str = "",
    duration: float = 0.0,
) -> Optional[str]:
    sp_key = spotify_track_id if spotify_track_id.startswith("sp_") else f"sp_{spotify_track_id}"
    return await resolve_external_track_to_youtube(sp_key, title, artist, duration)


async def fetch_collection_detail(playlist_id: str) -> dict:
    """
    Fetches full album/collection metadata and track list via YouTube Music InnerTube.
    Cached for 30 minutes in RAM with Singleflight deduplication.
    """
    clean_id = (playlist_id or "").strip()
    if not clean_id:
        raise ValueError("Invalid collection ID")

    cached = _collection_detail_cache.get(clean_id)
    if cached is not None:
        return cached

    async def _load() -> dict:
        browse_id = clean_id if clean_id.startswith(("VL", "MPRE")) else f"VL{clean_id}"
        raw_pid = clean_id[2:] if clean_id.startswith("VL") else clean_id

        title = ""
        subtitle = ""
        thumb = ""
        tracks: List[dict] = []

        try:
            data = await post_innertube(
                "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false",
                "https://music.youtube.com",
                "WEB_REMIX",
                "1.20250602.01.00",
                {"browseId": browse_id},
            )
            header = data.get("header") or {}
            detail_hdr = (
                header.get("musicDetailHeaderRenderer")
                or header.get("musicEditablePlaylistDetailHeaderRenderer", {})
                .get("header", {})
                .get("musicDetailHeaderRenderer")
                or {}
            )
            if detail_hdr:
                title = _runs_text(detail_hdr.get("title")).strip()
                subtitle = _runs_text(detail_hdr.get("subtitle")).strip()
                thumbs = (
                    ((detail_hdr.get("thumbnail") or {}).get("croppedSquareThumbnailRenderer") or {})
                    .get("thumbnail", {})
                    .get("thumbnails", [])
                )
                thumb = _best_thumb_url(thumbs) or ""
            _collect_playlist_tracks_browse(data, tracks, set())
        except Exception:
            pass

        if not tracks:
            tracks = await fetch_remote_playlist_tracks(
                browse_id=browse_id,
                playlist_id=raw_pid,
                is_mix=raw_pid.startswith("RD"),
            )

        clean_tracks: List[dict] = []
        seen_vids: Set[str] = set()
        unique_artists: List[str] = []
        for tr in tracks:
            vid = str(tr.get("videoID") or tr.get("video_id") or "").strip()
            if not vid or vid in seen_vids or not _VIDEO_ID_RE.match(vid):
                continue
            seen_vids.add(vid)
            artist = str(tr.get("channelName") or tr.get("artist") or "YouTube").strip()
            if artist and artist != "YouTube" and artist not in unique_artists:
                unique_artists.append(artist)
            clean_tracks.append(
                {
                    "videoID": vid,
                    "video_id": vid,
                    "title": str(tr.get("title") or "").strip() or "Bài hát",
                    "channelName": artist,
                    "artist": artist,
                    "duration": float(tr.get("duration") or 0),
                    "thumbnailURL": str(
                        tr.get("thumbnailURL") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                    ),
                    "thumbnail": str(
                        tr.get("thumbnailURL") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                    ),
                }
            )

        if not thumb and clean_tracks:
            thumb = clean_tracks[0]["thumbnailURL"]
        if not subtitle or len(unique_artists) >= 2:
            if len(unique_artists) >= 3:
                subtitle = f"{', '.join(unique_artists[:3])} và nhiều nghệ sĩ khác"
            elif unique_artists:
                subtitle = ", ".join(unique_artists)

        payload = {
            "id": raw_pid,
            "browseId": browse_id,
            "playlistId": raw_pid,
            "title": title or "Tuyển tập nổi bật",
            "subtitle": subtitle or "Tuyển tập nhiều nghệ sĩ",
            "thumbnail": thumb,
            "thumbnailURL": thumb,
            "track_count": len(clean_tracks),
            "tracks": clean_tracks,
        }
        if clean_tracks:
            _collection_detail_cache.set(clean_id, payload, COLLECTION_DETAIL_TTL)
        return payload

    return await _collection_detail_sf.do(clean_id, _load)
