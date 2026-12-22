import asyncio
import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
from uuid import uuid4
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Deque, Dict, List, Literal, Optional, Tuple
from urllib.parse import urlsplit

import httpx
from anyio import CancelScope
from dotenv import load_dotenv
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.background import BackgroundTask

_ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(_ROOT_DIR / "backend" / ".env")
load_dotenv(_ROOT_DIR / ".env")

try:
    from backend.services.cache_store import TTLCache, persistent_cache
    from backend.services.licensing import (
        get_admin_access_token,
        licensing_store,
        normalize_email,
        sanitize_device_id,
        verify_webhook_auth,
    )
    from backend.services.streamer import (
        HEAD_CACHE_BYTES,
        LONG_STREAM_CHUNK_BYTES,
        MAX_CONCURRENT_STREAMS,
        PREWARM_HEAD_BYTES,
        acquire_stream_slot,
        clear_all_caches,
        get_active_stream_count,
        get_cached_audio_path,
        get_cached_stream_count,
        get_head_cache,
        get_head_cache_entry,
        get_yt_dlp_version,
        invalidate_audio_cache,
        is_long_track,
        make_cache_key,
        normalize_quality,
        prewarm_tracks_batch_async,
        resolve_audio_info_async,
        schedule_disk_cache_download,
        set_shared_http_client,
        store_head_cache,
        update_cached_filesize,
        warm_innertube_visitor_data,
    )
    from backend.services.collections import (
        fetch_featured_collection_detail,
        fetch_featured_collections,
        set_collections_http_client,
    )
    from backend.youtube_service import (
        clear_all_caches as clear_youtube_caches,
        clear_home_cache,
        fetch_collection_detail,
        fetch_home_collections,
        fetch_home_page,
        fetch_initial_home,
        fetch_lyrics,
        fetch_radio_tracks,
        fetch_up_next,
        fetch_remote_playlist_tracks,
        fetch_search_suggestions,
        fetch_sponsorblock_segments,
        normalize_cookie_header,
        poll_youtube_device_login,
        refresh_youtube_oauth_token,
        resolve_external_track_to_youtube,
        search_youtube,
        set_yt_shared_http_client,
        start_youtube_device_login,
        validate_video_id,
        verify_youtube_auth_status,
    )
except ImportError:
    from services.cache_store import TTLCache, persistent_cache
    from services.licensing import (
        get_admin_access_token,
        licensing_store,
        normalize_email,
        sanitize_device_id,
        verify_webhook_auth,
    )
    from services.streamer import (
        HEAD_CACHE_BYTES,
        LONG_STREAM_CHUNK_BYTES,
        MAX_CONCURRENT_STREAMS,
        PREWARM_HEAD_BYTES,
        acquire_stream_slot,
        clear_all_caches,
        get_active_stream_count,
        get_cached_audio_path,
        get_cached_stream_count,
        get_head_cache,
        get_head_cache_entry,
        get_yt_dlp_version,
        invalidate_audio_cache,
        is_long_track,
        make_cache_key,
        normalize_quality,
        prewarm_tracks_batch_async,
        resolve_audio_info_async,
        schedule_disk_cache_download,
        set_shared_http_client,
        store_head_cache,
        update_cached_filesize,
        warm_innertube_visitor_data,
    )
    from services.collections import (
        fetch_featured_collection_detail,
        fetch_featured_collections,
        set_collections_http_client,
    )
    from youtube_service import (
        clear_all_caches as clear_youtube_caches,
        clear_home_cache,
        fetch_collection_detail,
        fetch_home_collections,
        fetch_home_page,
        fetch_initial_home,
        fetch_lyrics,
        fetch_radio_tracks,
        fetch_up_next,
        fetch_remote_playlist_tracks,
        fetch_search_suggestions,
        fetch_sponsorblock_segments,
        normalize_cookie_header,
        poll_youtube_device_login,
        refresh_youtube_oauth_token,
        resolve_external_track_to_youtube,
        search_youtube,
        set_yt_shared_http_client,
        start_youtube_device_login,
        validate_video_id,
        verify_youtube_auth_status,
    )

try:
    from backend.services import dj_analyzer, google_oauth, mix_analyzer, stem_separator, youtube_diagnostics
except ImportError:
    from services import dj_analyzer, google_oauth, mix_analyzer, stem_separator, youtube_diagnostics


logger = logging.getLogger("binmusic.api")
if not logger.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("[%(asctime)s] %(levelname)s %(message)s"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)

stream_access_logger = logging.getLogger("binmusic.streamlog")
if not stream_access_logger.handlers:
    _stdout_handler = logging.StreamHandler(sys.stdout)
    _stdout_handler.setFormatter(logging.Formatter("[%(asctime)s] %(message)s"))
    stream_access_logger.addHandler(_stdout_handler)
stream_access_logger.setLevel(logging.INFO)
stream_access_logger.propagate = False

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")

_START_TIME = time.time()
_PROJECT_ROOT = Path(__file__).resolve().parent.parent


def _read_app_version_info() -> dict:
    try:
        data = json.loads((_PROJECT_ROOT / "frontend" / "public" / "version.json").read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("version"), str) and data["version"].strip():
            return data
    except (OSError, ValueError):
        pass
    return {"version": os.getenv("APP_VERSION", "").strip() or "1.1.1"}


def get_configured_passcode() -> str:
    return os.getenv("ACCESS_PASSCODE", "").strip()


_BLOCK_EXEMPT_PREFIXES = (
    "/license/status",
    "/device/heartbeat",
    "/device/offline",
    "/auth",
    "/admin",
    "/health",
    "/version",
)


async def verify_access(
    request: Request,
    x_access_passcode: Optional[str] = Header(None, alias="X-Access-Passcode"),
) -> None:
    expected = get_configured_passcode()
    if expected:
        provided = (x_access_passcode or request.query_params.get("passcode") or "").strip()
        if provided != expected:
            raise HTTPException(status_code=401, detail="Passcode required or invalid")

    norm_path = request.url.path[4:] if request.url.path.startswith("/api/") else request.url.path
    if not norm_path.startswith(_BLOCK_EXEMPT_PREFIXES):
        dev_id = sanitize_device_id(request.headers.get("x-device-id") or request.query_params.get("device_id"))
        if dev_id and licensing_store.is_device_blocked(dev_id):
            raise HTTPException(
                status_code=403,
                detail="Thiết bị này đã bị tạm khóa truy cập bởi quản trị viên.",
            )


class PasscodePayload(BaseModel):
    passcode: str


class PrefetchPayload(BaseModel):
    videoIDs: List[str] = []
    video_ids: List[str] = []
    quality: str = "high"


class DevicePollPayload(BaseModel):
    device_code: str


class OAuthRefreshPayload(BaseModel):
    refresh_token: str


class YouTubeCookiePayload(BaseModel):
    cookie: str


class LicenseActivatePayload(BaseModel):
    code: str
    device_id: Optional[str] = None


class DeviceHeartbeatPayload(BaseModel):
    device_id: Optional[str] = None
    device_model: Optional[str] = None
    device_hardware: Optional[str] = None
    is_playing: bool = False
    current_track: Optional[str] = None
    current_video_id: Optional[str] = None
    current_artist: Optional[str] = None
    current_thumbnail: Optional[str] = None
    current_duration: Optional[int] = None


class CreateOrderPayload(BaseModel):
    device_id: Optional[str] = None
    plan: str = "MONTHLY"
    user_email: Optional[str] = None


class AdminUpdateDevicePayload(BaseModel):
    device_name: Optional[str] = Field(None, max_length=120)
    plan: Optional[str] = None
    extend_days: Optional[int] = None
    is_blocked: Optional[bool] = None


class AdminCreateKeysPayload(BaseModel):
    plan_type: str = "MONTHLY_30D"
    quantity: int = 1
    max_devices: int = 1
    note: str = ""
    assigned_device_id: Optional[str] = None
    auto_activate: bool = False


async def verify_admin(
    request: Request,
    x_admin_token: Optional[str] = Header(None, alias="X-Admin-Token"),
    authorization: Optional[str] = Header(None, alias="Authorization"),
) -> None:
    expected = get_admin_access_token()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="ADMIN_ACCESS_TOKEN chưa được cấu hình trên máy chủ.",
        )
    provided = (x_admin_token or "").strip()
    if not provided and authorization:
        auth = authorization.strip()
        if auth.lower().startswith("bearer "):
            provided = auth[7:].strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Admin token không hợp lệ.")


@asynccontextmanager
async def lifespan(application: FastAPI):
    licensing_store.init_db()
    await asyncio.to_thread(dj_analyzer.init_db)
    await asyncio.to_thread(mix_analyzer.init_db)
    stem_separator.start_background_tasks()
    http_client = httpx.AsyncClient(
        http2=True,
        timeout=httpx.Timeout(5.0, connect=2.0),
        follow_redirects=True,
        event_hooks={"response": [youtube_diagnostics.log_youtube_rejection]},
        limits=httpx.Limits(
            max_keepalive_connections=40,
            max_connections=80,
            keepalive_expiry=60.0,
        ),
    )
    application.state.http_client = http_client
    set_shared_http_client(http_client)
    set_yt_shared_http_client(http_client)
    set_collections_http_client(http_client)
    warmup_task = asyncio.create_task(warm_innertube_visitor_data(http_client))

    async def _periodic_activity_flush() -> None:
        while True:
            try:
                await asyncio.sleep(60.0)
                await asyncio.to_thread(licensing_store.flush_pending_activity_sync)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("Periodic activity flush failed: %s", exc)

    flush_task = asyncio.create_task(_periodic_activity_flush())

    async def _periodic_sqlite_cleanup() -> None:
        while True:
            try:
                await asyncio.sleep(6 * 3600.0)
                await asyncio.to_thread(persistent_cache.cleanup_expired)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("Periodic SQLite cleanup failed: %s", exc)

    cleanup_task = asyncio.create_task(_periodic_sqlite_cleanup())
    try:
        yield
    finally:
        await dj_analyzer.shutdown()
        await mix_analyzer.shutdown()
        await stem_separator.shutdown()
        for task in (warmup_task, flush_task, cleanup_task):
            task.cancel()
        for t in (warmup_task, flush_task, cleanup_task):
            try:
                await t
            except asyncio.CancelledError:
                pass
        try:
            await asyncio.to_thread(licensing_store.flush_pending_activity_sync)
        except Exception:
            pass
        set_shared_http_client(None)
        set_yt_shared_http_client(None)
        set_collections_http_client(None)
        await http_client.aclose()


class SmartGZipMiddleware:
    """Applies GZip compression only to JSON/text/JS/CSS responses, strictly bypassing binary audio & cover streams."""

    def __init__(self, app, minimum_size: int = 500) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") == "http":
            path = str(scope.get("path") or "")
            if path.startswith(("/api/stream", "/stream", "/api/cover", "/cover", "/ads/")):
                await self.app(scope, receive, send)
                return
        await self.gzip(scope, receive, send)


app = FastAPI(title="BinMusic Self-Host Server", version="2.4.1", lifespan=lifespan)

app.add_middleware(SmartGZipMiddleware, minimum_size=500)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Lightweight Per-Device / Per-IP Rate Limiter (protects Mac mini from floods)
# ---------------------------------------------------------------------------

RATE_LIMIT_MAX_REQUESTS = max(20, int(os.getenv("RATE_LIMIT_PER_MINUTE", "120")))
SEARCH_RATE_LIMIT_MAX_REQUESTS = max(20, int(os.getenv("SEARCH_RATE_LIMIT_PER_MINUTE", "120")))
BILLING_RATE_LIMIT_MAX_REQUESTS = max(5, int(os.getenv("BILLING_RATE_LIMIT_PER_MINUTE", "15")))
RATE_LIMIT_WINDOW_SECONDS = 60.0

_EXEMPT_RATE_LIMIT_PREFIXES = (
    "/device/heartbeat",
    "/device/offline",
    "/admin",
    "/cover",
    "/health",
    "/version",
    "/sponsorblock",
)
_STRICT_RATE_LIMITED_PREFIXES = (
    "/license/activate",
    "/billing",
)
_SEARCH_RATE_LIMITED_PREFIXES = (
    "/search",
    "/suggest",
)
_STREAM_PLAY_RATE_LIMITED_PREFIXES = (
    "/stream/audio",
    "/stream/play",
    "/stream/prewarm",
)
_STREAM_RATE_LIMITED_PREFIXES = (
    "/audio",
    "/stream",
    "/prefetch",
    "/lyrics",
    "/radio",
    "/playlist",
    "/home",
    "/recommendations",
)
_search_rate_limit_buckets: Dict[str, Deque[float]] = {}
_stream_play_rate_limit_buckets: Dict[str, Deque[float]] = {}
_stream_rate_limit_buckets: Dict[str, Deque[float]] = {}
_strict_rate_limit_buckets: Dict[str, Deque[float]] = {}
_rate_limit_last_gc = time.monotonic()


def _extract_client_ip(request: Request) -> str:
    cf_ip = request.headers.get("cf-connecting-ip")
    if cf_ip and cf_ip.strip():
        return cf_ip.strip()
    xff = request.headers.get("x-forwarded-for")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _extract_rate_limit_key(request: Request) -> str:
    """Identifies client by X-Device-Id first, then CF-Connecting-IP -> X-Forwarded-For -> client.host."""
    dev_id = sanitize_device_id(request.headers.get("x-device-id"))
    if dev_id:
        return f"dev:{dev_id}"
    return f"ip:{_extract_client_ip(request)}"


def _normalize_api_path(path: str) -> str:
    return path[4:] if path.startswith("/api/") else path


_client_log_rate_limit_buckets: Dict[str, Deque[float]] = {}


def _classify_rate_limit(path: str) -> Optional[Tuple[int, Dict[str, Deque[float]]]]:
    normalized = _normalize_api_path(path)
    if normalized == "/api" or normalized.startswith(_EXEMPT_RATE_LIMIT_PREFIXES):
        return None
    if normalized == "/debug/client-log":
        return (60, _client_log_rate_limit_buckets)
    if normalized.startswith(_STRICT_RATE_LIMITED_PREFIXES):
        return (BILLING_RATE_LIMIT_MAX_REQUESTS, _strict_rate_limit_buckets)
    if normalized.startswith(_SEARCH_RATE_LIMITED_PREFIXES):
        return (SEARCH_RATE_LIMIT_MAX_REQUESTS, _search_rate_limit_buckets)
    if normalized.startswith(_STREAM_PLAY_RATE_LIMITED_PREFIXES):
        # iOS AVFoundation fires multiple HTTP 206 Range requests per track + rapid skips/scrubbing
        return (max(600, RATE_LIMIT_MAX_REQUESTS * 5), _stream_play_rate_limit_buckets)
    if normalized.startswith(_STREAM_RATE_LIMITED_PREFIXES):
        return (RATE_LIMIT_MAX_REQUESTS, _stream_rate_limit_buckets)
    return None


