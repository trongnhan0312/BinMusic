import asyncio
import logging
import os
import shutil
import sys
import tempfile
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

import httpx
import yt_dlp

try:
    from backend.services.cache_store import SingleFlight, TTLCache, persistent_cache
    from backend.services.innertube import (
        get_visitor_data as innertube_get_visitor_data,
        resolve_via_innertube,
        set_innertube_http_client,
    )
except ImportError:
    from services.cache_store import SingleFlight, TTLCache, persistent_cache
    from services.innertube import (
        get_visitor_data as innertube_get_visitor_data,
        resolve_via_innertube,
        set_innertube_http_client,
    )

logger = logging.getLogger("binmusic.streamer")
if not logger.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("[%(asctime)s] %(levelname)s %(message)s"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)

STREAM_CACHE_TTL = 3 * 60 * 60  # 3 hours (capped by YouTube URL expire param)
STREAM_CACHE_MAX_ENTRIES = 500
MAX_CONCURRENT_STREAMS = max(1, int(os.getenv("MAX_CONCURRENT_STREAMS", "10")))
YTDLP_CACHE_DIR = Path(os.path.join(tempfile.gettempdir(), "binmusic_ytdlp_cache"))
INNERTUBE_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"

PREWARM_HEAD_BYTES = 262144  # 256 KB
HEAD_CACHE_BYTES = PREWARM_HEAD_BYTES
HEAD_CACHE_MAX_ENTRIES = 30  # ~7.5 MB RAM LRU
HEAD_CACHE_TTL_SECONDS = 15 * 60  # 15 minutes
AUDIO_DISK_CACHE_DIR = Path(os.path.join(tempfile.gettempdir(), "binmusic_audio_cache"))
MAX_DISK_CACHE_FILE_BYTES = 15 * 1024 * 1024
MAX_DISK_CACHE_DURATION_SECONDS = 900
LONG_STREAM_CHUNK_BYTES = 2 * 1024 * 1024  # 2 MB chunk cap for open-ended Range on long videos

# Prioritize lightweight Safari-compatible audio-only M4A/AAC (itag 140/139),
# only falling back to 18 if no audio-only MP4 stream exists.
SAFARI_IOS_FORMAT_HIGH = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio"
SAFARI_IOS_FORMAT_SAVER = "139/249/250/140/bestaudio[ext=m4a]/bestaudio[protocol=https]"
SAFARI_IOS_FORMAT = SAFARI_IOS_FORMAT_HIGH

VALID_QUALITIES = ("high", "saver")


def normalize_quality(quality: Optional[str]) -> str:
    return "saver" if str(quality or "").strip().lower() in ("saver", "48k", "low") else "high"


def make_cache_key(video_id: str, quality: str = "high") -> str:
    return f"{video_id}_{normalize_quality(quality)}"


def is_long_track(filesize: Optional[int], duration: float = 0.0) -> bool:
    if filesize is not None and int(filesize) > MAX_DISK_CACHE_FILE_BYTES:
        return True
    if duration and float(duration) > MAX_DISK_CACHE_DURATION_SECONDS:
        return True
    return False

# Ordered yt-dlp player_client fallback strategies (used only if fast InnerTube fails or 403 retry)
_CLIENT_STRATEGIES: List[Optional[List[str]]] = [
    ["android_vr", "ios", "tv_embedded"],
    None,
    ["android_vr"],
    ["tv_embedded"],
    ["ios"],
    ["web"],
]

_INNERTUBE_PROFILES = [
    {
        "name": "IOS",
        "client_id": "5",
        "version": "21.26.4",
        "user_agent": "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "client": {
            "clientName": "IOS",
            "clientVersion": "21.26.4",
            "deviceMake": "Apple",
            "deviceModel": "iPhone16,2",
            "osName": "iPhone",
            "osVersion": "18.3.2.22D82",
            "hl": "vi",
            "gl": "VN",
        },
    },
    {
        "name": "ANDROID_VR",
        "client_id": "28",
        "version": "1.65.10",
        "user_agent": (
            "com.google.android.apps.youtube.vr.oculus/1.65.10 "
            "(Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        ),
        "client": {
            "clientName": "ANDROID_VR",
            "clientVersion": "1.65.10",
            "deviceMake": "Oculus",
            "deviceModel": "Quest 3",
            "androidSdkVersion": 32,
            "osName": "Android",
            "osVersion": "12L",
            "hl": "vi",
            "gl": "VN",
        },
    },
]

