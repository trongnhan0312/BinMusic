import asyncio
import logging
import os
import shutil
import sys
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

import httpx
import yt_dlp

logger = logging.getLogger("binmusic.streamer")
if not logger.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("[%(asctime)s] %(levelname)s %(message)s"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)

STREAM_CACHE_TTL = 20 * 60  # 20 minutes
MAX_CONCURRENT_STREAMS = max(1, int(os.getenv("MAX_CONCURRENT_STREAMS", "10")))
YTDLP_CACHE_DIR = "/tmp/binmusic_ytdlp_cache"
INNERTUBE_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"

HEAD_CACHE_BYTES = 524288  # 512 KB
HEAD_CACHE_MAX_ENTRIES = 64
AUDIO_DISK_CACHE_DIR = Path("/tmp/binmusic_audio_cache")
AUDIO_DISK_CACHE_MAX_BYTES = 250 * 1024 * 1024  # 250 MB LRU
MAX_DISK_CACHE_FILE_BYTES = 80 * 1024 * 1024  # Skip giant >80MB podcasts from disk cache
REMUX_WAIT_MAX_BYTES = 25 * 1024 * 1024  # Await faststart remux synchronously for songs <= 25MB (~25 min)

# Prioritize lightweight Safari-compatible audio-only M4A/AAC (itag 140/139),
# only falling back to 18 if no audio-only MP4 stream exists.
SAFARI_IOS_FORMAT = "140/139/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/18"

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

_stream_cache: Dict[str, Tuple[dict, float]] = {}
_head_cache: "OrderedDict[str, bytes]" = OrderedDict()
_disk_downloads: Dict[str, asyncio.Task] = {}
_in_flight: Dict[str, asyncio.Future] = {}
_thread_local = threading.local()
_stream_semaphore = asyncio.Semaphore(MAX_CONCURRENT_STREAMS)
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

def get_head_cache(video_id: str) -> Optional[bytes]:
    data = _head_cache.get(video_id)
    if data is not None:
        _head_cache.move_to_end(video_id)
    return data


def store_head_cache(video_id: str, data: bytes) -> None:
    if not data:
        return
    clipped = data[:HEAD_CACHE_BYTES]
    _head_cache[video_id] = clipped
    _head_cache.move_to_end(video_id)
    while len(_head_cache) > HEAD_CACHE_MAX_ENTRIES:
        _head_cache.popitem(last=False)


def get_cached_audio_path(video_id: str) -> Optional[Path]:
    ensure_disk_cache_dir()
    path = AUDIO_DISK_CACHE_DIR / f"{video_id}.m4a"
    try:
        st = path.stat()
        if st.st_size > 0:
            os.utime(path, None)
            return path
    except OSError:
        return None
    return None


def _evict_disk_cache_lru() -> None:
    ensure_disk_cache_dir()
    now = time.time()
    entries: List[Tuple[float, int, Path]] = []
    total_size = 0

    for entry in AUDIO_DISK_CACHE_DIR.iterdir():
        try:
            st = entry.stat()
        except OSError:
            continue
        if entry.name.endswith(".tmp"):
            if now - st.st_mtime > 600:
                entry.unlink(missing_ok=True)
            continue
        if entry.suffix == ".m4a":
            entries.append((st.st_mtime, st.st_size, entry))
            total_size += st.st_size

    if total_size <= AUDIO_DISK_CACHE_MAX_BYTES:
        return

    # Evict oldest mtime first
    entries.sort(key=lambda item: item[0])
    for _, size, path in entries:
        if total_size <= AUDIO_DISK_CACHE_MAX_BYTES:
            break
        try:
            path.unlink(missing_ok=True)
            total_size -= size
        except OSError:
            pass


_FFMPEG_BIN = (
    shutil.which("ffmpeg")
    or ("/opt/homebrew/bin/ffmpeg" if os.path.exists("/opt/homebrew/bin/ffmpeg") else None)
    or ("/usr/local/bin/ffmpeg" if os.path.exists("/usr/local/bin/ffmpeg") else None)
)