@app.middleware("http")
async def cache_control_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    if "cache-control" in response.headers:
        return response
    raw_path = request.url.path
    norm = _normalize_api_path(raw_path)

    if raw_path.startswith("/assets/") or (raw_path.startswith("/ads/") and raw_path.endswith(".mp3")):
        if request.method == "GET" and response.status_code < 400:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response

    if norm.startswith(("/license", "/admin", "/billing", "/device")):
        response.headers["Cache-Control"] = "no-store"
    elif request.method == "GET" and response.status_code < 400:
        if norm.startswith("/lyrics"):
            response.headers["Cache-Control"] = (
                "public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400"
            )
        elif norm.startswith(("/radio", "/sponsorblock")):
            response.headers["Cache-Control"] = (
                "public, max-age=1800, s-maxage=86400, stale-while-revalidate=86400"
            )
        elif norm.startswith("/cover"):
            response.headers["Cache-Control"] = "public, max-age=604800, immutable"
        elif norm.startswith(("/home", "/trending", "/recommendations", "/collections")):
            is_explicit_refresh = request.query_params.get("refresh", "").lower() in ("1", "true")
            has_user_auth = bool(
                request.headers.get("authorization")
                or request.headers.get("x-youtube-oauth")
                or request.headers.get("x-device-id")
            )
            if norm.startswith("/home/collections") and not is_explicit_refresh:
                response.headers["Cache-Control"] = (
                    "public, max-age=300, s-maxage=3600, stale-while-revalidate=3600"
                )
            elif has_user_auth and norm.startswith(("/home", "/recommendations")):
                response.headers["Cache-Control"] = "private, no-store"
            elif is_explicit_refresh:
                response.headers["Cache-Control"] = "no-store"
            elif has_user_auth:
                response.headers["Cache-Control"] = "private, max-age=60"
            else:
                response.headers["Cache-Control"] = (
                    "public, max-age=300, s-maxage=1800, stale-while-revalidate=3600"
                )
    return response


@app.middleware("http")
async def ip_rate_limit_middleware(request: Request, call_next):
    global _rate_limit_last_gc
    if request.method in ("OPTIONS", "HEAD"):
        return await call_next(request)

    classification = _classify_rate_limit(request.url.path)
    if classification is None:
        return await call_next(request)

    limit, buckets = classification
    now = time.monotonic()
    cutoff = now - RATE_LIMIT_WINDOW_SECONDS
    rate_key = _extract_rate_limit_key(request)

    bucket = buckets.get(rate_key)
    if bucket is None:
        bucket = deque()
        buckets[rate_key] = bucket

    while bucket and bucket[0] <= cutoff:
        bucket.popleft()

    if len(bucket) >= limit:
        retry_after = max(1, int(RATE_LIMIT_WINDOW_SECONDS - (now - bucket[0])))
        return JSONResponse(
            status_code=429,
            content={"detail": f"Quá nhiều yêu cầu ({limit}/phút). Vui lòng thử lại sau {retry_after}s."},
            headers={"Retry-After": str(retry_after)},
        )

    bucket.append(now)

    # Periodic GC so stale keys never leak memory
    if (
        now - _rate_limit_last_gc > 120.0
        and (
            len(_search_rate_limit_buckets)
            + len(_stream_rate_limit_buckets)
            + len(_strict_rate_limit_buckets)
            + len(_client_log_rate_limit_buckets)
        )
        > 256
    ):
        _rate_limit_last_gc = now
        for mp in (_search_rate_limit_buckets, _stream_rate_limit_buckets, _strict_rate_limit_buckets, _client_log_rate_limit_buckets):
            stale_keys = [k for k, dq in mp.items() if not dq or dq[-1] <= cutoff]
            for k in stale_keys:
                mp.pop(k, None)

    response = await call_next(request)
    # Refund token if served directly from RAM/SQLite cache
    if response.headers.get("x-cache", "").upper() == "HIT" and bucket:
        try:
            bucket.pop()
        except IndexError:
            pass
    return response

public_router = APIRouter()
protected_router = APIRouter(dependencies=[Depends(verify_access)])
admin_router = APIRouter(prefix="/admin", dependencies=[Depends(verify_admin)])


def _resolve_request_device_id(request: Request, fallback_id: Optional[str] = None) -> Optional[str]:
    return (
        sanitize_device_id(request.headers.get("x-device-id"))
        or sanitize_device_id(fallback_id)
        or sanitize_device_id(request.query_params.get("device_id"))
        or sanitize_device_id(request.cookies.get("binmusic_device_id"))
    )


def _resolve_request_device_model(request: Request, fallback_model: Optional[str] = None) -> str:
    raw = (fallback_model or request.headers.get("x-device-model") or "").strip()
    return raw[:180]


@public_router.api_route("/health", methods=["GET", "HEAD"])
def health() -> dict:
    return {
        "status": "ok",
        "service": "BinMusic",
        "yt_dlp_version": get_yt_dlp_version(),
        "uptime_seconds": round(time.time() - _START_TIME, 1),
        "cached_streams": get_cached_stream_count(),
        "active_streams": get_active_stream_count(),
        "max_concurrent_streams": MAX_CONCURRENT_STREAMS,
        "rate_limit_per_minute": RATE_LIMIT_MAX_REQUESTS,
        "persistent_cache": persistent_cache.get_stats(),
        "passcode_required": bool(get_configured_passcode()),
    }


@public_router.get("/version")
async def get_server_version() -> Response:
    return JSONResponse(
        content=_read_app_version_info(),
        headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
    )


@public_router.get("/auth/status")
def auth_status(
    request: Request,
    x_access_passcode: Optional[str] = Header(None, alias="X-Access-Passcode"),
) -> dict:
    expected = get_configured_passcode()
    if not expected:
        return {"passcodeRequired": False, "authorized": True}
    provided = (x_access_passcode or request.query_params.get("passcode") or "").strip()
    return {"passcodeRequired": True, "authorized": provided == expected}


@public_router.post("/auth/verify")
def auth_verify(payload: PasscodePayload) -> dict:
    expected = get_configured_passcode()
    if not expected:
        return {"ok": True}
    if payload.passcode.strip() != expected:
        raise HTTPException(status_code=401, detail="Mã truy cập không đúng.")
    return {"ok": True}


@protected_router.get("/auth/google")
def google_auth_start() -> Response:
    return google_oauth.start_google_login()


@protected_router.post("/auth/google")
def google_auth_start_url() -> Response:
    return google_oauth.start_google_login(return_url=True)


@public_router.get("/auth/google/callback")
async def google_auth_callback(
    request: Request, code: str = Query(""), state: str = Query("")
) -> Response:
    return await google_oauth.finish_google_login(
        request, licensing_store, code, state, sanitize_device_id(request.cookies.get("binmusic_device_id")),
    )


@protected_router.post("/auth/youtube/device/start")
async def youtube_device_start() -> dict:
    try:
        return await start_youtube_device_login()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Không thể tạo mã đăng nhập Google: {exc}") from exc


@protected_router.post("/auth/youtube/device/poll")
async def youtube_device_poll(request: Request, payload: DevicePollPayload) -> dict:
    try:
        res = await poll_youtube_device_login(payload.device_code)
        dev_id = _resolve_request_device_id(request)
        if dev_id and res.get("status") == "authorized" and res.get("access_token"):
            try:
                await asyncio.to_thread(
                    licensing_store.save_device_google_tokens_sync,
                    dev_id,
                    res.get("verifiedEmail"),
                    res.get("access_token"),
                    res.get("refresh_token"),
                    int(res.get("expires_in") or 3600),
                    True,
                )
            except Exception:
                pass
        return res
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi kiểm tra đăng nhập Google: {exc}") from exc


@protected_router.post("/auth/youtube/refresh")
async def youtube_oauth_refresh(payload: OAuthRefreshPayload) -> dict:
    try:
        return await refresh_youtube_oauth_token(payload.refresh_token)
    except Exception as exc:
        msg = str(exc)
        if "invalid_grant" in msg.lower() or "400" in msg or "401" in msg:
            raise HTTPException(
                status_code=401,
                detail="Phiên đăng nhập Google đã hết hạn hoặc bị thu hồi. Vui lòng liên kết lại.",
            ) from exc
        raise HTTPException(status_code=503, detail=f"Lỗi làm mới phiên Google: {exc}") from exc


def _extract_bearer_or_oauth(
    authorization: Optional[str],
    x_youtube_oauth: Optional[str],
) -> Optional[str]:
    if x_youtube_oauth and x_youtube_oauth.strip():
        return x_youtube_oauth.strip()
    if authorization:
        auth = authorization.strip()
        if auth.lower().startswith("bearer "):
            tok = auth[7:].strip()
            if tok:
                return tok
    return None


@protected_router.get("/auth/youtube/status")
@protected_router.get("/auth/me")
async def youtube_auth_status(
    request: Request,
    response: Response,
    authorization: Optional[str] = Header(None, alias="Authorization"),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
    x_youtube_oauth: Optional[str] = Header(None, alias="X-YouTube-OAuth"),
    x_youtube_refresh: Optional[str] = Header(None, alias="X-YouTube-Refresh"),
) -> dict:
    response.headers["Cache-Control"] = "private, no-store"
    google_account = await google_oauth.get_google_session(request, licensing_store)
    if google_account:
        dev_id = _resolve_request_device_id(request)
        if dev_id:
            await licensing_store.get_entitlement_async(
                dev_id, user_agent=request.headers.get("user-agent", ""),
                device_model=_resolve_request_device_model(request), user_email=google_account["email"],
                device_hardware=request.headers.get("x-device-hardware", "")[:40],
            )
        return {
            "loggedIn": True, "authenticated": True, "email": google_account["email"],
            "accountEmail": google_account["email"], "accountName": google_account["name"],
            "accountAvatar": google_account["avatar"], "sessionSource": "google_web",
        }
    oauth_tok = _extract_bearer_or_oauth(authorization, x_youtube_oauth)
    result = await verify_youtube_auth_status(
        cookie_header=x_youtube_cookie,
        oauth_token=oauth_tok,
        refresh_token=x_youtube_refresh,
    )
    dev_id = _resolve_request_device_id(request)
    email = normalize_email(result.get("verifiedEmail"))
    if dev_id and result.get("loggedIn") and email:
        try:
            await asyncio.to_thread(
                licensing_store.save_device_google_tokens_sync,
                dev_id,
                str(email),
                result.get("newAccessToken") or oauth_tok,
                x_youtube_refresh,
                int(result.get("expiresIn") or 3600),
            )
            await licensing_store.get_entitlement_async(
                device_id=dev_id,
                user_agent=request.headers.get("user-agent") or "",
                device_model=_resolve_request_device_model(request),
                user_email=email, device_hardware=request.headers.get("x-device-hardware", "")[:40],
            )
        except Exception:
            pass
    return result


@protected_router.post("/auth/logout")
@protected_router.post("/auth/youtube/logout")
async def youtube_logout(
    request: Request,
    response: Response,
    authorization: Optional[str] = Header(None, alias="Authorization"),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
    x_youtube_oauth: Optional[str] = Header(None, alias="X-YouTube-OAuth"),
) -> dict:
    dev_id = _resolve_request_device_id(request)
    email = await _resolve_request_account_email(request)
    has_device_cookie = sanitize_device_id(request.cookies.get("binmusic_device_id")) == dev_id
    entitlement = await asyncio.to_thread(
        licensing_store.logout_device_sync, dev_id, email, has_device_cookie,
    ) if dev_id else None
    await google_oauth.end_google_session(request, response, licensing_store)
    oauth_tok = _extract_bearer_or_oauth(authorization, x_youtube_oauth)
    clear_home_cache(cookie_header=x_youtube_cookie, oauth_token=oauth_tok)
    return {
        "ok": True,
        "authenticated": False,
        "plan": entitlement["plan"] if entitlement else "FREE",
        "expiresAt": entitlement["expiresAt"] if entitlement else None,
        "features": entitlement["features"] if entitlement else {},
        "entitlement": entitlement,
    }


_RANGE_RE = re.compile(r"^bytes=(\d+)-(\d*)$")


def _parse_range_header(raw_range: Optional[str]) -> Tuple[bool, int, Optional[int]]:
    if not raw_range:
        return False, 0, None
    m = _RANGE_RE.match(raw_range.strip())
    if not m:
        return False, 0, None
    start = int(m.group(1))
    end = int(m.group(2)) if m.group(2) else None
    return True, start, end


def _build_stream_headers(
    video_id: str,
    content_type: str,
    content_length: Optional[int],
    content_range: Optional[str],
    duration: float = 0.0,
) -> dict:
    headers = {
        "Content-Type": content_type,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "ETag": f'"{video_id}"',
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type, Accept, Origin",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, X-Audio-Duration",
    }
    if duration:
        headers["X-Audio-Duration"] = str(duration)
    if content_range is not None:
        headers["Content-Range"] = content_range
    if content_length is not None:
        headers["Content-Length"] = str(content_length)
    return headers


def _log_stream(method: str, video_id: str, req_range: Optional[str], resp_range: Optional[str], source: str) -> None:
    stream_access_logger.info(
        "STREAM %s %s req_range=%s resp_range=%s source=%s",
        method,
        video_id,
        req_range or "none",
        resp_range or "full",
        source,
    )


@protected_router.get("/audio")
async def get_audio_stream(
    request: Request,
    v: str = Query(..., description="11-character YouTube video ID"),
    refresh: bool = Query(False),
    quality: str = Query("high"),
) -> dict:
    video_id = validate_video_id(v)
    if not video_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    dev_id = _resolve_request_device_id(request)
    if dev_id:
        is_blocked = await asyncio.to_thread(
            licensing_store.record_device_activity_sync,
            dev_id,
            request.headers.get("user-agent") or "",
            _resolve_request_device_model(request),
            True,
        )
        if is_blocked:
            raise HTTPException(status_code=403, detail="Thiết bị này đã bị tạm khóa truy cập.")
    q = normalize_quality(quality)
    try:
        return await resolve_audio_info_async(
            video_id,
            force_refresh=refresh,
            http_client=request.app.state.http_client,
            quality=q,
        )
    except ValueError as exc:
        logger.error("Audio resolve 404 for video_id=%s: %s", video_id, exc)
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.error("Audio resolve 502 for video_id=%s: %s", video_id, exc)
        raise HTTPException(status_code=502, detail=f"Stream extraction failed: {exc}") from exc


@protected_router.post("/prefetch")
async def prefetch_streams(request: Request, payload: PrefetchPayload) -> dict:
    """Warms direct stream URLs in RAM + SQLite cache in background (never writes audio files to disk)."""
    raw_list = payload.video_ids or payload.videoIDs
    valid_ids: List[str] = []
    for raw in raw_list[:3]:
        vid = validate_video_id(raw)
        if vid and vid not in valid_ids:
            valid_ids.append(vid)

    q = normalize_quality(payload.quality)
    http_client: httpx.AsyncClient = request.app.state.http_client
    for vid in valid_ids:
        schedule_disk_cache_download(vid, http_client=http_client, quality=q)
    return {"queued": valid_ids, "quality": q}


@protected_router.post("/stream/prefetch")
async def prefetch_stream_urls_batch(request: Request, payload: PrefetchPayload) -> dict:
    """
    Resolves up to 3 video_ids concurrently via asyncio.gather (with L1 RAM, L2 SQLite,
    and in-flight deduplication) and returns direct stream URLs so the client can cache
    them locally for instant 0ms track skips.
    """
    raw_list = payload.video_ids or payload.videoIDs
    valid_ids: List[str] = []
    for raw in raw_list[:3]:
        vid = validate_video_id(raw)
        if vid and vid not in valid_ids:
            valid_ids.append(vid)

    q = normalize_quality(payload.quality)
    if not valid_ids:
        return {"streams": {}, "urls": {}, "quality": q}

    http_client: httpx.AsyncClient = request.app.state.http_client

    async def _resolve_one(vid: str) -> Tuple[str, Optional[dict]]:
        try:
            info = await resolve_audio_info_async(
                vid,
                force_refresh=False,
                http_client=http_client,
                quality=q,
            )
            return (vid, info)
        except Exception as exc:
            logger.debug("Batch prefetch failed for video_id=%s (%s): %s", vid, q, exc)
            return (vid, None)

    results = await asyncio.gather(*(_resolve_one(vid) for vid in valid_ids))
    streams: Dict[str, dict] = {}
    urls: Dict[str, str] = {}
    for vid, info in results:
        if info and info.get("stream_url"):
            urls[vid] = str(info["stream_url"])
            streams[vid] = {
                "stream_url": info["stream_url"],
                "url": info["stream_url"],
                "duration": float(info.get("duration") or 0),
                "cors_ok": bool(info.get("cors_ok", False)),
                "title": info.get("title") or "",
                "channelName": info.get("channelName") or "YouTube",
                "thumbnailURL": info.get("thumbnailURL") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "mimeType": info.get("mimeType") or info.get("content_type") or "audio/mp4",
                "ext": info.get("ext") or "m4a",
            }
    return {"streams": streams, "urls": urls, "quality": q}


