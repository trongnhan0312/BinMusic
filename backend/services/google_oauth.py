"""Google web OAuth and YouTube Data API v3 for browser sessions."""

import asyncio
import base64
import hashlib
import hmac
import logging
import os
import secrets
import time
from dataclasses import dataclass, field
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response

try:
    from backend.services.cache_store import SingleFlight, TTLCache
    from backend.youtube_service import _make_track_item, _parse_iso8601_duration, build_oauth_user_sections, compose_account_music_home, fetch_account_music_home, validate_video_id
except ImportError:
    from services.cache_store import SingleFlight, TTLCache
    from youtube_service import _make_track_item, _parse_iso8601_duration, build_oauth_user_sections, compose_account_music_home, fetch_account_music_home, validate_video_id

logger = logging.getLogger("binmusic.google_oauth")
STATE_COOKIE = "binmusic_google_state"
SESSION_COOKIE = "binmusic_google_session"
CALLBACK_PATH = "/api/auth/google/callback"
SESSION_TTL = 30 * 24 * 3600
YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.readonly"
TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
DATA_API = "https://www.googleapis.com/youtube/v3"
_token_refreshes = SingleFlight()
_google_home_cache: TTLCache[dict] = TTLCache(max_entries=500)


@dataclass(frozen=True)
class GoogleOAuthConfig:
    client_id: str
    client_secret: str = field(repr=False)
    public_url: str

    @property
    def redirect_uri(self) -> str:
        return self.public_url + CALLBACK_PATH


def get_google_config() -> GoogleOAuthConfig:
    config = GoogleOAuthConfig(
        os.getenv("GOOGLE_CLIENT_ID", "").strip(),
        os.getenv("GOOGLE_CLIENT_SECRET", "").strip(),
        os.getenv("PUBLIC_BACKEND_URL", "").strip().rstrip("/"),
    )
    origin = urlsplit(config.public_url)
    if (
        not config.client_id or not config.client_secret or origin.scheme != "https"
        or not origin.hostname or origin.username or origin.password
        or origin.path or origin.query or origin.fragment
    ):
        raise HTTPException(503, "Google OAuth requires GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and an HTTPS PUBLIC_BACKEND_URL")
    return config


def _session_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def start_google_login(return_url: bool = False) -> Response:
    config = get_google_config()
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    query = urlencode({
        "client_id": config.client_id,
        "redirect_uri": config.redirect_uri,
        "response_type": "code",
        "access_type": "offline",
        "prompt": "consent",
        "scope": f"openid email profile {YOUTUBE_SCOPE}",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    })
    url = "https://accounts.google.com/o/oauth2/v2/auth?" + query
    response = JSONResponse({"url": url}) if return_url else RedirectResponse(url, status_code=303)
    response.set_cookie(STATE_COOKIE, f"{state}.{verifier}", max_age=600, path=CALLBACK_PATH,
                        secure=True, httponly=True, samesite="lax")
    response.headers["Cache-Control"] = "no-store"
    return response


async def finish_google_login(
    request: Request, store, code: str, state: str, device_id: str | None = None,
) -> Response:
    expected, _, verifier = request.cookies.get(STATE_COOKIE, "").partition(".")
    if not code or not expected or not verifier or not hmac.compare_digest(state.encode(), expected.encode()):
        raise HTTPException(400, "Google sign-in state expired or invalid")
    config = get_google_config()
    client = request.app.state.http_client
    try:
        exchange = await client.post(TOKEN_ENDPOINT, data={
            "grant_type": "authorization_code", "code": code, "code_verifier": verifier,
            "redirect_uri": config.redirect_uri, "client_id": config.client_id, "client_secret": config.client_secret,
        })
        exchange.raise_for_status()
        tokens = exchange.json()
        if not tokens.get("access_token") or YOUTUBE_SCOPE not in tokens.get("scope", "").split():
            raise HTTPException(403, "YouTube read-only permission was not granted")
        profile = await client.get("https://openidconnect.googleapis.com/v1/userinfo", headers={
            "Authorization": f"Bearer {tokens['access_token']}",
        })
        profile.raise_for_status()
        user = profile.json()
        email = str(user.get("email") or "").strip().lower()
        if not email or user.get("email_verified") is not True:
            raise HTTPException(403, "Google did not return a verified email address")
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Google web OAuth callback failed: %s", type(exc).__name__)
        raise HTTPException(502, "Google sign-in could not be completed") from exc

    session = secrets.token_urlsafe(32)
    if not await asyncio.to_thread(
        store.create_google_session, _session_hash(session), email, config.client_id, tokens,
        user.get("name"), user.get("picture"), SESSION_TTL, device_id, request.headers.get("user-agent", ""),
    ):
        raise HTTPException(403, "Google did not grant offline access. Sign in again and approve consent.")
    response = RedirectResponse(config.public_url + "/?google_signed_in=1", status_code=303)
    response.delete_cookie(STATE_COOKIE, path=CALLBACK_PATH, secure=True, httponly=True, samesite="lax")
    response.set_cookie(SESSION_COOKIE, session, max_age=SESSION_TTL, secure=True, httponly=True, samesite="lax")
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


