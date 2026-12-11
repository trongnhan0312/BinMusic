import asyncio
import logging
import time
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

import httpx

logger = logging.getLogger("binmusic.innertube")

INNERTUBE_PLAYER_URL = "https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false"
INNERTUBE_VISITOR_URL = "https://youtubei.googleapis.com/youtubei/v1/visitor_id?prettyPrint=false"
INNERTUBE_TIMEOUT_SECONDS = 3.5
CORS_PROBE_TIMEOUT_SECONDS = 1.2

_INNERTUBE_PROFILES: List[Dict[str, Any]] = [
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
            "originalUrl": "https://www.youtube.com/",
        },
    },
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
            "originalUrl": "https://www.youtube.com/",
        },
    },
]

_shared_client: Optional[httpx.AsyncClient] = None
_cached_visitor_data: Optional[str] = None
_visitor_data_expiry: float = 0.0
_visitor_lock = asyncio.Lock()


def set_innertube_http_client(client: Optional[httpx.AsyncClient]) -> None:
    global _shared_client
    _shared_client = client


def _get_http_client() -> httpx.AsyncClient:
    global _shared_client
    if _shared_client is None or _shared_client.is_closed:
        _shared_client = httpx.AsyncClient(
            http2=True,
            timeout=httpx.Timeout(connect=1.5, read=INNERTUBE_TIMEOUT_SECONDS, write=2.0, pool=2.0),
            follow_redirects=True,
            limits=httpx.Limits(max_keepalive_connections=30, max_connections=60, keepalive_expiry=60.0),
        )
    return _shared_client


def _normalize_quality(quality: Optional[str]) -> str:
    return "saver" if str(quality or "").strip().lower() == "saver" else "high"


def _parse_clen_from_url(stream_url: str) -> Optional[int]:
    qs = parse_qs(urlparse(stream_url).query)
    if "clen" in qs and qs["clen"]:
        try:
            val = int(qs["clen"][0])
            return val if val > 0 else None
        except ValueError:
            return None
    return None


async def get_visitor_data(
    client: Optional[httpx.AsyncClient] = None,
    force_refresh: bool = False,
) -> Optional[str]:
    global _cached_visitor_data, _visitor_data_expiry
    now = time.time()
    if not force_refresh and _cached_visitor_data and _visitor_data_expiry > now:
        return _cached_visitor_data

    http = client or _get_http_client()
    async with _visitor_lock:
        now = time.time()
        if not force_refresh and _cached_visitor_data and _visitor_data_expiry > now:
            return _cached_visitor_data
        try:
            resp = await http.post(
                INNERTUBE_VISITOR_URL,
                json={"context": {"client": _INNERTUBE_PROFILES[0]["client"]}},
                headers={"Content-Type": "application/json"},
                timeout=INNERTUBE_TIMEOUT_SECONDS,
            )
            if resp.status_code == 200:
                vdata = (resp.json().get("responseContext") or {}).get("visitorData")
                if isinstance(vdata, str) and vdata:
                    _cached_visitor_data = vdata
                    _visitor_data_expiry = time.time() + 30 * 60
                    return vdata
        except Exception as exc:
            logger.debug("InnerTube visitor_id fetch failed: %s", exc)
    return _cached_visitor_data


def _select_best_audio_format(
    adaptive_formats: List[Dict[str, Any]],
    quality: str = "high",
) -> Optional[Dict[str, Any]]:
    """
    Prioritizes audio/mp4 (m4a, itag 140/139/141) for zero-error iOS Safari decoding,
    falling back to audio/webm (opus, itag 251/250/249) if no M4A stream is available.
    """
    q = _normalize_quality(quality)
    m4a_formats: List[Dict[str, Any]] = []
    opus_formats: List[Dict[str, Any]] = []

    for fmt in adaptive_formats:
        if not isinstance(fmt, dict):
            continue
        url = fmt.get("url")
        if not url or fmt.get("signatureCipher") or fmt.get("cipher") or ".m3u8" in str(url):
            continue
        mime = str(fmt.get("mimeType") or "").lower()
        itag = fmt.get("itag")
        if itag in (140, 139, 141) or mime.startswith("audio/mp4"):
            m4a_formats.append(fmt)
        elif itag in (251, 250, 249) or mime.startswith("audio/webm"):
            opus_formats.append(fmt)

    if m4a_formats:
        preferred = (139, 140, 141) if q == "saver" else (140, 139, 141)
        for target_itag in preferred:
            for fmt in m4a_formats:
                if fmt.get("itag") == target_itag:
                    return fmt
        m4a_formats.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=(q != "saver"))
        return m4a_formats[0]

    if opus_formats:
        preferred = (249, 250, 251) if q == "saver" else (251, 250, 249)
        for target_itag in preferred:
            for fmt in opus_formats:
                if fmt.get("itag") == target_itag:
                    return fmt
        opus_formats.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=(q != "saver"))
        return opus_formats[0]

    return None