@protected_router.post("/stream/prefetch-batch")
async def prefetch_stream_batch(request: Request, payload: PrefetchPayload) -> dict:
    """
    Concurrently resolves up to 6 upcoming video_ids via asyncio.gather + SingleFlight
    (skipping already-cached entries in RAM TTLCache / SQLite stream_cache) and returns
    a map { video_id: { url, stream_url, duration, cors_ok, ... } } for 0ms lock-screen skips.
    """
    raw_list = payload.video_ids or payload.videoIDs
    valid_ids: List[str] = []
    for raw in raw_list[:6]:
        vid = validate_video_id(raw)
        if vid and vid not in valid_ids:
            valid_ids.append(vid)

    q = normalize_quality(payload.quality)
    if not valid_ids:
        return {}

    http_client: httpx.AsyncClient = request.app.state.http_client

    async def _resolve_one(vid: str) -> Tuple[str, Optional[dict]]:
        try:
            info = await resolve_audio_info_async(
                vid,
                force_refresh=False,
                http_client=http_client,
                quality=q,
            )
            return (vid, info)
        except Exception as exc:
            logger.debug("prefetch-batch failed for video_id=%s (%s): %s", vid, q, exc)
            return (vid, None)

    results = await asyncio.gather(*(_resolve_one(vid) for vid in valid_ids))
    resolved_map: Dict[str, dict] = {}
    for vid, info in results:
        if info and info.get("stream_url"):
            resolved_map[vid] = {
                "url": str(info["stream_url"]),
                "stream_url": str(info["stream_url"]),
                "duration": float(info.get("duration") or 0),
                "cors_ok": bool(info.get("cors_ok", False)),
                "title": info.get("title") or "",
                "channelName": info.get("channelName") or "YouTube",
                "thumbnailURL": info.get("thumbnailURL") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "mimeType": info.get("mimeType") or info.get("content_type") or "audio/mp4",
                "ext": info.get("ext") or "m4a",
            }

    # Silently warm 512KB RAM HEAD_CACHE for the immediate next track (~32s of AAC) so AutoMix & Skip start in ~2ms!
    if valid_ids:
        first_vid = valid_ids[0]
        if first_vid in resolved_map and get_head_cache(first_vid, quality=q) is None:
            first_info = next((info for vid, info in results if vid == first_vid and info), None)
            if first_info and first_info.get("stream_url"):
                async def _warm_head_ram(vid: str, info_obj: dict, qual: str) -> None:
                    try:
                        hdrs = dict(info_obj.get("http_headers") or {})
                        hdrs["Range"] = f"bytes=0-{HEAD_CACHE_BYTES - 1}"
                        resp = await http_client.get(
                            info_obj["stream_url"],
                            headers=hdrs,
                            timeout=httpx.Timeout(connect=4.0, read=8.0, write=5.0, pool=4.0),
                        )
                        if resp.status_code in (200, 206) and resp.content:
                            store_head_cache(vid, resp.content[:HEAD_CACHE_BYTES], quality=qual)
                            cr = resp.headers.get("Content-Range") or ""
                            if "/" in cr:
                                tot = cr.rsplit("/", 1)[-1].strip()
                                if tot.isdigit():
                                    update_cached_filesize(vid, int(tot), quality=qual)
                    except Exception:
                        pass

                asyncio.create_task(_warm_head_ram(first_vid, first_info, q))

    return resolved_map


@protected_router.api_route("/stream/cors-proxy/{video_id}", methods=["GET", "HEAD", "OPTIONS"])
async def cors_proxy_audio_stream(
    request: Request,
    video_id: str,
    retry: int = Query(0),
    quality: str = Query("high"),
):
    """
    Lightweight byte-Range CORS proxy for Web Audio API AutoMix on iOS Safari.
    Forwards upstream googlevideo.com bytes on the fly without buffering the full file in RAM,
    always attaching Access-Control-Allow-Origin: * so MediaElementAudioSourceNode never mutes.
    """
    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type, Accept, Origin",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, X-Audio-Duration",
    }
    if request.method == "OPTIONS":
        return Response(status_code=204, headers=cors_headers)

    clean_id = validate_video_id(video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")

    q = normalize_quality(quality)
    force_retry = retry == 1
    http_client: httpx.AsyncClient = request.app.state.http_client
    raw_range = request.headers.get("range")

    if force_retry:
        invalidate_audio_cache(clean_id, quality=q)

    try:
        info = await resolve_audio_info_async(
            clean_id,
            force_refresh=force_retry,
            http_client=http_client,
            quality=q,
        )
    except Exception as exc:
        logger.error("CORS proxy extract failed for video_id=%s (%s): %s", clean_id, q, exc)
        raise HTTPException(status_code=502, detail=f"Cannot resolve stream: {exc}") from exc

    if await request.is_disconnected():
        return Response(status_code=499)

    has_range, start, req_end = _parse_range_header(raw_range)
    total: Optional[int] = info.get("filesize")
    duration = float(info.get("duration") or 0)
    long_track = is_long_track(total, duration)

    if has_range and total is not None and start >= total:
        return Response(
            status_code=416,
            headers={
                **cors_headers,
                "Content-Range": f"bytes */{total}",
                "Accept-Ranges": "bytes",
            },
        )

    # Instant ~2ms RAM HEAD_CACHE fast-path ONLY for small probes/ranges completely inside 512KB
    # (e.g., iOS Safari `Range: bytes=0-1` probe or explicit `bytes=0-65535`).
    final_ct_hint = info.get("content_type") or "audio/mp4"
    head_bytes = None if force_retry else get_head_cache(clean_id, quality=q)
    if (
        head_bytes
        and total is not None
        and total > 0
        and has_range
        and req_end is not None
        and start < len(head_bytes)
        and req_end >= start
        and min(req_end, total - 1) < len(head_bytes)
    ):
        req_end_capped = min(req_end, total - 1)
        ram_slice = head_bytes[start : req_end_capped + 1]
        ram_headers = {
            **cors_headers,
            "Content-Type": final_ct_hint,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
            "Content-Range": f"bytes {start}-{req_end_capped}/{total}",
            "Content-Length": str(len(ram_slice)),
        }
        if duration > 0:
            ram_headers["X-Audio-Duration"] = str(duration)
        if request.method == "HEAD":
            return Response(status_code=206, headers=ram_headers, media_type=final_ct_hint)
        return Response(content=ram_slice, status_code=206, headers=ram_headers, media_type=final_ct_hint)

    # Anti-throttle Multi-Chunk Upstream Relay:
    # iOS Safari often requests `Range: bytes=0-<total-1>` (the whole song in 1 request).
    # Sending that single huge Range to googlevideo.com triggers YouTube's 5-second throttle!
    # Instead, we return the EXACT Content-Range & Content-Length Safari asked for, while
    # fetching from googlevideo.com in fast <=1MB HTTP/2 bursts (512KB first chunk, 1MB after)
    # so EVERY byte arrives at full unthrottled burst speed with zero stalls!
    UPSTREAM_FIRST_BURST_BYTES = HEAD_CACHE_BYTES  # 512 KB (~32s of AAC, also populates HEAD_CACHE)
    UPSTREAM_BURST_BYTES = 1024 * 1024  # 1 MB per upstream burst (never throttled by YouTube)

    # If filesize is unknown yet, learn it cleanly via a tiny 0-0 upstream probe once
    if total is None or total <= 0:
        try:
            probe_hdrs = dict(info.get("http_headers") or {})
            probe_hdrs["Range"] = "bytes=0-0"
            probe_resp = await http_client.get(
                info["stream_url"],
                headers=probe_hdrs,
                timeout=httpx.Timeout(connect=5.0, read=10.0, write=5.0, pool=5.0),
            )
            if probe_resp.status_code in (403, 410):
                invalidate_audio_cache(clean_id, quality=q)
                info = await resolve_audio_info_async(
                    clean_id,
                    force_refresh=True,
                    http_client=http_client,
                    quality=q,
                )
                probe_hdrs = dict(info.get("http_headers") or {})
                probe_hdrs["Range"] = "bytes=0-0"
                probe_resp = await http_client.get(
                    info["stream_url"],
                    headers=probe_hdrs,
                    timeout=httpx.Timeout(connect=5.0, read=10.0, write=5.0, pool=5.0),
                )
            cr = probe_resp.headers.get("Content-Range") or ""
            if "/" in cr:
                tot_part = cr.rsplit("/", 1)[-1].strip()
                if tot_part.isdigit():
                    total = int(tot_part)
                    update_cached_filesize(clean_id, total, quality=q)
            elif probe_resp.status_code == 200:
                cl = probe_resp.headers.get("Content-Length")
                if cl and cl.isdigit():
                    total = int(cl)
                    update_cached_filesize(clean_id, total, quality=q)
        except Exception as exc:
            logger.debug("CORS proxy size probe failed for %s: %s", clean_id, exc)

    if total is not None and total > 0:
        req_start = start if has_range else 0
        if has_range and req_start >= total:
            return Response(
                status_code=416,
                headers={
                    **cors_headers,
                    "Content-Range": f"bytes */{total}",
                    "Accept-Ranges": "bytes",
                },
            )
        target_end = min(req_end, total - 1) if (has_range and req_end is not None) else (total - 1)
        if target_end < req_start:
            target_end = req_start
        final_content_length = target_end - req_start + 1
        final_content_range = f"bytes {req_start}-{target_end}/{total}" if has_range else None
        final_status = 206 if has_range else 200

        resp_headers = {
            **cors_headers,
            "Content-Type": final_ct_hint,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
            "Content-Length": str(final_content_length),
        }
        if final_content_range:
            resp_headers["Content-Range"] = final_content_range
        if duration > 0:
            resp_headers["X-Audio-Duration"] = str(duration)

        if request.method == "HEAD":
            return Response(status_code=final_status, headers=resp_headers, media_type=final_ct_hint)

        async def _relay_multi_chunk():
            cursor = req_start
            cur_info = info
            head_capture = (
                bytearray()
                if (req_start == 0 and head_bytes is None)
                else None
            )
            head_flushed = False

            # 1. Flush any cached 512KB RAM prefix immediately (~2ms TTFB!)
            if head_bytes and cursor < len(head_bytes):
                prefix_end = min(target_end, len(head_bytes) - 1)
                if prefix_end >= cursor:
                    yield head_bytes[cursor : prefix_end + 1]
                    cursor = prefix_end + 1

            if cursor > target_end:
                return

            slot_cm_inner = acquire_stream_slot(timeout_seconds=5.0)
            try:
                await slot_cm_inner.__aenter__()
            except asyncio.TimeoutError:
                return

            try:
                while cursor <= target_end:
                    if await request.is_disconnected():
                        break

                    burst_size = (
                        UPSTREAM_FIRST_BURST_BYTES
                        if (cursor == 0 and head_bytes is None)
                        else UPSTREAM_BURST_BYTES
                    )
                    chunk_end = min(target_end, cursor + burst_size - 1)
                    up_resp = None
                    try:
                        req_hdrs = dict(cur_info.get("http_headers") or {})
                        req_hdrs["Range"] = f"bytes={cursor}-{chunk_end}"
                        up_req = http_client.build_request("GET", cur_info["stream_url"], headers=req_hdrs)
                        up_resp = await http_client.send(up_req, stream=True)

                        if up_resp.status_code in (403, 410):
                            rejected = cur_info.get("stream_url")
                            await up_resp.aclose()
                            up_resp = None
                            invalidate_audio_cache(clean_id, quality=q)
                            cur_info = await resolve_audio_info_async(
                                clean_id,
                                force_refresh=True,
                                http_client=http_client,
                                quality=q,
                                rejected_url=rejected,
                            )
                            req_hdrs = dict(cur_info.get("http_headers") or {})
                            req_hdrs["Range"] = f"bytes={cursor}-{chunk_end}"
                            up_req = http_client.build_request("GET", cur_info["stream_url"], headers=req_hdrs)
                            up_resp = await http_client.send(up_req, stream=True)

                        if up_resp.status_code >= 400:
                            logger.warning(
                                "CORS proxy burst HTTP %s for %s at bytes=%s-%s",
                                up_resp.status_code,
                                clean_id,
                                cursor,
                                chunk_end,
                            )
                            break

                        bytes_this_burst = 0
                        expected_this_burst = chunk_end - cursor + 1
                        async for piece in up_resp.aiter_bytes(chunk_size=65536):
                            if await request.is_disconnected():
                                return
                            if not piece:
                                continue
                            # Never exceed requested target_end even if upstream ignored Range
                            remaining_allowed = (target_end - cursor) + 1
                            if len(piece) > remaining_allowed:
                                piece = piece[:remaining_allowed]
                            if head_capture is not None and not head_flushed:
                                rem = HEAD_CACHE_BYTES - len(head_capture)
                                if rem > 0:
                                    head_capture.extend(piece[:rem])
                                if len(head_capture) >= HEAD_CACHE_BYTES:
                                    store_head_cache(clean_id, bytes(head_capture), quality=q)
                                    head_flushed = True
                            cursor += len(piece)
                            bytes_this_burst += len(piece)
                            yield piece
                            if cursor > target_end:
                                break

                        if bytes_this_burst == 0:
                            break
                        if bytes_this_burst < expected_this_burst and cursor <= target_end:
                            # Short read from upstream -> loop will seamlessly fetch remaining bytes from cursor
                            continue
                    except Exception as exc:
                        logger.debug("CORS proxy burst error for %s at %s: %s", clean_id, cursor, exc)
                        break
                    finally:
                        if up_resp is not None:
                            await up_resp.aclose()

                if head_capture is not None and not head_flushed and len(head_capture) > 0:
                    store_head_cache(clean_id, bytes(head_capture), quality=q)
            finally:
                await slot_cm_inner.__aexit__(None, None, None)

        stream_resp_headers = {k: v for k, v in resp_headers.items() if k.lower() != "content-length"}
        return StreamingResponse(
            _relay_multi_chunk(),
            status_code=final_status,
            headers=stream_resp_headers,
            media_type=final_ct_hint,
        )

    # Fallback if total filesize could not be determined: direct single-pass relay
    slot_cm = acquire_stream_slot(timeout_seconds=5.0)
    try:
        await slot_cm.__aenter__()
    except asyncio.TimeoutError:
        raise HTTPException(
            status_code=503,
            detail=f"Server is busy (limit {MAX_CONCURRENT_STREAMS} concurrent streams).",
        )

    upstream_resp = None
    try:
        req_headers = dict(info.get("http_headers") or {})
        if raw_range:
            req_headers["Range"] = raw_range
        up_req = http_client.build_request("GET", info["stream_url"], headers=req_headers)
        upstream_resp = await http_client.send(up_req, stream=True)
        if upstream_resp.status_code in (403, 410):
            rejected = info.get("stream_url")
            await upstream_resp.aclose()
            upstream_resp = None
            invalidate_audio_cache(clean_id, quality=q)
            info = await resolve_audio_info_async(
                clean_id,
                force_refresh=True,
                http_client=http_client,
                quality=q,
                rejected_url=rejected,
            )
            req_headers = dict(info.get("http_headers") or {})
            if raw_range:
                req_headers["Range"] = raw_range
            up_req = http_client.build_request("GET", info["stream_url"], headers=req_headers)
            upstream_resp = await http_client.send(up_req, stream=True)
        if upstream_resp.status_code >= 400:
            code = upstream_resp.status_code
            await upstream_resp.aclose()
            await slot_cm.__aexit__(None, None, None)
            raise HTTPException(status_code=503, detail=f"Upstream audio HTTP {code}")
    except HTTPException:
        raise
    except Exception as exc:
        if upstream_resp is not None:
            await upstream_resp.aclose()
        await slot_cm.__aexit__(None, None, None)
        raise HTTPException(status_code=503, detail=f"CORS proxy stream error: {exc}") from exc

    final_ct = info.get("content_type") or upstream_resp.headers.get("Content-Type") or "audio/mp4"
    resp_headers = {
        **cors_headers,
        "Content-Type": final_ct,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "X-Accel-Buffering": "no",
    }
    if upstream_resp.headers.get("Content-Range"):
        resp_headers["Content-Range"] = upstream_resp.headers["Content-Range"]
    if duration > 0:
        resp_headers["X-Audio-Duration"] = str(duration)

    if request.method == "HEAD":
        if upstream_resp.headers.get("Content-Length"):
            resp_headers["Content-Length"] = upstream_resp.headers["Content-Length"]
        st = upstream_resp.status_code
        await upstream_resp.aclose()
        await slot_cm.__aexit__(None, None, None)
        return Response(status_code=st, headers=resp_headers, media_type=final_ct)

    async def _relay_fallback():
        try:
            async for chunk in upstream_resp.aiter_bytes(chunk_size=65536):
                if await request.is_disconnected():
                    break
                yield chunk
        finally:
            await upstream_resp.aclose()
            await slot_cm.__aexit__(None, None, None)

    return StreamingResponse(
        _relay_fallback(),
        status_code=upstream_resp.status_code,
        headers=resp_headers,
        media_type=final_ct,
    )


def _compute_resolved_end(
    start: int,
    req_end: Optional[int],
    total: Optional[int],
    long_track: bool,
) -> Optional[int]:
    if req_end is not None:
        return min(req_end, total - 1) if total is not None else req_end
    # Cap open-ended Range requests to 1MB (normal) or 2MB (long) so YouTube never throttles after 5s
    chunk_size = LONG_STREAM_CHUNK_BYTES if long_track else (1024 * 1024)
    chunk_end = start + chunk_size - 1
    return min(total - 1, chunk_end) if total is not None else chunk_end


def _serve_disk_cache_response(
    request: Request,
    video_id: str,
    quality: str,
    disk_path: Path,
    raw_range: Optional[str],
    duration: float = 0.0,
):
    cache_key = make_cache_key(video_id, quality)
    total = disk_path.stat().st_size
    update_cached_filesize(video_id, total, quality=quality)
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "ETag": f'"{cache_key}"',
    }
    if duration:
        headers["X-Audio-Duration"] = str(duration)
    _log_stream(
        request.method,
        cache_key,
        raw_range,
        f"file:{total}",
        "disk",
    )
    return FileResponse(
        path=disk_path,
        media_type="audio/mp4",
        headers=headers,
    )