async def get_google_session(request: Request, store) -> dict | None:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    try:
        config = get_google_config()
    except HTTPException:
        return None
    return await asyncio.to_thread(store.get_google_session, _session_hash(token), config.client_id)


async def end_google_session(request: Request, response: Response, store) -> None:
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        await asyncio.to_thread(store.delete_google_session, _session_hash(token))
        response.delete_cookie(SESSION_COOKIE, secure=True, httponly=True, samesite="lax")


async def _refresh_session(request: Request, store, account: dict) -> dict:
    config = get_google_config()

    async def refresh() -> dict:
        current = await get_google_session(request, store)
        if not current:
            raise HTTPException(401, "Google session expired")
        if current["access_token"] != account["access_token"] and current["expires_at"] > time.time() + 60:
            return current
        response = await request.app.state.http_client.post(TOKEN_ENDPOINT, data={
            "grant_type": "refresh_token", "refresh_token": current["refresh_token"],
            "client_id": config.client_id, "client_secret": config.client_secret,
        })
        if response.status_code in (400, 401):
            try:
                err_code = response.json().get("error")
            except Exception:
                err_code = None
            if err_code == "invalid_grant":
                raw_cookie = request.cookies.get(SESSION_COOKIE)
                if raw_cookie:
                    await asyncio.to_thread(store.delete_google_session, _session_hash(raw_cookie))
                raise HTTPException(401, "Google authorization expired. Sign in again.")
        response.raise_for_status()
        tokens = response.json()
        if not tokens.get("access_token"):
            raise HTTPException(502, "Google did not return a renewed access token")
        await asyncio.to_thread(store.refresh_google_session_tokens, current, tokens)
        updated = await get_google_session(request, store)
        if not updated:
            raise HTTPException(401, "Google session expired")
        return updated

    renewed = await _token_refreshes.do(f"{config.client_id}:{account['email']}", refresh)
    current = await get_google_session(request, store)
    if not current or current["email"] != renewed["email"]:
        raise HTTPException(401, "Google session expired")
    return current


async def get_youtube_access_token(request: Request, store) -> str | None:
    account = await get_google_session(request, store)
    if not account:
        return None
    try:
        if account["expires_at"] <= time.time() + 60:
            account = await _refresh_session(request, store, account)
        return account["access_token"]
    except (HTTPException, httpx.HTTPError, ValueError):
        return None


def _activity_video_ids(items: list[dict]) -> list[str]:
    ids = []
    for item in items:
        for details in (item.get("contentDetails") or {}).values():
            resource = details.get("resourceId") or {}
            video_id = validate_video_id(details.get("videoId") or resource.get("videoId"))
            if video_id and video_id not in ids:
                ids.append(video_id)
    return ids


