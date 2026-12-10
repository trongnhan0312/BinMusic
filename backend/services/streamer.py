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
    from backend.services.cache_store import persistent_cache
    from backend.services.innertube import (
        get_visitor_data as innertube_get_visitor_data,
        resolve_via_innertube,
        set_innertube_http_client,
    )
except ImportError:
    from services.cache_store import persistent_cache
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

STREAM_CACHE_TTL = 4 * 60 * 60  # 4 hours (capped by YouTube URL expire param)
STREAM_CACHE_MAX_ENTRIES = 500
MAX_CONCURRENT_STREAMS = max(1, int(os.getenv("MAX_CONCURRENT_STREAMS", "10")))
YTDLP_CACHE_DIR = Path(os.path.join(tempfile.gettempdir(), "binmusic_ytdlp_cache"))
INNERTUBE_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"

HEAD_CACHE_BYTES = 524288  # 512 KB
HEAD_CACHE_MAX_ENTRIES = 40  # ~20 MB RAM LRU (used only for proxy fallback)
AUDIO_DISK_CACHE_DIR = Path(os.path.join(tempfile.gettempdir(), "binmusic_audio_cache"))
MAX_DISK_CACHE_FILE_BYTES = 15 * 1024 * 1024
MAX_DISK_CACHE_DURATION_SECONDS = 900
LONG_STREAM_CHUNK_BYTES = 2 * 1024 * 1024  # 2 MB chunk cap for open-ended Range on long videos

# Prioritize lightweight Safari-compatible audio-only M4A/AAC (itag 140/139),
# only falling back to 18 if no audio-only MP4 stream exists.
SAFARI_IOS_FORMAT_HIGH = "140/139/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/18"
SAFARI_IOS_FORMAT_SAVER = "139/140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/18"
SAFARI_IOS_FORMAT = SAFARI_IOS_FORMAT_HIGH

VALID_QUALITIES = ("high", "saver")


def normalize_quality(quality: Optional[str]) -> str:
    return "saver" if str(quality or "").strip().lower() == "saver" else "high"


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

_stream_cache: "OrderedDict[str, Tuple[dict, float]]" = OrderedDict()
_head_cache: "OrderedDict[str, bytes]" = OrderedDict()
_disk_downloads: Dict[str, asyncio.Task] = {}
_in_flight: Dict[str, asyncio.Future] = {}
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
# Head Cache (first 512 KB in RAM) & Full-Track Disk Cache (250 MB LRU)
# ---------------------------------------------------------------------------

def get_head_cache(video_id: str, quality: str = "high") -> Optional[bytes]:
    key = make_cache_key(video_id, quality)
    data = _head_cache.get(key)
    if data is not None:
        _head_cache.move_to_end(key)
    return data