async def _remux_faststart_m4a(src_path: Path, dst_path: Path) -> bool:
    """Converts YouTube fragmented DASH MP4 into progressive Apple M4A (+faststart)."""
    if not _FFMPEG_BIN:
        return False
    try:
        proc = await asyncio.create_subprocess_exec(
            _FFMPEG_BIN,
            "-y",
            "-v",
            "error",
            "-i",
            str(src_path),
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "ipod",
            str(dst_path),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=15.0)
        if proc.returncode == 0 and dst_path.exists() and dst_path.stat().st_size > 0:
            return True
        if stderr:
            logger.warning("ffmpeg remux failed (%s): %s", proc.returncode, stderr.decode(errors="ignore").strip())
        return False
    except Exception as exc:
        logger.warning("ffmpeg remux error: %s", exc)
        return False


def _read_file_head(path: Path) -> bytes:
    with open(path, "rb") as fp:
        return fp.read(HEAD_CACHE_BYTES)


async def _download_full_track_to_disk(video_id: str, client: httpx.AsyncClient) -> None:
    ensure_disk_cache_dir()
    final_path = AUDIO_DISK_CACHE_DIR / f"{video_id}.m4a"
    if final_path.exists() and final_path.stat().st_size > 0:
        return

    tmp_raw = AUDIO_DISK_CACHE_DIR / f"{video_id}.{os.getpid()}.raw.tmp"
    tmp_m4a = AUDIO_DISK_CACHE_DIR / f"{video_id}.{os.getpid()}.faststart.tmp"
    try:
        info = await resolve_audio_info_async(video_id, force_refresh=False, http_client=client)
        expected_size = info.get("filesize")
        if expected_size and int(expected_size) > MAX_DISK_CACHE_FILE_BYTES:
            return

        for attempt in range(2):
            headers = dict(info.get("http_headers") or {})
            if expected_size and int(expected_size) > 0:
                headers["Range"] = f"bytes=0-{int(expected_size) - 1}"
            else:
                headers["Range"] = "bytes=0-"
            bytes_written = 0

            async with client.stream("GET", info["stream_url"], headers=headers) as resp:
                if resp.status_code in (403, 410) and attempt == 0:
                    invalidate_audio_cache(video_id)
                    info = await resolve_audio_info_async(video_id, force_refresh=True, http_client=client)
                    expected_size = info.get("filesize")
                    continue

                if resp.status_code >= 400:
                    logger.warning("Disk prefetch HTTP %s for video_id=%s", resp.status_code, video_id)
                    return

                content_range_hdr = resp.headers.get("Content-Range")
                if not expected_size and content_range_hdr and "/" in content_range_hdr:
                    total_part = content_range_hdr.rsplit("/", 1)[-1].strip()
                    if total_part.isdigit():
                        expected_size = int(total_part)
                content_length_hdr = resp.headers.get("Content-Length")
                if not expected_size and content_length_hdr and content_length_hdr.isdigit():
                    expected_size = int(content_length_hdr)

                with open(tmp_raw, "wb") as fp:
                    async for chunk in resp.aiter_bytes(chunk_size=65536):
                        if not chunk:
                            continue
                        fp.write(chunk)
                        bytes_written += len(chunk)

            if bytes_written <= 0:
                return
            if expected_size and bytes_written != int(expected_size):
                logger.warning(
                    "Incomplete disk prefetch for video_id=%s (%s != %s)",
                    video_id,
                    bytes_written,
                    expected_size,
                )
                return

            remuxed = await _remux_faststart_m4a(tmp_raw, tmp_m4a)
            if remuxed:
                final_size = tmp_m4a.stat().st_size
                update_cached_filesize(video_id, final_size)
                head_bytes = await asyncio.to_thread(_read_file_head, tmp_m4a)
                store_head_cache(video_id, head_bytes)
                os.replace(tmp_m4a, final_path)
            else:
                update_cached_filesize(video_id, bytes_written)
                head_bytes = await asyncio.to_thread(_read_file_head, tmp_raw)
                store_head_cache(video_id, head_bytes)
                os.replace(tmp_raw, final_path)

            await asyncio.to_thread(_evict_disk_cache_lru)
            return
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.debug("Background disk cache failed for video_id=%s: %s", video_id, exc)
    finally:
        if tmp_raw.exists():
            tmp_raw.unlink(missing_ok=True)
        if tmp_m4a.exists():
            tmp_m4a.unlink(missing_ok=True)