_stream_cache: TTLCache[dict] = TTLCache(max_entries=STREAM_CACHE_MAX_ENTRIES)
_stream_singleflight = SingleFlight()
_prewarm_singleflight = SingleFlight()
_head_cache: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_disk_downloads: Dict[str, asyncio.Task] = {}
_thread_local = threading.local()
_stream_semaphore = asyncio.Semaphore(MAX_CONCURRENT_STREAMS)
_ytdlp_semaphore = asyncio.Semaphore(4)
_active_streams = 0
_shared_http_client: Optional[httpx.AsyncClient] = None
_cached_visitor_data: Optional[str] = None
_visitor_data_expiry: float = 0.0
_visitor_lock = asyncio.Lock()


def ensure_disk_cache_dir() -> None:
    AUDIO_DISK_CACHE_DIR.mkdir(parents=True, exist_ok=True)


def set_shared_http_client(client: Optional[httpx.AsyncClient]) -> None:
    global _shared_http_client
    _shared_http_client = client
    set_innertube_http_client(client)


def _get_fallback_http_client() -> httpx.AsyncClient:
    global _shared_http_client
    if _shared_http_client is None or _shared_http_client.is_closed:
        _shared_http_client = httpx.AsyncClient(
            http2=True,
            timeout=httpx.Timeout(connect=5.0, read=15.0, write=15.0, pool=5.0),
            follow_redirects=True,
            limits=httpx.Limits(max_keepalive_connections=30, max_connections=60, keepalive_expiry=60.0),
        )
    return _shared_http_client


# ---------------------------------------------------------------------------
# Head Cache (first 256 KB in RAM, LRU max 30 entries, TTL 15 min)
# ---------------------------------------------------------------------------

def get_head_cache_entry(video_id: str, quality: str = "high") -> Optional[Dict[str, Any]]:
    key = make_cache_key(video_id, quality)
    entry = _head_cache.get(key)
    if entry is None:
        return None
    if float(entry.get("expires_at") or 0) <= time.time():
        _head_cache.pop(key, None)
        return None
    _head_cache.move_to_end(key)
    return entry


def get_head_cache(video_id: str, quality: str = "high") -> Optional[bytes]:
    entry = get_head_cache_entry(video_id, quality=quality)
    if entry is None:
        return None
    data = entry.get("data")
    return data if isinstance(data, bytes) and len(data) > 0 else None


def store_head_cache(
    video_id: str,
    data: bytes,
    quality: str = "high",
    total_size: Optional[int] = None,
    content_type: str = "audio/mp4",
) -> None:
    if not data:
        return
    key = make_cache_key(video_id, quality)
    clipped = data[:HEAD_CACHE_BYTES]
    now = time.time()
    _head_cache[key] = {
        "data": clipped,
        "total_size": int(total_size) if total_size and int(total_size) > 0 else None,
        "content_type": content_type or "audio/mp4",
        "expires_at": now + HEAD_CACHE_TTL_SECONDS,
    }
    _head_cache.move_to_end(key)
    expired_keys = [k for k, v in _head_cache.items() if float(v.get("expires_at") or 0) <= now]
    for ek in expired_keys:
        _head_cache.pop(ek, None)
    while len(_head_cache) > HEAD_CACHE_MAX_ENTRIES:
        _head_cache.popitem(last=False)


def _parse_total_from_content_range(header_val: Optional[str]) -> Optional[int]:
    if not header_val or "/" not in header_val:
        return None
    total_part = header_val.rsplit("/", 1)[-1].strip()
    if total_part.isdigit():
        val = int(total_part)
        return val if val > 0 else None
    return None