def _music_tracks(items: list[dict]) -> list[dict]:
    tracks = []
    for item in items:
        snippet = item.get("snippet") or {}
        video_id = validate_video_id(item.get("id"))
        if not video_id or str(snippet.get("categoryId")) != "10" or snippet.get("liveBroadcastContent") == "live":
            continue
        thumbnails = snippet.get("thumbnails") or {}
        tracks.append({
            "videoID": video_id, "title": snippet.get("title") or video_id,
            "channelName": snippet.get("channelTitle") or "YouTube",
            "categoryId": "10",
            "duration": _parse_iso8601_duration((item.get("contentDetails") or {}).get("duration")),
            "thumbnailURL": (thumbnails.get("high") or thumbnails.get("medium") or {}).get("url")
            or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        })
    return tracks


async def fetch_google_home(
    request: Request, store, account: dict, refresh: bool = False,
    listening_history: list[dict] | None = None,
) -> dict:
    identity = f"google:{account['client_id']}:{account['email']}"
    if refresh:
        _google_home_cache.delete(identity)
    elif cached := _google_home_cache.get(identity):
        return cached
    client = request.app.state.http_client
    renewed = account["expires_at"] <= time.time() + 60
    if renewed:
        account = await _refresh_session(request, store, account)
    refresh_task = None
    unavailable = []

    async def get(resource: str, params: dict) -> list[dict]:
        nonlocal refresh_task
        try:
            token = account["access_token"]
            response = await client.get(
                f"{DATA_API}/{resource}", params=params, headers={"Authorization": f"Bearer {token}"},
            )
            if response.status_code == 401 and not renewed:
                if refresh_task is None:
                    refresh_task = asyncio.create_task(_refresh_session(request, store, account))
                refreshed = await refresh_task
                response = await client.get(
                    f"{DATA_API}/{resource}", params=params,
                    headers={"Authorization": f"Bearer {refreshed['access_token']}"},
                )
            response.raise_for_status()
            return response.json().get("items") or []
        except (httpx.HTTPError, HTTPException, ValueError) as exc:
            unavailable.append(resource)
            logger.warning("YouTube Home source %s failed: %s", resource, type(exc).__name__)
            return []

    parts = "snippet,contentDetails"
    likes, activities, playlists, subscriptions = await asyncio.gather(
        get("videos", {"part": parts, "myRating": "like", "maxResults": 30}),
        get("activities", {"part": parts, "mine": "true", "maxResults": 30}),
        get("playlists", {"part": parts, "mine": "true", "maxResults": 16}),
        get("subscriptions", {"part": "snippet", "mine": "true", "maxResults": 12}),
    )
    ids = _activity_video_ids(activities)[:50]
    activity_items = await get("videos", {"part": parts, "id": ",".join(ids)}) if ids else []
    activity_tracks = {track["videoID"]: track for track in _music_tracks(activity_items)}
    by_id = {}
    for track in [*(activity_tracks[vid] for vid in ids if vid in activity_tracks), *_music_tracks(likes)]:
        by_id.setdefault(track["videoID"], track)
    tracks = list(by_id.values())[:30]
    sections = []
    if tracks:
        sections.append({
            "id": "video-youtube-account-music", "title": "Đề xuất cho bạn",
            "items": [_make_track_item(track) for track in tracks],
        })
    sections.extend(await build_oauth_user_sections(
        None, {"items": playlists}, {"items": subscriptions},
    ))
    active = await refresh_task if refresh_task is not None and not refresh_task.exception() else account
    music_sections, continued = await fetch_account_music_home(active["access_token"], identity, refresh)
    sections, tracks = compose_account_music_home(
        music_sections, sections, _music_tracks(likes), identity, refresh, continued, listening_history,
    )
    result = {
        "sections": sections, "recommendations": tracks, "trending": tracks, "continuationToken": None,
        "personalized": bool(sections),
        "feed_source": "youtube_music_personalized" if music_sections and tracks else "youtube_account_personalized",
        "recommendation_source": "youtube_music_innertube" if music_sections and tracks else "youtube_data_api_v3", "cookieExpired": False,
        "fallback_reason": (
            "youtube_data_api_unavailable: " + ", ".join(dict.fromkeys(unavailable))
            if unavailable else None if sections else "empty_account_history"
        ),
    }
    if sections and not unavailable and music_sections:
        _google_home_cache.set(identity, result, 600)
    return result