def schedule_disk_cache_download(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
) -> Optional[asyncio.Task]:
    """Starts deduplicated background full-track download + faststart M4A remux."""
    if get_cached_audio_path(video_id) is not None:
        return None
    existing = _disk_downloads.get(video_id)
    if existing is not None and not existing.done():
        return existing

    client = http_client or _get_fallback_http_client()

    async def _runner() -> None:
        try:
            await _download_full_track_to_disk(video_id, client)
        finally:
            if _disk_downloads.get(video_id) is task:
                _disk_downloads.pop(video_id, None)

    task = asyncio.create_task(_runner())
    _disk_downloads[video_id] = task
    return task


async def ensure_disk_cached_audio(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
    timeout: float = 12.0,
) -> Optional[Path]:
    """Waits briefly (~0.35s for typical M4A) for progressive +faststart M4A disk cache."""
    cached = get_cached_audio_path(video_id)
    if cached is not None:
        return cached
    task = schedule_disk_cache_download(video_id, http_client=http_client)
    if task is not None:
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        except Exception:
            pass
    return get_cached_audio_path(video_id)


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


def _purge_unremuxed_dash_cache() -> None:
    if not _FFMPEG_BIN:
        return
    for entry in AUDIO_DISK_CACHE_DIR.iterdir():
        if entry.suffix == ".m4a":
            try:
                with open(entry, "rb") as fp:
                    hdr = fp.read(12)
                if len(hdr) >= 12 and hdr[4:12] == b"ftypdash":
                    entry.unlink(missing_ok=True)
            except OSError:
                pass


async def warm_innertube_visitor_data(http_client: Optional[httpx.AsyncClient] = None) -> None:
    ensure_disk_cache_dir()
    await asyncio.to_thread(_purge_unremuxed_dash_cache)
    client = http_client or _get_fallback_http_client()
    await _get_visitor_data(client, force_refresh=False)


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


def _store_cache(video_id: str, payload: dict) -> None:
    expiry = _compute_cache_expiry(payload["stream_url"])
    _stream_cache[video_id] = (payload, expiry)


def update_cached_filesize(video_id: str, filesize: int) -> None:
    if filesize <= 0:
        return
    cached = _stream_cache.get(video_id)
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

def _select_direct_m4a_format(adaptive_formats: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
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

    for preferred_itag in (140, 139, 141):
        for fmt in direct_m4a:
            if fmt.get("itag") == preferred_itag:
                return fmt

    direct_m4a.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=True)
    return direct_m4a[0]


async def _fetch_innertube_profile(
    video_id: str,
    profile: Dict[str, Any],
    client: httpx.AsyncClient,
    visitor_data: Optional[str] = None,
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
    selected = _select_direct_m4a_format(adaptive)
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
        "resolver": f"innertube:{profile['name'].lower()}",
        "cached": False,
    }


async def resolve_via_innertube_fast(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
) -> Optional[dict]:
    """Fast-path resolver (~0.2-0.4s) hitting YouTube InnerTube player directly."""
    client = http_client or _get_fallback_http_client()
    visitor_data = await _get_visitor_data(client)
    results = await asyncio.gather(
        *[_fetch_innertube_profile(video_id, prof, client, visitor_data=visitor_data) for prof in _INNERTUBE_PROFILES],
        return_exceptions=True,
    )
    for item in results:
        if isinstance(item, dict) and item.get("stream_url"):
            return item
    return None


def _get_ydl(strategy_key: str, clients: Optional[List[str]]) -> yt_dlp.YoutubeDL:
    instances = getattr(_thread_local, "ydl_instances", None)
    if instances is None:
        instances = {}
        _thread_local.ydl_instances = instances
    if strategy_key not in instances:
        ydl_opts: Dict[str, Any] = {
            "format": SAFARI_IOS_FORMAT,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "skip_download": True,
            "ignore_no_formats_error": True,
            "extract_flat": False,
            "cachedir": YTDLP_CACHE_DIR,
            "socket_timeout": 6,
        }
        if clients is not None:
            ydl_opts["extractor_args"] = {"youtube": {"player_client": clients}}
        instances[strategy_key] = yt_dlp.YoutubeDL(ydl_opts)
    return instances[strategy_key]