def store_head_cache(video_id: str, data: bytes, quality: str = "high") -> None:
    if not data:
        return
    key = make_cache_key(video_id, quality)
    clipped = data[:HEAD_CACHE_BYTES]
    _head_cache[key] = clipped
    _head_cache.move_to_end(key)
    while len(_head_cache) > HEAD_CACHE_MAX_ENTRIES:
        _head_cache.popitem(last=False)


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
    """Lightweight URL-only RAM prefetch (never downloads or writes audio files to Mac mini disk)."""
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    now = time.time()
    cached = _stream_cache.get(cache_key)
    if cached and cached[1] > now:
        return None
    existing = _disk_downloads.get(cache_key)
    if existing is not None and not existing.done():
        return existing

    client = http_client or _get_fallback_http_client()

    async def _runner() -> None:
        try:
            await resolve_audio_info_async(
                video_id,
                force_refresh=False,
                http_client=client,
                quality=q,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Background URL prefetch failed for video_id=%s (%s): %s", video_id, q, exc)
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
    now = time.time()
    expired = [vid for vid, (_, exp) in _stream_cache.items() if exp <= now]
    for vid in expired:
        _stream_cache.pop(vid, None)
    return len(_stream_cache)


def get_active_stream_count() -> int:
    return _active_streams


def _pick_content_type(info: Dict[str, Any]) -> str:
    ext = str(info.get("ext") or "").lower()
    vcodec = str(info.get("vcodec") or "none").lower()
    if ext == "m4a" or (ext == "mp4" and vcodec == "none"):
        return "audio/mp4"
    if ext == "mp4":
        return "audio/mp4" if vcodec == "none" else "video/mp4"
    return "audio/mp4"


def _compute_cache_expiry(stream_url: str) -> float:
    now = time.time()
    expiry = now + STREAM_CACHE_TTL
    qs = parse_qs(urlparse(stream_url).query)
    if "expire" in qs and qs["expire"]:
        try:
            url_exp = float(qs["expire"][0]) - 120
            if url_exp > now:
                expiry = min(expiry, url_exp)
        except ValueError:
            pass
    return expiry


def _store_cache(video_id: str, payload: dict, quality: str = "high") -> None:
    key = make_cache_key(video_id, quality)
    expiry = _compute_cache_expiry(payload["stream_url"])
    _stream_cache[key] = (payload, expiry)
    _stream_cache.move_to_end(key)
    while len(_stream_cache) > STREAM_CACHE_MAX_ENTRIES:
        _stream_cache.popitem(last=False)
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


def update_cached_filesize(video_id: str, filesize: int, quality: str = "high") -> None:
    if filesize <= 0:
        return
    key = make_cache_key(video_id, quality)
    cached = _stream_cache.get(key)
    if cached:
        cached[0]["filesize"] = filesize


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
    full_key = f"{q}:{strategy_key}"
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
        }
        if clients is not None:
            ydl_opts["extractor_args"] = {"youtube": {"player_client": clients}}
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
        formats = info.get("formats") or []
        preferred_ids = ("139", "140", "141", "18") if q == "saver" else ("140", "139", "141", "18")
        for target_id in preferred_ids:
            for fmt in formats:
                f_ext = str(fmt.get("ext") or "").lower()
                f_proto = str(fmt.get("protocol") or "").lower()
                f_url = fmt.get("url") or ""
                if (
                    f_ext in ("m4a", "mp4")
                    and f_proto in ("https", "http")
                    and f_url
                    and ".m3u8" not in f_url
                    and str(fmt.get("format_id")) == target_id
                ):
                    stream_url = f_url
                    selected_info = fmt
                    break
            if stream_url and ".m3u8" not in stream_url:
                break

    if not stream_url:
        raise ValueError("No Safari-compatible MP4/M4A stream URL found")

    raw_headers = selected_info.get("http_headers") or info.get("http_headers") or {}
    http_headers = {str(k): str(v) for k, v in raw_headers.items() if k and v}
    if "User-Agent" not in http_headers:
        http_headers["User-Agent"] = (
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
        logger.error("All yt-dlp strategies failed for video_id=%s (%s): %s", video_id, q, last_error)
        raise RuntimeError(f"yt-dlp failed for {video_id}: {last_error}")

    _store_cache(video_id, payload, quality=q)
    return payload


async def resolve_audio_info_async(
    video_id: str,
    force_refresh: bool = False,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> dict:
    """Non-blocking, deduplicated audio stream resolver (InnerTube fast-path -> yt-dlp fallback)."""
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(cache_key)
        if cached and cached[1] > now:
            _stream_cache.move_to_end(cache_key)
            return {**cached[0], "cached": True}

        # L2 persistent SQLite stream_cache (survives server restarts & git push updates)
        sqlite_hit = await asyncio.to_thread(persistent_cache.get_stream_cache, cache_key)
        if sqlite_hit is not None:
            sqlite_payload, sqlite_exp = sqlite_hit
            if sqlite_exp > now and sqlite_payload.get("stream_url"):
                _stream_cache[cache_key] = (sqlite_payload, sqlite_exp)
                _stream_cache.move_to_end(cache_key)
                while len(_stream_cache) > STREAM_CACHE_MAX_ENTRIES:
                    _stream_cache.popitem(last=False)
                return {**sqlite_payload, "cached": True}

    if force_refresh:
        _stream_cache.pop(cache_key, None)
        await asyncio.to_thread(persistent_cache.delete_stream_cache, cache_key)

    existing_future = _in_flight.get(cache_key)
    if existing_future is not None and not existing_future.done() and not force_refresh:
        result = await asyncio.shield(existing_future)
        return {**result, "cached": True}

    loop = asyncio.get_running_loop()
    future: asyncio.Future = loop.create_future()
    _in_flight[cache_key] = future

    try:
        # Priority 1: Fast InnerTube direct extractor (~150-350ms, 2.0s timeout)
        payload = (
            None
            if force_refresh
            else await resolve_via_innertube(video_id, http_client=http_client, quality=q)
        )
        if payload is not None:
            _store_cache(video_id, payload, quality=q)
        else:
            # Priority 2: Blocking yt-dlp run off the event loop via thread pool (capped at 3 concurrent, hard 18s ceiling)
            async with _ytdlp_semaphore:
                payload = await asyncio.wait_for(asyncio.to_thread(_resolve_blocking, video_id, q), timeout=18.0)

        if not future.done():
            future.set_result(payload)
        return payload
    except Exception as exc:
        if not future.done():
            future.set_exception(exc)
            future.exception()  # Mark retrieved so asyncio never warns if no other waiters exist
        raise
    finally:
        if _in_flight.get(cache_key) is future:
            _in_flight.pop(cache_key, None)


def resolve_audio_info(video_id: str, force_refresh: bool = False, quality: str = "high") -> dict:
    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(cache_key)
        if cached and cached[1] > now:
            return {**cached[0], "cached": True}
    return _resolve_blocking(video_id, quality=q)


def invalidate_audio_cache(video_id: str, quality: Optional[str] = None) -> None:
    if quality is not None:
        key = make_cache_key(video_id, quality)
        _stream_cache.pop(key, None)
        _head_cache.pop(key, None)
        persistent_cache.delete_stream_cache(cache_key=key)
        return
    for q in VALID_QUALITIES:
        key = make_cache_key(video_id, q)
        _stream_cache.pop(key, None)
        _head_cache.pop(key, None)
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