async def _proxy_stream_response(
    request: Request,
    raw_video_id: str,
    force_retry: bool,
    quality: str = "high",
):
    """Proxies YouTube MP4/M4A audio immediately with RAM HEAD_CACHE stitching and 2MB chunked Range for long videos."""
    video_id = validate_video_id(raw_video_id)
    if not video_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")

    q = normalize_quality(quality)
    cache_key = make_cache_key(video_id, q)
    raw_range = request.headers.get("range")
    http_client: httpx.AsyncClient = request.app.state.http_client

    if await request.is_disconnected():
        return Response(status_code=499)

    if force_retry:
        invalidate_audio_cache(video_id, quality=q)
    else:
        cached_disk_path = get_cached_audio_path(video_id, quality=q)
        if cached_disk_path is not None:
            return _serve_disk_cache_response(request, video_id, q, cached_disk_path, raw_range)

    try:
        info = await resolve_audio_info_async(
            video_id,
            force_refresh=force_retry,
            http_client=http_client,
            quality=q,
        )
    except Exception as exc:
        logger.error("Stream extract failed for video_id=%s (%s): %s", video_id, q, exc)
        raise HTTPException(status_code=502, detail=f"Cannot resolve stream: {exc}") from exc

    if await request.is_disconnected():
        return Response(status_code=499)

    has_range, start, req_end = _parse_range_header(raw_range)
    total: Optional[int] = info.get("filesize")
    duration = float(info.get("duration") or 0)
    long_track = is_long_track(total, duration)
    cached_ct = info.get("content_type") or "audio/mp4"
    final_ct = cached_ct if cached_ct in ("audio/mp4", "video/mp4") else "audio/mp4"

    # Disk audio caching is disabled on Mac mini; stream directly via RAM head cache + upstream relay.

    if has_range and total is not None and start >= total:
        return Response(
            status_code=416,
            headers={
                "Content-Range": f"bytes */{total}",
                "Accept-Ranges": "bytes",
                "ETag": f'"{cache_key}"',
            },
        )

    # Check if 512KB RAM HEAD_CACHE can satisfy the probe/head completely or stitch with 1 upstream tail
    head_bytes = None if force_retry else get_head_cache(video_id, quality=q)
    if head_bytes and total is not None and total > 0:
        req_start = start if has_range else 0
        resolved_end_check = (
            _compute_resolved_end(req_start, req_end, total, long_track)
            if has_range
            else total - 1
        )
        if (
            resolved_end_check is not None
            and req_start < len(head_bytes)
            and resolved_end_check >= req_start
            and resolved_end_check < len(head_bytes)
        ):
            ram_slice = head_bytes[req_start : resolved_end_check + 1]
            content_range = f"bytes {req_start}-{resolved_end_check}/{total}" if has_range else None
            headers = _build_stream_headers(
                cache_key,
                final_ct,
                len(ram_slice),
                content_range,
                duration=duration,
            )
            status_code = 206 if has_range else 200
            _log_stream(
                request.method,
                cache_key,
                raw_range,
                content_range or f"bytes 0-{total - 1}/{total}",
                "head",
            )
            if request.method == "HEAD":
                return Response(status_code=status_code, headers=headers, media_type=final_ct)
            return Response(content=ram_slice, status_code=status_code, headers=headers, media_type=final_ct)

    # Decide whether we stitch head_bytes + single upstream tail request, or stream pure upstream
    ram_prefix = b""
    upstream_range_hdr: Optional[str] = None
    expected_resp_range: Optional[str] = None
    expected_content_len: Optional[int] = None
    source_label = "upstream"

    if has_range:
        resolved_end = _compute_resolved_end(start, req_end, total, long_track)
        if (
            head_bytes
            and total is not None
            and resolved_end is not None
            and start < len(head_bytes)
            and resolved_end >= len(head_bytes)
            and (len(head_bytes) == min(HEAD_CACHE_BYTES, total))
        ):
            ram_prefix = head_bytes[start:]
            upstream_range_hdr = f"bytes={len(head_bytes)}-{resolved_end}"
            expected_resp_range = f"bytes {start}-{resolved_end}/{total}"
            expected_content_len = resolved_end - start + 1
            source_label = "head+upstream"
        elif resolved_end is not None:
            upstream_range_hdr = f"bytes={start}-{resolved_end}"
            if total is not None:
                expected_resp_range = f"bytes {start}-{resolved_end}/{total}"
            expected_content_len = resolved_end - start + 1
        else:
            upstream_range_hdr = raw_range
    elif (
        head_bytes
        and total is not None
        and total > len(head_bytes)
        and len(head_bytes) == HEAD_CACHE_BYTES
    ):
        ram_prefix = head_bytes
        upstream_range_hdr = f"bytes={len(head_bytes)}-{total - 1}"
        expected_content_len = total
        source_label = "head+upstream"

    req_headers = dict(info.get("http_headers") or {})
    if upstream_range_hdr:
        req_headers["Range"] = upstream_range_hdr

    # Fast-path for head+upstream: flush 512KB RAM immediately (~2ms TTFB) before opening upstream tail
    if source_label == "head+upstream" and ram_prefix:
        final_status = 206 if has_range else 200
        response_headers = _build_stream_headers(
            cache_key,
            final_ct,
            expected_content_len,
            expected_resp_range,
            duration=duration,
        )
        _log_stream(
            request.method,
            cache_key,
            raw_range,
            expected_resp_range or (f"bytes 0-{expected_content_len - 1}/{expected_content_len}" if expected_content_len else None),
            source_label,
        )
        if request.method == "HEAD":
            return Response(status_code=final_status, headers=response_headers, media_type=final_ct)

        async def stitched_iterator():
            yield ram_prefix
            slot_cm_inner = acquire_stream_slot(timeout_seconds=5.0)
            try:
                await slot_cm_inner.__aenter__()
            except asyncio.TimeoutError:
                return
            up_resp = None
            try:
                cur_info = info
                cur_headers = dict(cur_info.get("http_headers") or {})
                if upstream_range_hdr:
                    cur_headers["Range"] = upstream_range_hdr
                up_req = http_client.build_request("GET", cur_info["stream_url"], headers=cur_headers)
                up_resp = await http_client.send(up_req, stream=True)
                if up_resp.status_code in (403, 410):
                    await up_resp.aclose()
                    invalidate_audio_cache(video_id, quality=q)
                    cur_info = await resolve_audio_info_async(
                        video_id,
                        force_refresh=True,
                        http_client=http_client,
                        quality=q,
                    )
                    cur_headers = dict(cur_info.get("http_headers") or {})
                    if upstream_range_hdr:
                        cur_headers["Range"] = upstream_range_hdr
                    up_req = http_client.build_request("GET", cur_info["stream_url"], headers=cur_headers)
                    up_resp = await http_client.send(up_req, stream=True)
                if up_resp.status_code < 400:
                    async for chunk in up_resp.aiter_bytes(chunk_size=65536):
                        if await request.is_disconnected():
                            break
                        yield chunk
            finally:
                if up_resp is not None:
                    await up_resp.aclose()
                await slot_cm_inner.__aexit__(None, None, None)

        return StreamingResponse(
            stitched_iterator(),
            status_code=final_status,
            headers=response_headers,
            media_type=final_ct,
        )

    slot_cm = acquire_stream_slot(timeout_seconds=5.0)
    try:
        await slot_cm.__aenter__()
    except asyncio.TimeoutError:
        logger.warning("Stream slot limit reached (%s) for video_id=%s", MAX_CONCURRENT_STREAMS, video_id)
        raise HTTPException(
            status_code=503,
            detail=f"Server is busy (limit {MAX_CONCURRENT_STREAMS} concurrent streams).",
        )

    upstream_resp = None

    try:
        upstream_req = http_client.build_request("GET", info["stream_url"], headers=req_headers)
        upstream_resp = await http_client.send(upstream_req, stream=True)

        if upstream_resp.status_code in (403, 410):
            logger.warning(
                "Upstream HTTP %s for video_id=%s (%s); invalidating cache & refreshing URL",
                upstream_resp.status_code,
                video_id,
                q,
            )
            await upstream_resp.aclose()
            invalidate_audio_cache(video_id, quality=q)
            info = await resolve_audio_info_async(
                video_id,
                force_refresh=True,
                http_client=http_client,
                quality=q,
            )
            ram_prefix = b""
            source_label = "upstream"
            total = info.get("filesize")
            duration = float(info.get("duration") or duration)
            long_track = is_long_track(total, duration)
            if has_range:
                resolved_end = _compute_resolved_end(start, req_end, total, long_track)
                upstream_range_hdr = (
                    f"bytes={start}-{resolved_end}" if resolved_end is not None else raw_range
                )
                expected_resp_range = (
                    f"bytes {start}-{resolved_end}/{total}"
                    if (total is not None and resolved_end is not None)
                    else None
                )
                expected_content_len = (resolved_end - start + 1) if resolved_end is not None else None
            else:
                upstream_range_hdr = None
                expected_resp_range = None
                expected_content_len = total

            req_headers = dict(info.get("http_headers") or {})
            if upstream_range_hdr:
                req_headers["Range"] = upstream_range_hdr
            upstream_req = http_client.build_request("GET", info["stream_url"], headers=req_headers)
            upstream_resp = await http_client.send(upstream_req, stream=True)

        if upstream_resp.status_code >= 400:
            code = upstream_resp.status_code
            logger.error("Upstream returned HTTP %s for video_id=%s (%s)", code, video_id, q)
            await upstream_resp.aclose()
            await slot_cm.__aexit__(None, None, None)
            raise HTTPException(status_code=502, detail=f"Upstream audio HTTP {code}")
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("Upstream stream request failed for video_id=%s (%s): %s", video_id, q, exc)
        if upstream_resp is not None:
            await upstream_resp.aclose()
        await slot_cm.__aexit__(None, None, None)
        raise HTTPException(status_code=502, detail=f"Stream error: {exc}") from exc

    # Re-resolve Content-Type cleanly
    cached_ct = info.get("content_type") or "audio/mp4"
    upstream_ct = (upstream_resp.headers.get("Content-Type") or "").lower()
    if "mp4" in cached_ct or "m4a" in cached_ct or "mp4" in upstream_ct:
        final_ct = cached_ct if cached_ct in ("audio/mp4", "video/mp4") else "audio/mp4"
    else:
        final_ct = cached_ct

    if source_label == "head+upstream":
        final_status = 206 if has_range else 200
        final_content_range = expected_resp_range
        final_content_length = expected_content_len
    else:
        final_status = upstream_resp.status_code
        final_content_range = upstream_resp.headers.get("Content-Range") or expected_resp_range
        up_len_hdr = upstream_resp.headers.get("Content-Length")
        final_content_length = (
            int(up_len_hdr) if (up_len_hdr and up_len_hdr.isdigit()) else expected_content_len
        )
        # Learn exact total filesize from upstream Content-Range when initial filesize was missing
        if final_content_range and "/" in final_content_range:
            total_part = final_content_range.rsplit("/", 1)[-1].strip()
            if total_part.isdigit():
                update_cached_filesize(video_id, int(total_part), quality=q)

    response_headers = _build_stream_headers(
        cache_key,
        final_ct,
        final_content_length,
        final_content_range,
        duration=float(info.get("duration") or duration),
    )

    _log_stream(
        request.method,
        cache_key,
        raw_range,
        final_content_range or (f"bytes 0-{final_content_length - 1}/{final_content_length}" if final_content_length else None),
        source_label,
    )

    if request.method == "HEAD":
        await upstream_resp.aclose()
        await slot_cm.__aexit__(None, None, None)
        return Response(
            status_code=final_status,
            headers=response_headers,
            media_type=final_ct,
        )

    should_capture_head = (not has_range or start == 0) and not ram_prefix and get_head_cache(video_id, quality=q) is None

    async def byte_iterator():
        head_capture = bytearray() if should_capture_head else None
        head_flushed = False
        try:
            if ram_prefix:
                yield ram_prefix
            async for chunk in upstream_resp.aiter_bytes(chunk_size=65536):
                if await request.is_disconnected():
                    break
                if head_capture is not None and not head_flushed:
                    rem = HEAD_CACHE_BYTES - len(head_capture)
                    if rem > 0:
                        head_capture.extend(chunk[:rem])
                    if len(head_capture) >= HEAD_CACHE_BYTES:
                        store_head_cache(video_id, bytes(head_capture), quality=q)
                        head_flushed = True
                yield chunk
            if head_capture is not None and not head_flushed and len(head_capture) > 0:
                store_head_cache(video_id, bytes(head_capture), quality=q)
        finally:
            await upstream_resp.aclose()
            await slot_cm.__aexit__(None, None, None)

    return StreamingResponse(
        byte_iterator(),
        status_code=final_status,
        headers=response_headers,
        media_type=final_ct,
    )