async def prewarm_track_head_async(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> Dict[str, Any]:
    """
    Resolves stream URL (3h RAM cache) and pre-fetches the first 256KB (Range: bytes=0-262143)
    into the 30-entry / 15-min TTL RAM LRU cache so iOS CarPlay skip gets 0ms TTFB.
    """
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    client = http_client or _get_fallback_http_client()

    existing_head = get_head_cache_entry(video_id, quality=q)
    existing_stream = _stream_cache.get(cache_key)
    if existing_head is not None and existing_stream is not None:
        return {
            "video_id": video_id,
            "status": "cached",
            "bytes": len(existing_head["data"]),
            "total_size": existing_head.get("total_size"),
        }

    async def _do_prewarm() -> Dict[str, Any]:
        info = await resolve_audio_info_async(
            video_id,
            force_refresh=False,
            http_client=client,
            quality=q,
        )
        head_hit = get_head_cache_entry(video_id, quality=q)
        if head_hit is not None:
            return {
                "video_id": video_id,
                "status": "cached",
                "bytes": len(head_hit["data"]),
                "total_size": head_hit.get("total_size"),
            }

        async def _fetch_256kb(cur_info: dict) -> httpx.Response:
            headers = dict(cur_info.get("http_headers") or {})
            headers["Range"] = f"bytes=0-{PREWARM_HEAD_BYTES - 1}"
            return await client.get(
                cur_info["stream_url"],
                headers=headers,
                timeout=httpx.Timeout(connect=3.0, read=6.0, write=5.0, pool=3.0),
            )

        resp = await _fetch_256kb(info)
        if resp.status_code in (403, 410):
            rejected = info.get("stream_url")
            invalidate_audio_cache(video_id, quality=q)
            info = await resolve_audio_info_async(
                video_id,
                force_refresh=True,
                http_client=client,
                quality=q,
                rejected_url=rejected,
            )
            resp = await _fetch_256kb(info)

        if resp.status_code >= 400:
            raise RuntimeError(f"Prewarm upstream HTTP {resp.status_code}")

        raw_bytes = resp.content[:PREWARM_HEAD_BYTES]
        total_size = (
            _parse_total_from_content_range(resp.headers.get("Content-Range"))
            or info.get("filesize")
        )
        if not total_size and resp.status_code == 200:
            cl = resp.headers.get("Content-Length")
            if cl and cl.isdigit():
                total_size = int(cl)
        if total_size:
            update_cached_filesize(video_id, int(total_size), quality=q)

        ct = info.get("content_type") or resp.headers.get("Content-Type") or "audio/mp4"
        if "mp4" in ct or "m4a" in ct:
            ct = "audio/mp4"

        if raw_bytes:
            store_head_cache(
                video_id,
                raw_bytes,
                quality=q,
                total_size=total_size,
                content_type=ct,
            )
        return {
            "video_id": video_id,
            "status": "prewarmed",
            "bytes": len(raw_bytes),
            "total_size": total_size,
        }

    return await _prewarm_singleflight.do(f"prewarm:{cache_key}", _do_prewarm)


async def prewarm_tracks_batch_async(
    video_ids: List[str],
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> List[Dict[str, Any]]:
    """Concurrently prewarms up to 3 upcoming tracks (URL + first 256KB in RAM) via asyncio.gather."""
    q = normalize_quality(quality)
    client = http_client or _get_fallback_http_client()
    targets = video_ids[:3]
    if not targets:
        return []

    async def _safe_one(vid: str) -> Dict[str, Any]:
        try:
            return await prewarm_track_head_async(vid, http_client=client, quality=q)
        except Exception as exc:
            logger.debug("Prewarm failed for video_id=%s (%s): %s", vid, q, exc)
            return {"video_id": vid, "status": "error", "error": str(exc)}

    results = await asyncio.gather(*(_safe_one(vid) for vid in targets))
    return list(results)


def cleanup_temp_audio_files() -> None:
    """Removes any leftover temporary audio/yt-dlp cache files so Mac mini SSD stays clean."""
    for target_dir in (AUDIO_DISK_CACHE_DIR, YTDLP_CACHE_DIR):
        try:
            if target_dir.exists():
                shutil.rmtree(target_dir, ignore_errors=True)
        except OSError:
            pass


def get_cached_audio_path(video_id: str, quality: str = "high") -> Optional[Path]:
    """Disk audio caching is intentionally disabled to keep Mac mini storage & bandwidth free."""
    return None


def schedule_disk_cache_download(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> Optional[asyncio.Task]:
    """Lightweight background RAM prewarm (URL + first 256KB in RAM, never writes to disk)."""
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    if _stream_cache.get(cache_key) is not None and get_head_cache_entry(video_id, quality=q) is not None:
        return None
    existing = _disk_downloads.get(cache_key)
    if existing is not None and not existing.done():
        return existing

    client = http_client or _get_fallback_http_client()

    async def _runner() -> None:
        try:
            await prewarm_track_head_async(
                video_id,
                http_client=client,
                quality=q,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Background prewarm failed for video_id=%s (%s): %s", video_id, q, exc)
        finally:
            if _disk_downloads.get(cache_key) is task:
                _disk_downloads.pop(cache_key, None)

    task = asyncio.create_task(_runner())
    _disk_downloads[cache_key] = task
    return task


# ---------------------------------------------------------------------------
# Visitor Data & Health Helpers
# ---------------------------------------------------------------------------

async def _get_visitor_data(client: httpx.AsyncClient, force_refresh: bool = False) -> Optional[str]:
    global _cached_visitor_data, _visitor_data_expiry
    now = time.time()
    if not force_refresh and _cached_visitor_data and _visitor_data_expiry > now:
        return _cached_visitor_data
    async with _visitor_lock:
        now = time.time()
        if not force_refresh and _cached_visitor_data and _visitor_data_expiry > now:
            return _cached_visitor_data
        try:
            resp = await client.post(
                "https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false",
                json={"context": {"client": _INNERTUBE_PROFILES[1]["client"]}},
                headers={"Content-Type": "application/json"},
                timeout=2.5,
            )
            if resp.status_code == 200:
                vdata = ((resp.json().get("responseContext") or {}).get("visitorData"))
                if isinstance(vdata, str) and vdata:
                    _cached_visitor_data = vdata
                    _visitor_data_expiry = time.time() + 30 * 60
                    return vdata
        except Exception as exc:
            logger.debug("visitor_id fetch failed: %s", exc)
    return _cached_visitor_data


async def warm_innertube_visitor_data(http_client: Optional[httpx.AsyncClient] = None) -> None:
    await asyncio.to_thread(cleanup_temp_audio_files)
    await asyncio.to_thread(persistent_cache.cleanup_expired)
    client = http_client or _get_fallback_http_client()
    await innertube_get_visitor_data(client, force_refresh=False)


def get_yt_dlp_version() -> str:
    return getattr(yt_dlp.version, "__version__", "unknown")


def get_cached_stream_count() -> int:
    return _stream_cache.size()


def get_active_stream_count() -> int:
    return _active_streams


def _pick_content_type(info: Dict[str, Any]) -> str:
    ext = str(info.get("ext") or "").lower()
    vcodec = str(info.get("vcodec") or "none").lower()
    if ext == "m4a" or (ext == "mp4" and vcodec == "none"):
        return "audio/mp4"
    if ext == "mp4":
        return "audio/mp4" if vcodec == "none" else "video/mp4"
    if ext in ("webm", "opus") and vcodec == "none":
        return "audio/webm" if ext == "webm" else "audio/ogg"
    return "audio/mp4"


def _compute_cache_expiry(stream_url: str) -> float:
    now = time.time()
    expiry = now + STREAM_CACHE_TTL
    qs = parse_qs(urlparse(stream_url).query)
    if "expire" in qs and qs["expire"]:
        try:
            url_exp = float(qs["expire"][0]) - 120
            expiry = min(expiry, url_exp)
        except ValueError:
            pass
    return expiry


def _persist_cache_sqlite_sync(video_id: str, key: str, payload: dict, expiry: float) -> None:
    try:
        persistent_cache.set_stream_cache(
            cache_key=key,
            raw_video_id=video_id,
            url=payload["stream_url"],
            mime_type=str(payload.get("mimeType") or payload.get("content_type") or "audio/mp4"),
            payload=payload,
            expires_at=expiry,
        )
        if payload.get("title"):
            persistent_cache.set_track_metadata(
                video_id,
                {
                    "videoID": video_id,
                    "title": payload.get("title") or "",
                    "channelName": payload.get("channelName") or "YouTube",
                    "duration": float(payload.get("duration") or 0),
                    "thumbnailURL": payload.get("thumbnailURL") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                },
            )
    except Exception as exc:
        logger.debug("Background SQLite stream cache persist failed for %s: %s", video_id, exc)


def _store_cache(video_id: str, payload: dict, quality: str = "high") -> None:
    key = make_cache_key(video_id, quality)
    expiry = _compute_cache_expiry(payload["stream_url"])
    ttl_seconds = max(0.0, expiry - time.time())
    _stream_cache.set(key, payload, ttl_seconds)
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(asyncio.to_thread(_persist_cache_sqlite_sync, video_id, key, dict(payload), expiry))
    except RuntimeError:
        _persist_cache_sqlite_sync(video_id, key, payload, expiry)


def update_cached_filesize(video_id: str, filesize: int, quality: str = "high") -> None:
    if filesize <= 0:
        return
    key = make_cache_key(video_id, quality)
    cached = _stream_cache.get(key)
    if cached is not None:
        cached["filesize"] = filesize


def _parse_clen_from_url(stream_url: str) -> Optional[int]:
    qs = parse_qs(urlparse(stream_url).query)
    if "clen" in qs and qs["clen"]:
        try:
            val = int(qs["clen"][0])
            return val if val > 0 else None
        except ValueError:
            return None
    return None


# ---------------------------------------------------------------------------
# Fast InnerTube & yt-dlp Resolvers
# ---------------------------------------------------------------------------

def _select_direct_m4a_format(
    adaptive_formats: List[Dict[str, Any]],
    quality: str = "high",
) -> Optional[Dict[str, Any]]:
    q = normalize_quality(quality)
    direct_m4a: List[Dict[str, Any]] = []
    for fmt in adaptive_formats:
        if not isinstance(fmt, dict):
            continue
        url = fmt.get("url")
        if not url or fmt.get("signatureCipher") or fmt.get("cipher") or ".m3u8" in str(url):
            continue
        mime = str(fmt.get("mimeType") or "").lower()
        itag = fmt.get("itag")
        if itag in (140, 139, 141) or mime.startswith("audio/mp4"):
            direct_m4a.append(fmt)

    if not direct_m4a:
        return None

    preferred_itags = (139, 140, 141) if q == "saver" else (140, 139, 141)
    for preferred_itag in preferred_itags:
        for fmt in direct_m4a:
            if fmt.get("itag") == preferred_itag:
                return fmt

    direct_m4a.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=(q != "saver"))
    return direct_m4a[0]


async def _fetch_innertube_profile(
    video_id: str,
    profile: Dict[str, Any],
    client: httpx.AsyncClient,
    visitor_data: Optional[str] = None,
    quality: str = "high",
) -> Optional[dict]:
    client_ctx = dict(profile["client"])
    if visitor_data:
        client_ctx["visitorData"] = visitor_data
    payload = {
        "videoId": video_id,
        "contentCheckOk": True,
        "racyCheckOk": True,
        "context": {"client": client_ctx},
    }
    headers = {
        "User-Agent": profile["user_agent"],
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": profile["client_id"],
        "X-YouTube-Client-Version": profile["version"],
    }
    if visitor_data:
        headers["X-Goog-Visitor-Id"] = visitor_data
    try:
        resp = await client.post(
            INNERTUBE_PLAYER_URL,
            json=payload,
            headers=headers,
            timeout=3.0,
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception as exc:
        logger.debug("InnerTube %s failed for video_id=%s: %s", profile["name"], video_id, exc)
        return None

    playability = data.get("playabilityStatus") or {}
    if playability.get("status") not in (None, "OK"):
        return None

    streaming = data.get("streamingData") or {}
    adaptive = streaming.get("adaptiveFormats") or []
    selected = _select_direct_m4a_format(adaptive, quality=quality)
    if not selected:
        return None

    stream_url = str(selected["url"])
    video_details = data.get("videoDetails") or {}

    duration = 0.0
    if video_details.get("lengthSeconds"):
        try:
            duration = float(video_details["lengthSeconds"])
        except (TypeError, ValueError):
            pass
    if duration <= 0 and selected.get("approxDurationMs"):
        try:
            duration = float(selected["approxDurationMs"]) / 1000.0
        except (TypeError, ValueError):
            pass
    if duration <= 0:
        qs = parse_qs(urlparse(stream_url).query)
        if "dur" in qs and qs["dur"]:
            try:
                duration = float(qs["dur"][0])
            except ValueError:
                pass

    filesize: Optional[int] = None
    if selected.get("contentLength"):
        try:
            filesize = int(selected["contentLength"])
        except (TypeError, ValueError):
            pass
    if not filesize:
        filesize = _parse_clen_from_url(stream_url)

    thumbs = ((video_details.get("thumbnail") or {}).get("thumbnails")) or []
    thumb_url = (
        thumbs[-1].get("url")
        if thumbs and isinstance(thumbs[-1], dict) and thumbs[-1].get("url")
        else f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    )

    return {
        "stream_url": stream_url,
        "http_headers": {"User-Agent": profile["user_agent"]},
        "content_type": "audio/mp4",
        "mimeType": "audio/mp4",
        "filesize": filesize,
        "duration": duration,
        "title": video_details.get("title") or "",
        "channelName": video_details.get("author") or "YouTube",
        "thumbnailURL": thumb_url,
        "ext": "m4a",
        "itag": selected.get("itag"),
        "quality": normalize_quality(quality),
        "resolver": f"innertube:{profile['name'].lower()}",
        "cached": False,
    }


async def resolve_via_innertube_fast(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> Optional[dict]:
    """Fast-path resolver (~0.2-0.4s) hitting YouTube InnerTube player directly."""
    client = http_client or _get_fallback_http_client()
    visitor_data = await _get_visitor_data(client)
    results = await asyncio.gather(
        *[
            _fetch_innertube_profile(video_id, prof, client, visitor_data=visitor_data, quality=quality)
            for prof in _INNERTUBE_PROFILES
        ],
        return_exceptions=True,
    )
    for item in results:
        if isinstance(item, dict) and item.get("stream_url"):
            return item
    return None


def _get_ydl(strategy_key: str, clients: Optional[List[str]], quality: str = "high") -> yt_dlp.YoutubeDL:
    q = normalize_quality(quality)
    cookiefile = Path(__file__).resolve().parents[1] / "youtube_cookies.txt"
    has_cookies = cookiefile.is_file()
    full_key = f"{q}:{strategy_key}:{has_cookies}"
    instances = getattr(_thread_local, "ydl_instances", None)
    if instances is None:
        instances = {}
        _thread_local.ydl_instances = instances
    if full_key not in instances:
        fmt_str = SAFARI_IOS_FORMAT_SAVER if q == "saver" else SAFARI_IOS_FORMAT_HIGH
        ydl_opts: Dict[str, Any] = {
            "format": fmt_str,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "skip_download": True,
            "ignore_no_formats_error": True,
            "extract_flat": False,
            "cachedir": False,
            "socket_timeout": 6,
            "extractor_retries": 0,
            "retries": 0,
        }
        if clients is not None:
            ydl_opts["extractor_args"] = {"youtube": {"player_client": clients}}
        if has_cookies:
            ydl_opts["cookiefile"] = str(cookiefile)
        instances[full_key] = yt_dlp.YoutubeDL(ydl_opts)
    return instances[full_key]


def _extract_with_client(
    video_id: str,
    clients: Optional[List[str]],
    quality: str = "high",
) -> Dict[str, Any]:
    q = normalize_quality(quality)
    strategy_key = ",".join(clients) if clients else "default"
    url = f"https://www.youtube.com/watch?v={video_id}"

    ydl = _get_ydl(strategy_key, clients, quality=q)
    info = ydl.extract_info(url, download=False)

    if not info:
        raise ValueError("Empty extractor response")

    stream_url = info.get("url")
    selected_info: Dict[str, Any] = info

    if not stream_url or ".m3u8" in stream_url:
        formats = [
            fmt for fmt in info.get("formats") or []
            if fmt.get("protocol") in ("https", "http")
            and fmt.get("url") and ".m3u8" not in fmt["url"]
            and fmt.get("vcodec") == "none" and fmt.get("acodec") not in (None, "none")
        ]
        preferred = ("139", "249", "250", "140", "141") if q == "saver" else ("140", "139", "141")
        if formats:
            selected_info = min(formats, key=lambda fmt: (
                preferred.index(str(fmt.get("format_id")))
                if str(fmt.get("format_id")) in preferred else len(preferred)
            ))
            stream_url = selected_info["url"]

    if not stream_url or ".m3u8" in stream_url:
        raise ValueError("No direct audio stream URL found")

    raw_headers = httpx.Headers(info.get("http_headers") or {})
    raw_headers.update(selected_info.get("http_headers") or {})
    http_headers = {
        str(k): str(v) for k, v in raw_headers.items()
        if k and v and str(k).lower() in (
            "user-agent", "accept", "accept-language", "referer", "origin", "sec-fetch-mode",
            "sec-fetch-site", "sec-fetch-dest",
        )
    }
    if "user-agent" not in http_headers:
        http_headers["user-agent"] = (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
            "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        )

    duration = float(info.get("duration") or 0)
    qs = parse_qs(urlparse(stream_url).query)
    if "dur" in qs and qs["dur"]:
        try:
            dur_param = float(qs["dur"][0])
            if dur_param > 0:
                duration = dur_param
        except ValueError:
            pass

    # Use ONLY exact filesize (or exact URL clen=) so Content-Range total stays consistent
    filesize = (
        selected_info.get("filesize")
        or info.get("filesize")
        or _parse_clen_from_url(stream_url)
    )
    content_type = _pick_content_type(selected_info)

    return {
        "stream_url": stream_url,
        "http_headers": http_headers,
        "content_type": content_type,
        "mimeType": content_type,
        "filesize": int(filesize) if filesize else None,
        "duration": duration,
        "title": info.get("title") or "",
        "channelName": info.get("uploader") or info.get("channel") or "YouTube",
        "thumbnailURL": info.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        "ext": str(selected_info.get("ext") or "m4a"),
        "quality": q,
        "resolver": f"ytdlp:{strategy_key}",
        "cached": False,
    }


def _resolve_blocking(video_id: str, quality: str = "high") -> dict:
    q = normalize_quality(quality)
    last_error: Optional[Exception] = None
    payload: Optional[Dict[str, Any]] = None

    for clients in _CLIENT_STRATEGIES:
        try:
            payload = _extract_with_client(video_id, clients, quality=q)
            break
        except Exception as exc:
            last_error = exc
            logger.warning(
                "yt-dlp strategy %s failed for video_id=%s (%s): %s",
                clients or ["default"],
                video_id,
                q,
                exc,
            )

    if payload is None:
        raise RuntimeError(f"yt-dlp failed for {video_id}") from last_error

    _store_cache(video_id, payload, quality=q)
    return payload


async def resolve_audio_info_async(
    video_id: str,
    force_refresh: bool = False,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
    rejected_url: Optional[str] = None,
) -> dict:
    """Resolve once per video and quality, including concurrent expired-URL retries."""
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)

    def usable(payload: Optional[dict]) -> bool:
        return bool(payload and payload.get("stream_url") and payload["stream_url"] != rejected_url)

    cached = _stream_cache.get(cache_key)
    if not force_refresh and usable(cached):
        return {**cached, "cached": True}

    async def _do_resolve() -> dict:
        cached = _stream_cache.get(cache_key)
        if not force_refresh and usable(cached):
            return {**cached, "cached": True}

        if not force_refresh and rejected_url is None:
            sqlite_hit = await asyncio.to_thread(persistent_cache.get_stream_cache, cache_key)
            if sqlite_hit is not None:
                payload, expiry = sqlite_hit
                ttl = expiry - time.time()
                if ttl > 0 and usable(payload):
                    _stream_cache.set(cache_key, payload, ttl)
                    return {**payload, "cached": True}
        else:
            _stream_cache.delete(cache_key)
            _head_cache.pop(cache_key, None)
            await asyncio.to_thread(persistent_cache.delete_stream_cache, cache_key)

        # Priority 1: Fast parallel InnerTube extractor (~150-300ms, 2.5s timeout, audio/mp4 itag=140 priority).
        # Skip InnerTube when retrying a CDN-rejected URL (HTTP 403/404/410) so we don't loop on the
        # same rejected ANDROID_VR/IOS client and instead fall through directly to yt-dlp strategies.
        if rejected_url is None:
            try:
                payload = await resolve_via_innertube(video_id, http_client=http_client, quality=q)
                if usable(payload):
                    _store_cache(video_id, payload, quality=q)
                    return payload
            except Exception as exc:
                logger.debug("Fast InnerTube resolve failed for %s (%s): %s", video_id, q, exc)

        # Priority 2: Blocking yt-dlp fallback off the event loop (when InnerTube fails or CDN returned 403/410)
        async with _ytdlp_semaphore:
            return await asyncio.wait_for(asyncio.to_thread(_resolve_blocking, video_id, q), timeout=18.0)

    result = await _stream_singleflight.do(cache_key, _do_resolve)
    if rejected_url is not None and result.get("cached") and result.get("stream_url") == rejected_url:
        # An ordinary cache read may already have been in flight when the 403 arrived.
        result = await _stream_singleflight.do(cache_key, _do_resolve)
    return result


def resolve_audio_info(video_id: str, force_refresh: bool = False, quality: str = "high") -> dict:
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    if not force_refresh:
        cached = _stream_cache.get(cache_key)
        if cached is not None and cached.get("stream_url"):
            return {**cached, "cached": True}
    return _resolve_blocking(video_id, quality=q)


def invalidate_audio_cache(video_id: str, quality: Optional[str] = None) -> None:
    if quality is not None:
        key = make_cache_key(video_id, quality)
        _stream_cache.delete(key)
        _head_cache.pop(key, None)
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(asyncio.to_thread(persistent_cache.delete_stream_cache, key, None))
        except RuntimeError:
            persistent_cache.delete_stream_cache(cache_key=key)
        return
    for q in VALID_QUALITIES:
        key = make_cache_key(video_id, q)
        _stream_cache.delete(key)
        _head_cache.pop(key, None)
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(asyncio.to_thread(persistent_cache.delete_stream_cache, None, video_id))
    except RuntimeError:
        persistent_cache.delete_stream_cache(raw_video_id=video_id)


def clear_all_caches() -> None:
    _stream_cache.clear()
    _head_cache.clear()
    cleanup_temp_audio_files()


@asynccontextmanager
async def acquire_stream_slot(timeout_seconds: float = 5.0):
    """Limits simultaneous proxied audio streams to protect home internet bandwidth."""
    global _active_streams
    acquired = False
    try:
        await asyncio.wait_for(_stream_semaphore.acquire(), timeout=timeout_seconds)
        acquired = True
        _active_streams += 1
        yield
    finally:
        if acquired:
            _active_streams = max(0, _active_streams - 1)
            _stream_semaphore.release()