async def _fetch_profile(
    video_id: str,
    profile: Dict[str, Any],
    client: httpx.AsyncClient,
    visitor_data: Optional[str],
    quality: str,
) -> Optional[dict]:
    client_ctx = dict(profile["client"])
    if visitor_data:
        client_ctx["visitorData"] = visitor_data
    body = {
        "videoId": video_id,
        "contentCheckOk": True,
        "racyCheckOk": True,
        "context": {"client": client_ctx},
    }
    headers = {
        "User-Agent": profile["user_agent"],
        "Content-Type": "application/json",
        "Origin": "https://www.youtube.com",
        "Referer": "https://www.youtube.com/",
        "X-YouTube-Client-Name": profile["client_id"],
        "X-YouTube-Client-Version": profile["version"],
    }
    if visitor_data:
        headers["X-Goog-Visitor-Id"] = visitor_data

    try:
        resp = await client.post(
            f"{INNERTUBE_PLAYER_URL}&origin=https://www.youtube.com",
            json=body,
            headers=headers,
            timeout=INNERTUBE_TIMEOUT_SECONDS,
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception as exc:
        logger.debug("InnerTube %s failed for %s: %s", profile["name"], video_id, exc)
        return None

    playability = data.get("playabilityStatus") or {}
    if playability.get("status") not in (None, "OK"):
        return None

    streaming = data.get("streamingData") or {}
    adaptive = streaming.get("adaptiveFormats") or []
    selected = _select_best_audio_format(adaptive, quality=quality)
    if not selected:
        return None

    stream_url = str(selected["url"])
    raw_mime = str(selected.get("mimeType") or "audio/mp4").split(";")[0].strip().lower()
    content_type = raw_mime if raw_mime.startswith("audio/") else "audio/mp4"
    ext = "webm" if "webm" in content_type else "m4a"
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
        "content_type": content_type,
        "mimeType": content_type,
        "filesize": filesize,
        "duration": duration,
        "title": video_details.get("title") or "",
        "channelName": video_details.get("author") or "YouTube",
        "thumbnailURL": thumb_url,
        "ext": ext,
        "itag": selected.get("itag"),
        "quality": _normalize_quality(quality),
        "cors_ok": False,
        "resolver": f"innertube:{profile['name'].lower()}",
        "cached": False,
    }


async def check_stream_cors_ok(
    stream_url: str,
    client: Optional[httpx.AsyncClient] = None,
    user_agent: Optional[str] = None,
) -> bool:
    """
    Fast non-blocking default: googlevideo.com mobile-client URLs do not emit
    Access-Control-Allow-Origin for third-party web origins, so skipping the
    blocking HEAD round-trip shaves 300-1200ms off every stream resolution.
    """
    return False


async def resolve_via_innertube(
    video_id: str,
    http_client: Optional[httpx.AsyncClient] = None,
    quality: str = "high",
) -> Optional[dict]:
    """
    Fast-path direct audio stream extractor (~120-280ms) racing ANDROID_VR and IOS
    contexts in parallel with a strict 3.5s timeout.
    Prioritizes audio/mp4 (itag=140 AAC-LC) for Apple CoreAudio hardware decoding.
    """
    client = http_client or _get_http_client()
    visitor_data = await get_visitor_data(client)

    tasks = [
        asyncio.create_task(
            _fetch_profile(
                video_id=video_id,
                profile=profile,
                client=client,
                visitor_data=visitor_data,
                quality=quality,
            )
        )
        for profile in _INNERTUBE_PROFILES
    ]
    pending = set(tasks)
    fallback = None
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for finished in done:
                try:
                    result = finished.result()
                except Exception:
                    result = None
                if result is not None:
                    if result["content_type"] == "audio/mp4":
                        return result
                    fallback = result
    finally:
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
    return fallback