class ClientPlaybackLog(BaseModel):
    event: Literal["media_skip", "slow_load", "stream_error"]
    action: Optional[Literal["nexttrack", "previoustrack"]] = None
    source: Optional[Literal["blob_cache", "network_stream", "offline"]] = None
    outcome: Optional[Literal["playing", "failed", "unavailable", "superseded"]] = None
    hidden: bool
    video_id: Optional[str] = Field(default=None, pattern=r"^[A-Za-z0-9_-]{11}$")
    elapsed_ms: Optional[int] = Field(default=None, ge=0, le=86_400_000)
    status: Optional[int] = Field(default=None, ge=400, le=599)


_CLIENT_LOG_PATH = Path(__file__).resolve().parent / "carplay_debug.log"
_client_log_lock = threading.Lock()


def _append_client_playback_log(entry: ClientPlaybackLog) -> None:
    record = {"timestamp": time.time(), **entry.model_dump(exclude_none=True)}
    with _client_log_lock:
        lines: deque[str] = deque(maxlen=2000)
        if _CLIENT_LOG_PATH.exists():
            with _CLIENT_LOG_PATH.open(encoding="utf-8") as old_log:
                lines.extend(old_log)
        lines.append(json.dumps(record, separators=(",", ":")) + "\n")
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", dir=_CLIENT_LOG_PATH.parent, suffix=".log", delete=False
        ) as output:
            temp_path = Path(output.name)
            try:
                output.writelines(lines)
                output.flush()
                temp_path.replace(_CLIENT_LOG_PATH)
            finally:
                temp_path.unlink(missing_ok=True)


@protected_router.post("/debug/client-log", status_code=204)
async def record_client_playback_log(request: Request) -> Response:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 2048:
            raise HTTPException(status_code=413, detail="Playback log exceeds 2 KiB")
        body.extend(chunk)
    try:
        entry = ClientPlaybackLog.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="Invalid playback log") from exc
    await asyncio.to_thread(_append_client_playback_log, entry)
    return Response(status_code=204)


async def _close_audio_cdn(response: httpx.Response) -> None:
    # A skipped song cancels StreamingResponse's task, including awaits in finally.
    with CancelScope(shield=True):
        await response.aclose()


def _audio_response_cache(request: Request, status: int = 200) -> str:
    if get_configured_passcode() or "passcode" in request.query_params or status == 416:
        return "private, no-store, no-transform"
    return "public, max-age=3600, no-transform"


async def _open_audio_cdn(
    client: httpx.AsyncClient, video_id: str, quality: str, info: dict, headers: dict,
) -> Tuple[httpx.Response, dict]:
    def _validate_googlevideo_url(candidate_url: str) -> None:
        parsed = urlsplit(candidate_url)
        host = parsed.hostname or ""
        if parsed.scheme != "https" or not (host == "googlevideo.com" or host.endswith(".googlevideo.com")):
            raise HTTPException(status_code=502, detail="Unexpected audio source")

    upstream: Optional[httpx.Response] = None
    for attempt in range(2):
        url = info["stream_url"]
        _validate_googlevideo_url(url)
        session_headers = httpx.Headers(info.get("http_headers") or {})
        upstream_headers = {
            name: session_headers[name]
            for name in ("User-Agent", "Accept", "Accept-Language", "Referer", "Origin",
                         "Sec-Fetch-Mode", "Sec-Fetch-Site", "Sec-Fetch-Dest")
            if name in session_headers
        }
        upstream_headers.update(headers)
        try:
            cur_url = url
            for _hop in range(4):
                upstream_request = client.build_request("GET", cur_url, headers=upstream_headers)
                upstream = await client.send(upstream_request, stream=True, follow_redirects=False)
                if upstream.status_code in (301, 302, 303, 307, 308):
                    location = upstream.headers.get("location")
                    await _close_audio_cdn(upstream)
                    upstream = None
                    if not location:
                        break
                    next_url = str(httpx.URL(cur_url).join(location))
                    _validate_googlevideo_url(next_url)
                    cur_url = next_url
                    continue
                break
        except HTTPException:
            raise
        except httpx.TimeoutException as exc:
            logger.warning("Audio CDN timeout for %s (attempt %s)", video_id, attempt + 1)
            if attempt:
                raise HTTPException(status_code=503, detail="Audio upstream timed out") from exc
        except httpx.HTTPError as exc:
            logger.warning("Audio CDN connection failed for %s: %s", video_id, type(exc).__name__)
            raise HTTPException(status_code=503, detail="Audio upstream unavailable") from exc
        else:
            if upstream is not None and (upstream.status_code not in (403, 404, 410) or attempt):
                break
            if upstream is not None:
                logger.info("Refreshing audio URL for %s after CDN HTTP %s", video_id, upstream.status_code)
                await _close_audio_cdn(upstream)
                upstream = None
        info = await _resolve_stream_for_proxy(client, video_id, quality, rejected_url=url)

    if upstream is None or upstream.status_code not in (200, 206, 416):
        code = upstream.status_code if upstream is not None else "no-response"
        logger.warning("Audio CDN rejected %s with HTTP %s", video_id, code)
        if upstream is not None:
            await _close_audio_cdn(upstream)
        raise HTTPException(status_code=503, detail="Audio upstream rejected the request")

    return upstream, info


_CDN_BYTE_RANGE_RE = re.compile(r"^bytes (\d+)-(\d+)/(\d+)$")


async def _stream_audio_ranges(
    request: Request, client: httpx.AsyncClient, video_id: str, quality: str,
    info: dict, range_header: Optional[str],
) -> Optional[Response]:
    """Relay bounded CDN ranges as one continuous, byte-accurate media response."""
    has_range, start, requested_end = _parse_range_header(range_header)
    if range_header and not has_range:
        return None  # Let the CDN handle suffix and multi-range requests.
    size_hint = info.get("filesize")
    first_end = start + (HEAD_CACHE_BYTES if start == 0 else LONG_STREAM_CHUNK_BYTES) - 1
    if requested_end is not None:
        first_end = min(first_end, requested_end)
    if size_hint and start < size_hint:
        first_end = min(first_end, size_hint - 1)
    if first_end < start:
        return None

    async def open_range(offset: int, end: int, candidate: dict) -> Tuple[httpx.Response, dict]:
        return await _open_audio_cdn(client, video_id, quality, candidate, {
            "Range": f"bytes={offset}-{end}", "Accept-Encoding": "identity",
        })

    first, info = await open_range(start, first_end, info)
    first_range = _CDN_BYTE_RANGE_RE.fullmatch(first.headers.get("content-range", ""))
    if first.status_code != 206 or first_range is None:
        await _close_audio_cdn(first)
        return None
    actual_start, burst_end, total = map(int, first_range.groups())
    if actual_start != start or not start <= burst_end < total or burst_end > first_end:
        await _close_audio_cdn(first)
        return None
    if total != size_hint:
        update_cached_filesize(video_id, total, quality=quality)
    target_end = total - 1 if requested_end is None else min(requested_end, total - 1)
    status = 206 if has_range else 200
    content_type = first.headers.get("content-type") or info.get("content_type") or "audio/mp4"
    headers = _build_stream_headers(
        make_cache_key(video_id, quality), content_type, target_end - start + 1,
        f"bytes {start}-{target_end}/{total}" if has_range else None,
        duration=info.get("duration") or 0,
    )
    # CDN validators describe its representation; do not invent a strong validator for this relay.
    headers.pop("ETag", None)
    headers.update({"Cache-Control": _audio_response_cache(request, status), "X-Accel-Buffering": "no"})
    if request.method == "HEAD":
        await _close_audio_cdn(first)
        return Response(status_code=status, headers=headers)
    headers.pop("Content-Length", None)

    media_type = content_type.split(";", 1)[0].strip().lower()
    validator = first.headers.get("etag")
    async def relay():
        cursor = start
        upstream = first
        current = info
        target_burst_end = burst_end
        recovered = False
        while cursor <= target_end:
            try:
                async for chunk in upstream.aiter_bytes(chunk_size=64 * 1024):
                    piece = chunk[:target_burst_end - cursor + 1]
                    if piece:
                        cursor += len(piece)
                        yield piece
                    if cursor > target_burst_end:
                        break
            except httpx.HTTPError as exc:
                logger.debug("Interrupted long audio %s at byte %s: %s", video_id, cursor, type(exc).__name__)
            finally:
                await _close_audio_cdn(upstream)

            if cursor > target_end:
                break
            if cursor <= target_burst_end:
                if recovered:
                    logger.warning("Long audio %s could not resume at byte %s", video_id, cursor)
                    break
                recovered = True
            else:
                target_burst_end = min(cursor + LONG_STREAM_CHUNK_BYTES - 1, target_end)
                recovered = False

            try:
                upstream, current = await open_range(cursor, target_burst_end, current)
            except HTTPException:
                logger.warning("Long audio %s could not open the range at byte %s", video_id, cursor)
                break
            actual_range = _CDN_BYTE_RANGE_RE.fullmatch(upstream.headers.get("content-range", ""))
            next_media_type = upstream.headers.get("content-type", media_type).split(";", 1)[0].strip().lower()
            if (
                upstream.status_code != 206 or not actual_range
                or tuple(map(int, actual_range.groups())) != (cursor, target_burst_end, total)
                or next_media_type != media_type
                or (validator and upstream.headers.get("etag", validator) != validator)
            ):
                await _close_audio_cdn(upstream)
                logger.warning("Long audio %s returned a mismatched range at byte %s", video_id, cursor)
                break

    return StreamingResponse(relay(), status_code=status, headers=headers, background=BackgroundTask(_close_audio_cdn, first))


@protected_router.post("/stream/prewarm")
async def prewarm_audio_streams(request: Request, payload: PrefetchPayload) -> dict:
    """
    Pre-warms up to 3 upcoming video_ids concurrently via asyncio.gather:
    - Resolves audio/mp4 (itag=140) googlevideo.com stream URLs into 3-hour RAM cache.
    - Fetches the first 256KB (Range: bytes=0-262143) into a 30-entry / 15-min RAM LRU cache
      so /api/stream/play/{video_id} and /api/stream/audio/{video_id} flush 256KB in 0ms.
    """
    raw_list = payload.video_ids or payload.videoIDs
    valid_ids: List[str] = []
    for raw in raw_list[:3]:
        vid = validate_video_id(raw)
        if vid and vid not in valid_ids:
            valid_ids.append(vid)

    q = normalize_quality(payload.quality)
    if not valid_ids:
        return {"prewarmed": [], "quality": q, "head_bytes": PREWARM_HEAD_BYTES}

    http_client: httpx.AsyncClient = request.app.state.http_client
    results = await prewarm_tracks_batch_async(
        valid_ids,
        http_client=http_client,
        quality=q,
    )
    return {
        "prewarmed": results,
        "quality": q,
        "head_bytes": PREWARM_HEAD_BYTES,
    }