def _extract_with_client(video_id: str, clients: Optional[List[str]]) -> Dict[str, Any]:
    strategy_key = ",".join(clients) if clients else "default"
    url = f"https://www.youtube.com/watch?v={video_id}"

    ydl = _get_ydl(strategy_key, clients)
    info = ydl.extract_info(url, download=False)

    if not info:
        raise ValueError("Empty extractor response")

    stream_url = info.get("url")
    selected_info: Dict[str, Any] = info

    if not stream_url or ".m3u8" in stream_url:
        formats = info.get("formats") or []
        for fmt in formats:
            f_ext = str(fmt.get("ext") or "").lower()
            f_proto = str(fmt.get("protocol") or "").lower()
            f_url = fmt.get("url") or ""
            if f_ext in ("m4a", "mp4") and f_proto in ("https", "http") and f_url and ".m3u8" not in f_url:
                if str(fmt.get("format_id")) in ("140", "139", "141", "18"):
                    stream_url = f_url
                    selected_info = fmt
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
        "resolver": f"ytdlp:{strategy_key}",
        "cached": False,
    }


def _resolve_blocking(video_id: str) -> dict:
    last_error: Optional[Exception] = None
    payload: Optional[Dict[str, Any]] = None

    for clients in _CLIENT_STRATEGIES:
        try:
            payload = _extract_with_client(video_id, clients)
            break
        except Exception as exc:
            last_error = exc
            logger.warning(
                "yt-dlp strategy %s failed for video_id=%s: %s",
                clients or ["default"],
                video_id,
                exc,
            )

    if payload is None:
        logger.error("All yt-dlp strategies failed for video_id=%s: %s", video_id, last_error)
        raise RuntimeError(f"yt-dlp failed for {video_id}: {last_error}")

    _store_cache(video_id, payload)
    return payload


async def resolve_audio_info_async(
    video_id: str,
    force_refresh: bool = False,
    http_client: Optional[httpx.AsyncClient] = None,
) -> dict:
    """Non-blocking, deduplicated audio stream resolver (InnerTube fast-path -> yt-dlp fallback)."""
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(video_id)
        if cached and cached[1] > now:
            return {**cached[0], "cached": True}

    if force_refresh:
        _stream_cache.pop(video_id, None)

    existing_future = _in_flight.get(video_id)
    if existing_future is not None and not existing_future.done() and not force_refresh:
        result = await existing_future
        return {**result, "cached": True}

    loop = asyncio.get_running_loop()
    future: asyncio.Future = loop.create_future()
    _in_flight[video_id] = future

    try:
        # Priority 1: Fast InnerTube direct M4A extraction (~0.2-0.4s) on initial resolve
        payload = None if force_refresh else await resolve_via_innertube_fast(video_id, http_client=http_client)
        if payload is not None:
            _store_cache(video_id, payload)
        else:
            # Priority 2: Blocking yt-dlp run off the event loop via thread pool
            payload = await asyncio.to_thread(_resolve_blocking, video_id)

        if not future.done():
            future.set_result(payload)
        return payload
    except Exception as exc:
        if not future.done():
            future.set_exception(exc)
        raise
    finally:
        if _in_flight.get(video_id) is future:
            _in_flight.pop(video_id, None)


def resolve_audio_info(video_id: str, force_refresh: bool = False) -> dict:
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(video_id)
        if cached and cached[1] > now:
            return {**cached[0], "cached": True}
    return _resolve_blocking(video_id)


def invalidate_audio_cache(video_id: str) -> None:
    _stream_cache.pop(video_id, None)
    _head_cache.pop(video_id, None)


def clear_all_caches() -> None:
    _stream_cache.clear()
    _head_cache.clear()
    ensure_disk_cache_dir()
    for entry in AUDIO_DISK_CACHE_DIR.iterdir():
        try:
            entry.unlink(missing_ok=True)
        except OSError:
            pass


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