@protected_router.api_route("/stream/play/{video_id}", methods=["GET", "HEAD", "OPTIONS"])
@protected_router.api_route("/stream/audio/{video_id}", methods=["GET", "HEAD", "OPTIONS"])
async def stream_audio(
    request: Request, video_id: str, quality: str = "high"
) -> Response:
    if request.method == "OPTIONS":
        return Response(
            status_code=204,
            headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                "Access-Control-Allow-Headers": "Range, Content-Type, Accept, Origin",
                "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, Content-Type",
            },
        )

    video_id = validate_video_id(video_id)
    if not video_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")

    q = normalize_quality(quality)
    range_header = request.headers.get("range")
    if_range = request.headers.get("if-range")
    has_range, req_start, req_end = _parse_range_header(range_header)
    head_entry = None if if_range else get_head_cache_entry(video_id, quality=q)
    head_bytes = head_entry["data"] if head_entry else None

    # 1. Instant <3ms RAM fast-path for iOS AVFoundation Range probes (bytes=0-1, bytes=0-1023, etc.)
    if (
        head_bytes
        and head_entry
        and head_entry.get("total_size")
        and int(head_entry["total_size"]) > 0
        and has_range
        and req_end is not None
        and req_start < len(head_bytes)
        and req_end >= req_start
        and req_end < len(head_bytes)
    ):
        ram_total = int(head_entry["total_size"])
        clamped_end = min(req_end, ram_total - 1)
        if clamped_end >= req_start and clamped_end < len(head_bytes):
            ram_slice = head_bytes[req_start : clamped_end + 1]
            ram_ct = head_entry.get("content_type") or "audio/mp4"
            ram_headers = {
                "Content-Type": ram_ct,
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes {req_start}-{clamped_end}/{ram_total}",
                "Content-Length": str(len(ram_slice)),
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length",
                "Cache-Control": _audio_response_cache(request, 206),
                "X-Accel-Buffering": "no",
            }
            if request.method == "HEAD":
                return Response(status_code=206, headers=ram_headers, media_type=ram_ct)
            return Response(content=ram_slice, status_code=206, headers=ram_headers, media_type=ram_ct)

    client: httpx.AsyncClient = request.app.state.http_client
    info = await _resolve_stream_for_proxy(client, video_id, q)
    headers = {"Accept-Encoding": "identity"}
    if range_header:
        headers["Range"] = range_header
        if if_range:
            headers["If-Range"] = if_range

    if "If-Range" not in headers and is_long_track(info.get("filesize"), info.get("duration") or 0):
        segmented = await _stream_audio_ranges(request, client, video_id, q, info, range_header)
        if segmented is not None:
            return segmented

    # 2. 0ms RAM head + parallel upstream tail stitching when starting inside the pre-warmed 256KB head
    known_total = info.get("filesize") or (head_entry.get("total_size") if head_entry else None)
    if (
        head_bytes
        and known_total
        and int(known_total) > len(head_bytes)
        and len(head_bytes) == HEAD_CACHE_BYTES
        and not if_range
        and (not has_range or req_start < len(head_bytes))
    ):
        total_int = int(known_total)
        start_pos = req_start if has_range else 0
        end_pos = min(req_end, total_int - 1) if (has_range and req_end is not None) else (total_int - 1)
        if end_pos >= len(head_bytes) and start_pos < len(head_bytes):
            ram_prefix = head_bytes[start_pos:]
            tail_range = f"bytes={len(head_bytes)}-{end_pos}"
            final_ct = (head_entry.get("content_type") if head_entry else None) or info.get("content_type") or "audio/mp4"
            final_status = 206 if has_range else 200
            stitch_headers = {
                "Content-Type": final_ct,
                "Accept-Ranges": "bytes",
                "Content-Length": str(end_pos - start_pos + 1),
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length",
                "Cache-Control": _audio_response_cache(request, final_status),
                "X-Accel-Buffering": "no",
            }
            if has_range:
                stitch_headers["Content-Range"] = f"bytes {start_pos}-{end_pos}/{total_int}"
            if request.method == "HEAD":
                return Response(status_code=final_status, headers=stitch_headers, media_type=final_ct)
            stitch_headers.pop("Content-Length", None)

            async def _stitched_chunks():
                tail_hdrs = {"Accept-Encoding": "identity", "Range": tail_range}
                # Start upstream HTTP/2 tail request in parallel while flushing the 256KB RAM burst!
                tail_task = asyncio.create_task(_open_audio_cdn(client, video_id, q, info, tail_hdrs))
                disconnected = False
                for off in range(0, len(ram_prefix), 64 * 1024):
                    if await request.is_disconnected():
                        disconnected = True
                        break
                    yield ram_prefix[off : off + 64 * 1024]
                if disconnected:
                    tail_task.cancel()
                    try:
                        up_tmp, _ = await tail_task
                        await _close_audio_cdn(up_tmp)
                    except Exception:
                        pass
                    return
                up_resp = None
                try:
                    up_resp, _ = await tail_task
                    if up_resp.status_code < 400:
                        async for chunk in up_resp.aiter_bytes(chunk_size=64 * 1024):
                            if await request.is_disconnected():
                                break
                            yield chunk
                except (httpx.HTTPError, HTTPException) as exc:
                    logger.debug("Stitched audio tail interrupted for %s: %s", video_id, type(exc).__name__)
                except asyncio.CancelledError:
                    tail_task.cancel()
                    raise
                finally:
                    if up_resp is not None:
                        await _close_audio_cdn(up_resp)

            return StreamingResponse(
                _stitched_chunks(),
                status_code=final_status,
                headers=stitch_headers,
                media_type=final_ct,
            )

    upstream, info = await _open_audio_cdn(client, video_id, q, info, headers)
    response_headers = {
        name: upstream.headers[name]
        for name in ("Content-Range", "Content-Length", "Content-Type", "ETag", "Last-Modified")
        if name in upstream.headers
    }
    status = upstream.status_code
    if status in (200, 206):
        response_headers.setdefault("Content-Type", info.get("content_type") or "audio/mp4")

    skip = 0
    remaining: Optional[int] = None
    total_length = response_headers.get("Content-Length", "")
    # Some CDN responses ignore the Range header. Slice a single range from the
    # full response without buffering it, provided its total size is known.
    if status == 200 and range_header and "If-Range" not in headers and total_length.isdecimal():
        total = int(total_length)
        valid, start, end = _parse_range_header(range_header)
        if suffix := re.fullmatch(r"bytes=-(\d+)", range_header.strip()):
            valid, start, end = True, max(0, total - int(suffix[1])), None
        if valid:
            end = total - 1 if end is None else min(end, total - 1)
            if start > end:
                await _close_audio_cdn(upstream)
                return Response(status_code=416, headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes */{total}",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "private, no-store",
                })
            status = 206
            skip, remaining = start, end - start + 1
            response_headers["Content-Range"] = f"bytes {start}-{end}/{total}"
            response_headers["Content-Length"] = str(remaining)

    # Learn exact total filesize from Content-Range / Content-Length for 256KB head cache
    learned_total: Optional[int] = info.get("filesize")
    cr_val = response_headers.get("Content-Range") or ""
    if "/" in cr_val:
        tot_part = cr_val.rsplit("/", 1)[-1].strip()
        if tot_part.isdigit():
            learned_total = int(tot_part)
            update_cached_filesize(video_id, learned_total, quality=q)
    elif status == 200 and total_length.isdecimal():
        learned_total = int(total_length)
        update_cached_filesize(video_id, learned_total, quality=q)

    response_headers.update({
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length",
        "Cache-Control": _audio_response_cache(request, status),
        "X-Accel-Buffering": "no",
    })
    if request.method == "HEAD":
        await _close_audio_cdn(upstream)
        return Response(status_code=status, headers=response_headers)

    # Safari/WebKit AVFoundation probes <audio> with tiny Range requests (bytes=0-1) AND seeks
    # mid/end-track using bounded Range chunks (typically 64KB-512KB). Returning an exact in-memory
    # Response with true Content-Length prevents iOS silent-timeline stalls while keeping open-ended
    # StreamingResponse free of copied upstream Content-Length headers.
    if status == 206 and has_range and req_end is not None and 0 <= (req_end - req_start) < (512 * 1024):
        probe_buf = bytearray()
        want = (req_end - req_start) + 1
        offset = skip
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=64 * 1024):
                if offset >= len(chunk):
                    offset -= len(chunk)
                    continue
                if offset:
                    chunk = chunk[offset:]
                    offset = 0
                take = min(len(chunk), want - len(probe_buf))
                if take > 0:
                    probe_buf.extend(chunk[:take])
                if len(probe_buf) >= want:
                    break
        finally:
            await _close_audio_cdn(upstream)
        probe_bytes = bytes(probe_buf)
        if probe_bytes and learned_total and len(probe_bytes) < want:
            actual_end = req_start + len(probe_bytes) - 1
            response_headers["Content-Range"] = f"bytes {req_start}-{actual_end}/{learned_total}"
        response_headers["Content-Length"] = str(len(probe_bytes))
        return Response(
            content=probe_bytes,
            status_code=206,
            headers=response_headers,
            media_type=(response_headers.get("Content-Type") or "audio/mp4").split(";", 1)[0].strip().lower(),
        )

    response_headers.pop("Content-Length", None)

    should_capture_head = (
        head_bytes is None
        and skip == 0
        and (not has_range or (req_start == 0 and (req_end is None or req_end + 1 >= HEAD_CACHE_BYTES)))
    )
    capture_ct = response_headers.get("Content-Type") or "audio/mp4"

    async def chunks():
        offset = skip
        length = remaining
        head_capture = bytearray() if should_capture_head else None
        head_flushed = False
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=64 * 1024):
                if offset >= len(chunk):
                    offset -= len(chunk)
                    continue
                if offset:
                    chunk = chunk[offset:]
                    offset = 0
                if length is not None:
                    chunk = chunk[:length]
                    length -= len(chunk)
                if head_capture is not None and not head_flushed:
                    rem = HEAD_CACHE_BYTES - len(head_capture)
                    if rem > 0:
                        head_capture.extend(chunk[:rem])
                    if len(head_capture) >= HEAD_CACHE_BYTES:
                        store_head_cache(
                            video_id,
                            bytes(head_capture),
                            quality=q,
                            total_size=learned_total,
                            content_type=capture_ct,
                        )
                        head_flushed = True
                yield chunk
                if length == 0:
                    break
            if (
                head_capture is not None
                and not head_flushed
                and len(head_capture) > 0
                and (
                    len(head_capture) >= HEAD_CACHE_BYTES
                    or (learned_total is not None and len(head_capture) >= learned_total)
                )
            ):
                store_head_cache(
                    video_id,
                    bytes(head_capture),
                    quality=q,
                    total_size=learned_total,
                    content_type=capture_ct,
                )
        except httpx.HTTPError as exc:
            logger.debug("Audio stream interrupted for %s: %s", video_id, type(exc).__name__)
        except asyncio.CancelledError:
            raise
        finally:
            await _close_audio_cdn(upstream)

    return StreamingResponse(
        chunks(),
        status_code=status,
        headers=response_headers,
        background=BackgroundTask(_close_audio_cdn, upstream),
    )


async def _resolve_stream_for_proxy(
    client: httpx.AsyncClient, video_id: str, quality: str, rejected_url: Optional[str] = None
) -> dict:
    try:
        return await resolve_audio_info_async(
            video_id, http_client=client, quality=quality, rejected_url=rejected_url
        )
    except Exception as exc:
        logger.warning("Audio resolution failed for %s: %s", video_id, type(exc).__name__)
        raise HTTPException(status_code=503, detail="Cannot resolve audio stream") from exc


@protected_router.get("/dj/analyze/{video_id}")
async def api_dj_analysis(request: Request, video_id: str, quality: str = "high") -> Response:
    video_id = validate_video_id(video_id)
    if not video_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    device_id = _resolve_request_device_id(request)
    if not device_id:
        raise HTTPException(status_code=403, detail="AutoMix requires BinMusic Pro")
    entitlement = await licensing_store.get_entitlement_async(
        device_id, user_email=await _resolve_request_account_email(request),
    )
    if not entitlement["limits"]["canUseAutoMix"]:
        raise HTTPException(status_code=403, detail="AutoMix requires BinMusic Pro")

    async def download(path: Path) -> None:
        cached = get_cached_audio_path(video_id, quality=quality)
        if cached and cached.stat().st_size <= dj_analyzer.MAX_ANALYSIS_BYTES:
            await asyncio.to_thread(shutil.copyfile, cached, path)
            return

        client = request.app.state.http_client
        info = await _resolve_stream_for_proxy(client, video_id, quality)
        if ((info.get("duration") or 0) > dj_analyzer.MAX_ANALYSIS_SECONDS
                or (info.get("filesize") or 0) > dj_analyzer.MAX_ANALYSIS_BYTES):
            raise dj_analyzer.AnalysisUnavailable("Track exceeds the analysis budget")
        source, _ = await _open_audio_cdn(client, video_id, quality, info, {"Accept-Encoding": "identity"})
        try:
            if source.status_code != 200:
                raise dj_analyzer.AnalysisUnavailable("Cannot read a complete audio file")
            size = 0
            with path.open("wb") as file:
                async for chunk in source.aiter_bytes(chunk_size=64 * 1024):
                    size += len(chunk)
                    if size > dj_analyzer.MAX_ANALYSIS_BYTES:
                        raise dj_analyzer.AnalysisUnavailable("Track exceeds the analysis byte limit")
                    file.write(chunk)
        finally:
            await _close_audio_cdn(source)

    data = await dj_analyzer.get_or_queue(video_id, lambda path: asyncio.wait_for(download(path), timeout=120))
    return JSONResponse(data, status_code=202 if data["status"] == "pending" else 200,
                        headers={"Cache-Control": "private, no-store"})


class MixPrefetchRequest(BaseModel):
    video_ids: List[str] = Field(default_factory=list, max_length=6)
    quality: str = "high"


def _make_mix_audio_downloader(client: httpx.AsyncClient, video_id: str, quality: str):
    q = normalize_quality(quality)

    async def _download(path: Path) -> None:
        cached = get_cached_audio_path(video_id, quality=q)
        if cached and cached.stat().st_size <= mix_analyzer.MAX_ANALYSIS_BYTES:
            await asyncio.to_thread(shutil.copyfile, cached, path)
            return

        info = await _resolve_stream_for_proxy(client, video_id, q)
        if ((info.get("duration") or 0) > mix_analyzer.MAX_ANALYSIS_SECONDS
                or (info.get("filesize") or 0) > mix_analyzer.MAX_ANALYSIS_BYTES):
            raise mix_analyzer.MixAnalysisUnavailable("Track exceeds the mix analysis budget")
        source, _ = await _open_audio_cdn(client, video_id, q, info, {"Accept-Encoding": "identity"})
        try:
            if source.status_code != 200:
                raise mix_analyzer.MixAnalysisUnavailable("Cannot read complete audio stream")
            size = 0
            with path.open("wb") as file:
                async for chunk in source.aiter_bytes(chunk_size=64 * 1024):
                    size += len(chunk)
                    if size > mix_analyzer.MAX_ANALYSIS_BYTES:
                        raise mix_analyzer.MixAnalysisUnavailable("Track exceeds mix analysis byte limit")
                    file.write(chunk)
        finally:
            await _close_audio_cdn(source)

    return lambda path: asyncio.wait_for(_download(path), timeout=90)


@protected_router.get("/mix/profile/{video_id}")
async def api_mix_profile(request: Request, video_id: str, quality: str = "high") -> Response:
    clean_id = validate_video_id(video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    client: httpx.AsyncClient = request.app.state.http_client
    downloader = _make_mix_audio_downloader(client, clean_id, quality)
    data = await mix_analyzer.get_or_queue_profile(clean_id, downloader)
    return JSONResponse(
        data,
        status_code=202 if data.get("status") == "pending" else 200,
        headers={"Cache-Control": "private, no-store"},
    )


@protected_router.post("/mix/prefetch")
async def api_mix_prefetch(request: Request, payload: MixPrefetchRequest) -> Response:
    client: httpx.AsyncClient = request.app.state.http_client
    statuses: Dict[str, str] = {}
    valid_ids: List[str] = []
    for raw in payload.video_ids[:3]:
        vid = validate_video_id(raw)
        if vid and vid not in valid_ids:
            valid_ids.append(vid)
    for vid in valid_ids:
        res = await mix_analyzer.get_or_queue_profile(
            vid, _make_mix_audio_downloader(client, vid, payload.quality)
        )
        statuses[vid] = str(res.get("status") or "pending")
    return JSONResponse({"queued": statuses}, headers={"Cache-Control": "private, no-store"})


@protected_router.get("/mix/suggest-order")
async def api_mix_suggest_order(
    request: Request,
    current_video_id: str = Query(..., min_length=6),
    candidates: str = Query(..., min_length=6),
) -> Response:
    cur_id = validate_video_id(current_video_id)
    if not cur_id:
        raise HTTPException(status_code=400, detail="Invalid current_video_id")
    cand_ids: List[str] = []
    for raw in candidates.split(","):
        vid = validate_video_id(raw.strip())
        if vid and vid != cur_id and vid not in cand_ids:
            cand_ids.append(vid)
        if len(cand_ids) >= 10:
            break
    if not cand_ids:
        return JSONResponse({"current_video_id": cur_id, "ordered": []})

    all_ids = [cur_id, *cand_ids]
    profiles = await asyncio.to_thread(mix_analyzer.get_profiles_batch, all_ids)

    # Background prefetch up to 3 unanalyzed tracks so subsequent suggestions improve
    client: httpx.AsyncClient = request.app.state.http_client
    missing = [vid for vid in all_ids if vid not in profiles][:3]
    for vid in missing:
        await mix_analyzer.get_or_queue_profile(vid, _make_mix_audio_downloader(client, vid, "high"))

    ordered = mix_analyzer.suggest_mix_order(cur_id, cand_ids, profiles)
    return JSONResponse(
        {
            "current_video_id": cur_id,
            "current_profile": {
                "bpm": profiles[cur_id].get("bpm"),
                "camelot_key": profiles[cur_id].get("camelot_key"),
                "energy_level": profiles[cur_id].get("energy_level"),
            }
            if cur_id in profiles
            else None,
            "ordered": ordered,
        },
        headers={"Cache-Control": "private, no-store"},
    )


class StemPrepareRequest(BaseModel):
    video_id: str
    part: Literal["intro", "outro", "both"] = "both"


@protected_router.get("/mix/stems/status")
async def api_mix_stems_status() -> Response:
    status = await asyncio.to_thread(stem_separator.get_status)
    return JSONResponse(status, headers={"Cache-Control": "private, no-store"})


@protected_router.post("/mix/stems/prepare")
async def api_mix_stems_prepare(request: Request, payload: StemPrepareRequest) -> Response:
    clean_id = validate_video_id(payload.video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    client: httpx.AsyncClient = request.app.state.http_client
    profile = await asyncio.to_thread(mix_analyzer.get_profile, clean_id)
    res = await stem_separator.prepare_stems(
        video_id=clean_id,
        part=payload.part,
        download=_make_mix_audio_downloader(client, clean_id, "high"),
        cue_in_sec=profile.get("best_cue_in_sec") if profile else None,
        cue_out_sec=profile.get("best_cue_out_sec") if profile else None,
        duration_sec=profile.get("duration") if profile else None,
    )
    code = 202 if res.get("status") == "pending" else 200
    return JSONResponse(res, status_code=code, headers={"Cache-Control": "private, no-store"})


@protected_router.get("/mix/stems/{video_id}")
async def api_mix_stems_manifest(video_id: str) -> Response:
    clean_id = validate_video_id(video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    manifest = await asyncio.to_thread(stem_separator.get_stems_manifest, clean_id)
    return JSONResponse(manifest, headers={"Cache-Control": "private, no-store"})


@protected_router.api_route("/mix/stems/{video_id}/{stem_name}", methods=["GET", "HEAD"])
async def api_mix_stem_file(request: Request, video_id: str, stem_name: str) -> Response:
    clean_id = validate_video_id(video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    file_path = await asyncio.to_thread(stem_separator.resolve_stem_file, clean_id, stem_name)
    if file_path is None:
        raise HTTPException(status_code=404, detail="Stem file not found")

    file_size = file_path.stat().st_size
    range_header = request.headers.get("range")
    base_headers = {
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length",
        "Cache-Control": "public, max-age=86400, no-transform",
    }

    if range_header:
        valid, start, end = _parse_range_header(range_header)
        if valid:
            req_end = file_size - 1 if end is None else min(end, file_size - 1)
            if start >= file_size or start > req_end:
                return Response(
                    status_code=416,
                    headers={**base_headers, "Content-Range": f"bytes */{file_size}"},
                )
            chunk_len = req_end - start + 1
            resp_headers = {
                **base_headers,
                "Content-Range": f"bytes {start}-{req_end}/{file_size}",
            }
            if request.method == "HEAD":
                return Response(
                    status_code=206,
                    headers={**resp_headers, "Content-Length": str(chunk_len)},
                    media_type="audio/mp4",
                )
            with file_path.open("rb") as f:
                f.seek(start)
                data = f.read(chunk_len)
            return Response(
                content=data,
                status_code=206,
                headers={**resp_headers, "Content-Length": str(len(data))},
                media_type="audio/mp4",
            )

    if request.method == "HEAD":
        return Response(
            status_code=200,
            headers={**base_headers, "Content-Length": str(file_size)},
            media_type="audio/mp4",
        )
    return FileResponse(path=file_path, media_type="audio/mp4", headers=base_headers)


@protected_router.api_route("/stream", methods=["GET", "HEAD"])
async def proxy_audio_stream_query(
    request: Request,
    v: str = Query(..., description="11-character YouTube video ID"),
    retry: int = Query(0),
    quality: str = Query("high"),
):
    return await _proxy_stream_response(request, v, force_retry=(retry == 1), quality=quality)


@protected_router.api_route("/stream/{video_id}", methods=["GET", "HEAD"])
async def proxy_audio_stream_path(
    request: Request,
    video_id: str,
    retry: int = Query(0),
    quality: str = Query("high"),
):
    return await _proxy_stream_response(request, video_id, force_retry=(retry == 1), quality=quality)


@protected_router.get("/search")
async def api_search(q: str = Query(..., min_length=1)) -> dict:
    try:
        tracks = await search_youtube(q)
        return {"tracks": tracks}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Search failed: {exc}") from exc


@protected_router.get("/search/suggestions")
async def api_search_suggestions(
    q: str = Query(..., min_length=1),
    hl: str = Query("vi"),
    gl: str = Query("VN"),
) -> dict:
    suggestions = await fetch_search_suggestions(q, hl=hl, gl=gl)
    return {"suggestions": suggestions}


_REFRESH_COOLDOWN_SECONDS = 30.0
_refresh_cooldown_map: Dict[str, float] = {}


def _allow_force_refresh(request: Request, scope: str) -> bool:
    """Enforces a 30s per-device cooldown on ?refresh=1 so repeated pulls cannot flood Mac mini."""
    now = time.monotonic()
    key = f"{scope}:{_extract_rate_limit_key(request)}"
    last = _refresh_cooldown_map.get(key, 0.0)
    if now - last < _REFRESH_COOLDOWN_SECONDS:
        return False
    _refresh_cooldown_map[key] = now
    if len(_refresh_cooldown_map) > 512:
        cutoff = now - _REFRESH_COOLDOWN_SECONDS
        stale = [k for k, ts in _refresh_cooldown_map.items() if ts <= cutoff]
        for k in stale:
            _refresh_cooldown_map.pop(k, None)
    return True


async def _order_home_sections(result: dict, featured: bool) -> dict:
    seen_videos: set[str] = set()
    seen_playlists: set[str] = set()
    by_title: dict[str, dict] = {}
    additional_recommendations = 0
    featured_title = "Tuyển tập & Album nổi bật"
    for section in result.get("sections") or []:
        if not section["items"]:
            continue
        title = section["title"].strip()
        recommendation = title.casefold() in ("đề xuất", "đề xuất cho bạn")
        if recommendation:
            if by_title or not result.get("personalized"):
                additional_recommendations += 1
                title = "Gợi ý theo gu nghe" if additional_recommendations == 1 else "Khám phá thêm"
            else:
                title = "Đề xuất cho bạn"
        shelf = by_title.setdefault(title.casefold(), {**section, "title": title, "items": []})
        for item in section["items"]:
            if item["kind"] == "track":
                video_id = item["track"]["videoID"]
                if video_id in seen_videos:
                    continue
                seen_videos.add(video_id)
            else:
                playlist = item["playlist"]
                playlist_id = str(playlist.get("playlistId") or playlist.get("browseId") or playlist.get("id") or item["id"])
                playlist_id = playlist_id.removeprefix("VL")
                if playlist_id in seen_playlists:
                    continue
                seen_playlists.add(playlist_id)
            shelf["items"].append(item)

    sections = [section for section in by_title.values() if section["items"]]
    if featured:
        try:
            collections = await fetch_featured_collections(limit=12)
        except Exception as exc:
            logger.debug("Home featured collections unavailable: %s", type(exc).__name__)
            collections = []
        items = []
        for collection in collections:
            identity = str(collection.get("playlistId") or collection.get("browseId") or collection["id"]).removeprefix("VL")
            if identity in seen_playlists:
                continue
            seen_playlists.add(identity)
            items.append({"kind": "playlist", "id": collection["id"], "playlist": collection})
        if items:
            duplicate = by_title.get(featured_title.casefold())
            if duplicate:
                items = duplicate["items"] + items
                sections.remove(duplicate)
            sections.insert(1, {"id": "binmusic-curated-collections", "title": featured_title, "items": items})
    return {**result, "sections": sections}


@protected_router.get("/home")
@protected_router.get("/recommendations")
async def api_home(
    request: Request,
    response: Response,
    mode: str = Query("music"),
    continuation: Optional[str] = Query(None),
    refresh: bool = Query(False),
    authorization: Optional[str] = Header(None, alias="Authorization"),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
    x_youtube_oauth: Optional[str] = Header(None, alias="X-YouTube-OAuth"),
    x_youtube_refresh: Optional[str] = Header(None, alias="X-YouTube-Refresh"),
    x_tv_access_token: Optional[str] = Header(None, alias="X-YouTube-TV-Access-Token"),
    recent_tracks: str = Header("", alias="X-BinMusic-Recent-Tracks", max_length=500),
) -> dict:
    failures: list[dict] = []
    diagnostics_context = youtube_diagnostics.youtube_rejections.set(failures)
    try:
        tv_token = x_tv_access_token or request.cookies.get("tv_access_token")
        oauth_tok = tv_token or _extract_bearer_or_oauth(authorization, x_youtube_oauth)
        # The browser's legacy X-YouTube-OAuth header is populated by the TV device-code flow.
        is_tv = bool(tv_token or x_youtube_oauth or x_youtube_refresh)
        google_account = await google_oauth.get_google_session(request, licensing_store)
        if google_account or request.cookies.get(google_oauth.SESSION_COOKIE) or oauth_tok or x_youtube_cookie:
            response.headers["Cache-Control"] = "private, no-store"
        recent_ids = list(dict.fromkeys(filter(None, (validate_video_id(item) for item in recent_tracks.split(",")[:20]))))
        listening_history = await asyncio.to_thread(
            lambda: [track for video_id in recent_ids if (track := persistent_cache.get_track_metadata(video_id))]
        ) if recent_ids and (google_account or oauth_tok) else []
        effective_refresh = refresh
        if google_account and not tv_token:
            result = await google_oauth.fetch_google_home(
                request, licensing_store, google_account, refresh=effective_refresh, listening_history=listening_history,
            )
            if not (result.get("sections") or []):
                fallback_feed = await fetch_initial_home(
                    mode=mode,
                    force_refresh=effective_refresh,
                    device_id=_resolve_request_device_id(request),
                    listening_history=listening_history,
                )
                result = {
                    **fallback_feed,
                    "personalized": False,
                    "fallback_reason": result.get("fallback_reason")
                    or "Tài khoản YouTube mới chưa có lịch sử nghe nhạc — hiển thị gợi ý âm nhạc phổ biến.",
                }
        elif continuation and not is_tv and not refresh:
            result = await fetch_home_page(
                mode=mode, continuation=continuation, cookie_header=x_youtube_cookie, oauth_token=oauth_tok,
            )
        else:
            result = await fetch_initial_home(
                mode=mode, cookie_header=x_youtube_cookie, oauth_token=oauth_tok,
                refresh_token=x_youtube_refresh, force_refresh=effective_refresh,
                device_id=_resolve_request_device_id(request), tv_oauth=is_tv, listening_history=listening_history,
            )
        result = await _order_home_sections(result, featured=refresh or not continuation)
        if refresh:
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        elif failures or result.get("personalized") or result.get("newAccessToken") or result.get("upstream_errors"):
            response.headers["Cache-Control"] = "private, no-store"
        if failures:
            return {
                **result, "fallback_reason": youtube_diagnostics.summarize_youtube_rejections(failures),
                "upstream_errors": failures,
            }
        return result
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("Home feed failed: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="Home feed failed") from exc
    finally:
        youtube_diagnostics.youtube_rejections.reset(diagnostics_context)


@protected_router.get("/playlist")
async def api_playlist(
    browseId: Optional[str] = Query(None),
    playlistId: Optional[str] = Query(None),
    seedVideoId: Optional[str] = Query(None),
    isMix: bool = Query(False),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
) -> dict:
    try:
        tracks = await fetch_remote_playlist_tracks(
            browse_id=browseId,
            playlist_id=playlistId,
            seed_video_id=seedVideoId,
            is_mix=isMix,
            cookie_header=x_youtube_cookie,
        )
        return {"tracks": tracks}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Playlist load failed: {exc}") from exc


class ResolveExternalTrackBody(BaseModel):
    source_id: Optional[str] = None
    spotify_track_id: Optional[str] = None
    title: str
    artist: str = ""
    duration: float = 0.0
    quality: str = "high"


@protected_router.get("/home/collections")
async def api_home_collections(
    request: Request,
    limit: int = Query(12, ge=4, le=20),
    refresh: bool = Query(False),
) -> dict:
    effective_refresh = bool(refresh and _allow_force_refresh(request, "collections"))
    try:
        collections = await fetch_featured_collections(
            limit=limit,
            force_refresh=effective_refresh,
        )
        return {"collections": collections, "source": "deezer_ytm"}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Collections failed: {exc}") from exc


@protected_router.get("/collections/{playlist_id}")
async def api_collection_detail(playlist_id: str) -> dict:
    try:
        return await fetch_featured_collection_detail(playlist_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Collection detail failed: {exc}") from exc


@protected_router.post("/stream/resolve")
async def api_stream_resolve(
    request: Request,
    body: ResolveExternalTrackBody,
) -> dict:
    """Maps a Deezer (dz_track_...) or external track to YouTube video_id (permanent SQLite track_mappings) and returns stream info."""
    src_id = (body.source_id or body.spotify_track_id or "").strip()
    if not src_id:
        raise HTTPException(status_code=400, detail="Thiếu source_id")

    yt_vid = await resolve_external_track_to_youtube(
        source_id=src_id,
        title=body.title,
        artist=body.artist,
        duration=body.duration,
    )
    if not yt_vid:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản phát phù hợp trên YouTube")

    norm_quality = "saver" if (body.quality or "").lower() == "saver" else "high"
    stream_url = None
    content_type = "audio/mp4"
    expires_at = None
    try:
        info = await get_audio_stream_info(yt_vid, quality=norm_quality)
        if info and info.get("url"):
            stream_url = info["url"]
            content_type = info.get("content_type") or "audio/mp4"
            expires_at = info.get("expires_at")
    except Exception:
        pass

    return {
        "source_id": src_id,
        "youtube_video_id": yt_vid,
        "videoID": yt_vid,
        "stream_url": stream_url,
        "content_type": content_type,
        "expires_at": expires_at,
    }


@protected_router.get("/queue/up-next")
async def api_up_next(
    request: Request, response: Response,
    video_id: str = Query(...),
    continuation: Optional[str] = Query(None, max_length=4096),
    exclude_ids: str = Query("", max_length=599),
    limit: int = Query(20, ge=1, le=20),
    title: str = Query("", max_length=240),
    artist: str = Query("", max_length=180),
    allow_long: bool = Query(False),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
) -> dict:
    clean_vid = validate_video_id(video_id)
    if not clean_vid:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    excluded = [vid for item in exclude_ids.split(",")[:50] if (vid := validate_video_id(item))]
    token = (request.headers.get("x-youtube-tv-access-token") or request.cookies.get("tv_access_token")
             or _extract_bearer_or_oauth(request.headers.get("authorization"), request.headers.get("x-youtube-oauth")))
    if not token:
        token = await google_oauth.get_youtube_access_token(request, licensing_store)
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await fetch_up_next(clean_vid, continuation, excluded, limit, allow_long, x_youtube_cookie, token,
                                   seed_title=title, seed_artist=artist)
    except (httpx.HTTPError, ValueError) as exc:
        logger.info("YouTube Music up-next unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=502, detail="YouTube Music Radio is unavailable") from exc


@protected_router.get("/radio/{video_id}")
async def api_radio_by_id(
    video_id: str,
    title: str = Query(""),
    duration: float = Query(0.0),
    exclude_ids: str = Query(""),
    exclude: str = Query(""),
    limit: int = Query(20, ge=1, le=50),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
) -> dict:
    clean_vid = validate_video_id(video_id)
    if not clean_vid:
        raise HTTPException(status_code=400, detail="Invalid video ID")
    raw_exclude = exclude_ids or exclude
    excluded: List[str] = [item.strip() for item in raw_exclude.split(",") if item.strip()]
    try:
        tracks = await fetch_radio_tracks(
            video_id=clean_vid,
            seed_title=title,
            exclude_ids=excluded,
            cookie_header=x_youtube_cookie,
            limit=limit,
            seed_duration=duration,
        )
        return {"tracks": tracks}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Radio failed: {exc}") from exc


@protected_router.get("/radio")
async def api_radio(
    v: str = Query(...),
    title: str = Query(""),
    duration: float = Query(0.0),
    exclude_ids: str = Query(""),
    exclude: str = Query(""),
    limit: int = Query(20, ge=1, le=50),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
) -> dict:
    video_id = validate_video_id(v)
    if not video_id:
        raise HTTPException(status_code=400, detail="Invalid video ID")
    raw_exclude = exclude_ids or exclude
    excluded: List[str] = [item.strip() for item in raw_exclude.split(",") if item.strip()]
    try:
        tracks = await fetch_radio_tracks(
            video_id=video_id,
            seed_title=title,
            exclude_ids=excluded,
            cookie_header=x_youtube_cookie,
            limit=limit,
            seed_duration=duration,
        )
        return {"tracks": tracks}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Radio failed: {exc}") from exc


@protected_router.get("/lyrics")
async def api_lyrics(
    title: str = Query(..., min_length=1),
    artist: str = Query(""),
    duration: float = Query(0.0, ge=0, le=86400),
    effective_start: float = Query(0.0, ge=0, le=86400),
    v: Optional[str] = Query(None),
) -> dict:
    result = await fetch_lyrics(title=title, artist=artist, duration=duration, video_id=v)
    return {"lyrics": result}


@protected_router.get("/lyrics/{video_id}")
async def api_lyrics_by_video(
    video_id: str,
    title: str = Query(""),
    artist: str = Query(""),
    duration: float = Query(0.0, ge=0, le=86400),
    effective_start: float = Query(0.0, ge=0, le=86400),
) -> dict:
    if not validate_video_id(video_id):
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    result = await fetch_lyrics(title=title, artist=artist, duration=duration, video_id=video_id)
    return {"lyrics": result}


class LyricOffsetPayload(BaseModel):
    offset_sec: float = Field(ge=-15.0, le=15.0, allow_inf_nan=False)


async def _lyric_offset_owner(request: Request) -> str:
    account = await google_oauth.get_google_session(request, licensing_store)
    if account:
        return f"account:{normalize_email(account['email'])}"
    device = _resolve_request_device_id(request)
    if not device:
        raise HTTPException(status_code=400, detail="Device ID required")
    return f"device:{device}"


@protected_router.get("/lyrics/{video_id}/offset")
async def api_lyric_offset(request: Request, response: Response, video_id: str) -> dict:
    clean_vid = validate_video_id(video_id)
    if not clean_vid:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    owner = await _lyric_offset_owner(request)
    response.headers["Cache-Control"] = "private, no-store"
    return {"offset_sec": await asyncio.to_thread(persistent_cache.get_lyric_offset, owner, clean_vid)}


@protected_router.put("/lyrics/{video_id}/offset")
async def api_save_lyric_offset(request: Request, response: Response, video_id: str, payload: LyricOffsetPayload) -> dict:
    clean_vid = validate_video_id(video_id)
    if not clean_vid:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    owner = await _lyric_offset_owner(request)
    offset = round(payload.offset_sec, 1)
    await asyncio.to_thread(persistent_cache.set_lyric_offset, owner, clean_vid, offset)
    response.headers["Cache-Control"] = "private, no-store"
    return {"offset_sec": offset}


@protected_router.get("/sponsorblock/{video_id}")
async def api_sponsorblock(video_id: str) -> dict:
    clean_id = validate_video_id(video_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")
    return await fetch_sponsorblock_segments(clean_id)


# ---------------------------------------------------------------------------
# Device Entitlement, License Activation & Billing Webhook
# ---------------------------------------------------------------------------

_ORDER_CODE_RE = re.compile(r"\b(BIN[A-Z0-9]{8})\b", re.IGNORECASE)
_auth_identity_cache: TTLCache[Optional[str]] = TTLCache(max_entries=500)


async def _resolve_request_account_email(request: Request) -> Optional[str]:
    account = await google_oauth.get_google_session(request, licensing_store)
    if account:
        return normalize_email(account["email"]) or None

    token = (
        request.headers.get("x-youtube-tv-access-token") or request.cookies.get("tv_access_token")
        or _extract_bearer_or_oauth(request.headers.get("authorization"), request.headers.get("x-youtube-oauth"))
    )
    refresh = request.headers.get("x-youtube-refresh")
    if not token and not refresh:
        return None
    cache_key = hashlib.sha256(f"{token or ''}|{refresh or ''}".encode()).hexdigest()
    cached = _auth_identity_cache.get(cache_key)
    if cached is not None:
        return cached or None
    status = await verify_youtube_auth_status(oauth_token=token, refresh_token=refresh)
    email = normalize_email(status.get("verifiedEmail")) if status.get("loggedIn") else ""
    _auth_identity_cache.set(cache_key, email, 180.0 if email else 30.0)
    return email or None


@protected_router.get("/license/status")
@protected_router.get("/device/entitlement")
async def api_device_entitlement(request: Request, response: Response) -> dict:
    dev_id = _resolve_request_device_id(request)
    user_agent = request.headers.get("user-agent", "")
    response.headers["Cache-Control"] = "private, no-store"
    if not dev_id:
        dev_id = uuid4().hex
        response.set_cookie("binmusic_device_id", dev_id, httponly=True, samesite="lax", max_age=31536000)

    try:
        return await licensing_store.get_entitlement_async(
            dev_id, user_agent=user_agent, device_model=_resolve_request_device_model(request),
            user_email=await _resolve_request_account_email(request),
            device_hardware=request.headers.get("x-device-hardware", "")[:40],
        )
    except Exception:
        logger.error("Device entitlement failed:\n%s", traceback.format_exc())
        return licensing_store.free_entitlement(dev_id, user_agent)


@protected_router.post("/device/heartbeat")
async def api_device_heartbeat(request: Request, payload: DeviceHeartbeatPayload) -> dict:
    dev_id = _resolve_request_device_id(request, payload.device_id)
    if not dev_id:
        raise HTTPException(status_code=400, detail="Thiếu device_id hợp lệ.")
    return await asyncio.to_thread(
        licensing_store.record_heartbeat_sync,
        dev_id,
        _resolve_request_device_model(request, payload.device_model),
        payload.is_playing,
        payload.current_track,
        request.headers.get("user-agent") or "",
        await _resolve_request_account_email(request),
        (payload.device_hardware or request.headers.get("x-device-hardware", ""))[:40],
        payload.current_video_id,
        payload.current_artist,
        payload.current_thumbnail,
        payload.current_duration,
    )


@public_router.post("/device/offline")
async def api_device_offline(request: Request) -> dict:
    fallback_id: Optional[str] = None
    try:
        raw = await request.body()
        if raw:
            import json as _json
            parsed = _json.loads(raw.decode("utf-8", errors="ignore"))
            if isinstance(parsed, dict):
                fallback_id = parsed.get("device_id") or parsed.get("deviceId")
    except Exception:
        pass
    dev_id = _resolve_request_device_id(request, fallback_id)
    if dev_id:
        licensing_store.mark_device_offline(dev_id)
    return {"ok": True}


@protected_router.post("/license/activate")
async def api_activate_license(request: Request, payload: LicenseActivatePayload) -> dict:
    dev_id = _resolve_request_device_id(request, payload.device_id)
    if not dev_id:
        raise HTTPException(status_code=400, detail="Thiếu device_id hợp lệ.")
    try:
        return await asyncio.to_thread(
            licensing_store.activate_license_sync,
            payload.code,
            dev_id,
            request.headers.get("user-agent") or "",
            await _resolve_request_account_email(request),
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@protected_router.post("/billing/order")
@protected_router.post("/billing/create-order")
async def api_create_billing_order(
    request: Request,
    payload: CreateOrderPayload,
    authorization: Optional[str] = Header(None, alias="Authorization"),
    x_youtube_cookie: Optional[str] = Header(None, alias="X-YouTube-Cookie"),
    x_youtube_oauth: Optional[str] = Header(None, alias="X-YouTube-OAuth"),
    x_youtube_refresh: Optional[str] = Header(None, alias="X-YouTube-Refresh"),
) -> dict:
    dev_id = _resolve_request_device_id(request, payload.device_id)
    if not dev_id:
        raise HTTPException(status_code=400, detail="Thiếu device_id hợp lệ.")

    user_email = await _resolve_request_account_email(request)
    if not user_email:
        raise HTTPException(status_code=401, detail="Vui lòng đăng nhập trước khi mua gói.")

    try:
        return await asyncio.to_thread(
            licensing_store.create_order_sync,
            dev_id,
            payload.plan,
            user_email,
            request.headers.get("user-agent") or "",
            _resolve_request_device_model(request),
        )
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@protected_router.get("/billing/order/{order_code}")
async def api_get_billing_order(order_code: str) -> dict:
    order = await asyncio.to_thread(licensing_store.get_order_sync, order_code)
    if order is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn thanh toán.")
    return order


@public_router.post("/billing/webhook")
async def api_billing_webhook(
    request: Request,
    x_webhook_secret: Optional[str] = Header(None, alias="X-Webhook-Secret"),
    x_webhook_signature: Optional[str] = Header(None, alias="X-Webhook-Signature"),
    authorization: Optional[str] = Header(None, alias="Authorization"),
) -> dict:
    raw_body = await request.body()
    if not verify_webhook_auth(raw_body, x_webhook_secret, authorization, x_webhook_signature):
        raise HTTPException(status_code=401, detail="Webhook secret/signature không hợp lệ.")

    try:
        data = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Payload JSON không hợp lệ.") from exc

    # Support both direct { order_code, amount } and Vietnamese bank webhook payloads (SePay / Casso)
    order_code = str(data.get("order_code") or data.get("orderCode") or "").strip().upper()
    if not order_code:
        content_blob = " ".join(
            str(data.get(k) or "")
            for k in ("content", "description", "transferContent", "memo", "note")
        )
        m = _ORDER_CODE_RE.search(content_blob)
        if m:
            order_code = m.group(1).upper()

    if not order_code:
        raise HTTPException(status_code=400, detail="Không tìm thấy mã đơn hàng BIN... trong webhook.")

    raw_amount = data.get("amount") or data.get("transferAmount")
    paid_amount = int(raw_amount) if raw_amount is not None and str(raw_amount).isdigit() else None

    try:
        return await asyncio.to_thread(
            licensing_store.mark_order_paid_sync,
            order_code,
            paid_amount,
            "Thanh toán webhook tự động",
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# Admin API (/api/admin/* — protected by ADMIN_ACCESS_TOKEN)
# ---------------------------------------------------------------------------

_admin_stats_cache: Tuple[float, Optional[dict]] = (0.0, None)


@admin_router.get("/stats")
async def api_admin_stats() -> dict:
    global _admin_stats_cache
    now = time.monotonic()
    cached_at, cached_payload = _admin_stats_cache
    if cached_payload is not None and now - cached_at < 2.5:
        return cached_payload
    payload = await asyncio.to_thread(licensing_store.admin_stats_sync, time.time() - _START_TIME)
    _admin_stats_cache = (now, payload)
    return payload


@admin_router.get("/devices")
async def api_admin_list_devices(
    q: str = Query(""),
    limit: int = Query(100, ge=1, le=500),
) -> dict:
    devices = await asyncio.to_thread(licensing_store.admin_list_devices_sync, q, limit)
    return {"devices": devices}


@admin_router.get("/devices/{device_id}/history")
async def api_admin_device_history(
    device_id: str,
    limit: int = Query(100, ge=1, le=300),
) -> dict:
    clean_id = sanitize_device_id(device_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="device_id không hợp lệ.")
    return await asyncio.to_thread(
        licensing_store.admin_get_listening_history_sync,
        clean_id,
        None,
        limit,
    )


@admin_router.get("/accounts/history")
async def api_admin_account_history(
    email: str = Query(..., min_length=3),
    limit: int = Query(100, ge=1, le=300),
) -> dict:
    return await asyncio.to_thread(
        licensing_store.admin_get_listening_history_sync,
        None,
        email.strip(),
        limit,
    )


@admin_router.patch("/devices/{device_id}")
async def api_admin_update_device(device_id: str, payload: AdminUpdateDevicePayload) -> dict:
    clean_id = sanitize_device_id(device_id)
    if not clean_id:
        raise HTTPException(status_code=400, detail="device_id không hợp lệ.")
    try:
        updated = await asyncio.to_thread(
            licensing_store.admin_update_device_sync,
            clean_id,
            payload.plan,
            payload.extend_days,
            payload.is_blocked,
            payload.device_name,
        )
        return {"device": updated}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@admin_router.get("/keys")
async def api_admin_list_keys(
    q: str = Query(""),
    status: str = Query(""),
    limit: int = Query(150, ge=1, le=500),
) -> dict:
    keys = await asyncio.to_thread(licensing_store.admin_list_keys_sync, q, status, limit)
    return {"keys": keys}


@admin_router.post("/keys")
async def api_admin_create_keys(payload: AdminCreateKeysPayload) -> dict:
    try:
        keys = await asyncio.to_thread(
            licensing_store.admin_create_keys_sync,
            payload.plan_type,
            payload.quantity,
            payload.max_devices,
            payload.note,
            payload.assigned_device_id,
            payload.auto_activate,
        )
        return {"keys": keys}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@admin_router.post("/keys/{code}/revoke")
async def api_admin_revoke_key(code: str) -> dict:
    try:
        updated = await asyncio.to_thread(licensing_store.admin_revoke_key_sync, code)
        return {"key": updated}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@admin_router.post("/orders/{order_code}/mark-paid")
async def api_admin_mark_order_paid(order_code: str) -> dict:
    try:
        return await asyncio.to_thread(
            licensing_store.mark_order_paid_sync,
            order_code,
            None,
            "Admin xác nhận thanh toán",
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@protected_router.post("/cache/clear")
def api_clear_cache() -> dict:
    clear_all_caches()
    clear_youtube_caches()
    clear_home_cache()
    return {"cleared": True}


app.include_router(public_router)
app.include_router(public_router, prefix="/api")
app.include_router(protected_router)
app.include_router(protected_router, prefix="/api")
app.include_router(admin_router)
app.include_router(admin_router, prefix="/api")


# Serve built Vite PWA (`frontend/dist`) with strict no-cache on entry files & immutable cache on hashed assets
_NO_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
}


class ImmutableStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


@app.api_route("/version.json", methods=["GET", "HEAD"])
async def serve_version_json():
    return JSONResponse(_read_app_version_info(), headers=_NO_CACHE_HEADERS)


_DIST_DIR = _ROOT_DIR / "frontend" / "dist"
if _DIST_DIR.is_dir():
    if (_DIST_DIR / "assets").is_dir():
        app.mount("/assets", ImmutableStaticFiles(directory=str(_DIST_DIR / "assets")), name="assets")
    if (_DIST_DIR / "icons").is_dir():
        app.mount("/icons", StaticFiles(directory=str(_DIST_DIR / "icons")), name="icons")

    @app.api_route("/manifest.webmanifest", methods=["GET", "HEAD"])
    async def serve_manifest():
        manifest_path = _DIST_DIR / "manifest.webmanifest"
        if manifest_path.is_file():
            return FileResponse(
                str(manifest_path),
                media_type="application/manifest+json",
                headers=_NO_CACHE_HEADERS,
            )
        raise HTTPException(status_code=404)

    @app.api_route("/manifest.json", methods=["GET", "HEAD"])
    async def serve_manifest_json():
        manifest_path = _DIST_DIR / "manifest.json"
        if manifest_path.is_file():
            return FileResponse(
                str(manifest_path),
                media_type="application/manifest+json",
                headers=_NO_CACHE_HEADERS,
            )
        raise HTTPException(status_code=404)

    @app.api_route("/sw.js", methods=["GET", "HEAD"])
    @app.api_route("/binmusic-sw.js", methods=["GET", "HEAD"])
    async def serve_sw(request: Request):
        sw_path = _DIST_DIR / request.url.path.lstrip("/")
        if sw_path.is_file():
            return FileResponse(
                str(sw_path),
                media_type="application/javascript",
                headers={
                    "Service-Worker-Allowed": "/",
                    **_NO_CACHE_HEADERS,
                },
            )
        raise HTTPException(status_code=404)

    @app.api_route("/apple-touch-icon.png", methods=["GET", "HEAD"])
    async def serve_apple_touch_icon():
        icon_path = _DIST_DIR / "apple-touch-icon.png"
        if icon_path.is_file():
            return FileResponse(
                str(icon_path),
                media_type="image/png",
                headers={"Cache-Control": "public, max-age=86400"},
            )
        raise HTTPException(status_code=404)

    @app.api_route("/apple-touch-icon-precomposed.png", methods=["GET", "HEAD"])
    async def serve_apple_touch_icon_precomposed():
        icon_path = _DIST_DIR / "apple-touch-icon-precomposed.png"
        if icon_path.is_file():
            return FileResponse(
                str(icon_path),
                media_type="image/png",
                headers={"Cache-Control": "public, max-age=86400"},
            )
        raise HTTPException(status_code=404)

    @app.api_route("/favicon.png", methods=["GET", "HEAD"])
    @app.api_route("/favicon.ico", methods=["GET", "HEAD"])
    async def serve_favicon():
        icon_path = _DIST_DIR / "favicon.png"
        if icon_path.is_file():
            return FileResponse(
                str(icon_path),
                media_type="image/png",
                headers={"Cache-Control": "public, max-age=86400"},
            )
        raise HTTPException(status_code=404)

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"])
    async def serve_spa(full_path: str):
        if full_path in ("api", "stream", "audio") or full_path.startswith(("api/", "stream/", "audio/")):
            raise HTTPException(status_code=404)
        candidate = _DIST_DIR / full_path
        if full_path and candidate.is_file():
            media_type, _ = mimetypes.guess_type(str(candidate))
            return FileResponse(str(candidate), media_type=media_type)
        return FileResponse(
            str(_DIST_DIR / "index.html"),
            media_type="text/html",
            headers=_NO_CACHE_HEADERS,
        )
