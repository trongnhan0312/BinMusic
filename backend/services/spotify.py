"""
Spotify API integration (Client Credentials Flow) for BinMusic Featured Collections & Albums.
Reads SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET from environment (.env).
Falls back gracefully when credentials are not configured.
"""

from __future__ import annotations

import asyncio
import base64
import html
import logging
import os
import re
import time
from typing import Any, Dict, List, Optional, Set, Tuple

import httpx

from backend.services.cache_store import SingleFlight, TTLCache, persistent_cache

logger = logging.getLogger("binmusic.spotify")

SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
SPOTIFY_API_BASE = "https://api.spotify.com/v1"

SPOTIFY_COLLECTIONS_TTL = 60 * 60  # 60 minutes
SPOTIFY_DETAIL_TTL = 30 * 60  # 30 minutes

_token_cache: Dict[str, Any] = {"access_token": None, "expires_at": 0.0}
_token_sf = SingleFlight()
_sp_collections_cache: TTLCache[List[dict]] = TTLCache(max_entries=10)
_sp_collections_sf = SingleFlight()
_sp_detail_cache: TTLCache[dict] = TTLCache(max_entries=64)
_sp_detail_sf = SingleFlight()
_missing_creds_logged = False

_http_client: Optional[httpx.AsyncClient] = None

_SPOTIFY_VN_QUERIES: List[Tuple[str, str]] = [
    ("Hot Hits Vietnam", "V-Pop nổi bật tại Việt Nam"),
    ("V-Pop", "Tuyển tập V-Pop chọn lọc"),
    ("Thiên Hạ Nghe Gì", "Những bản nhạc đang được nghe nhiều"),
    ("Ballad Việt", "Ballad Việt sâu lắng"),
    ("Remix Việt", "Nhạc Remix & Vinahouse sôi động"),
    ("Indie Việt", "Indie & Chill Việt Nam"),
    ("Top 50 - Vietnam", "Top bài hát phổ biến tại Việt Nam"),
    ("US-UK Hits", "US-UK Pop Hits quốc tế"),
]

_HTML_TAG_RE = re.compile(r"<[^>]+>")


def _get_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(10.0, connect=4.0),
            limits=httpx.Limits(max_connections=30, max_keepalive_connections=15),
        )
    return _http_client


def is_spotify_configured() -> bool:
    cid = (os.getenv("SPOTIFY_CLIENT_ID") or "").strip()
    secret = (os.getenv("SPOTIFY_CLIENT_SECRET") or "").strip()
    return bool(cid and secret)


def _clean_spotify_desc(raw: Optional[str]) -> str:
    if not raw:
        return ""
    cleaned = _HTML_TAG_RE.sub("", html.unescape(raw)).strip()
    cleaned = " ".join(cleaned.split())
    return cleaned[:160]


def _pick_best_image(images: Any) -> str:
    if not isinstance(images, list) or not images:
        return ""
    valid = [im for im in images if isinstance(im, dict) and im.get("url")]
    if not valid:
        return ""
    # Prefer medium-high square art (~300-640px)
    valid.sort(key=lambda im: int(im.get("width") or 0), reverse=True)
    return str(valid[0]["url"])


async def _get_spotify_token() -> Optional[str]:
    global _missing_creds_logged
    cid = (os.getenv("SPOTIFY_CLIENT_ID") or "").strip()
    secret = (os.getenv("SPOTIFY_CLIENT_SECRET") or "").strip()
    if not cid or not secret:
        if not _missing_creds_logged:
            _missing_creds_logged = True
            logger.warning(
                "SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET chưa được cấu hình trong backend/.env "
                "— tạm giữ nguồn Tuyển tập dự phòng."
            )
        return None

    now = time.time()
    if _token_cache["access_token"] and now < float(_token_cache["expires_at"]) - 60:
        return str(_token_cache["access_token"])

    async def _refresh() -> Optional[str]:
        creds = base64.b64encode(f"{cid}:{secret}".encode("utf-8")).decode("ascii")
        client = _get_client()
        try:
            resp = await client.post(
                SPOTIFY_TOKEN_URL,
                headers={
                    "Authorization": f"Basic {creds}",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                data={"grant_type": "client_credentials"},
                timeout=8.0,
            )
            if resp.status_code != 200:
                logger.warning("Spotify token request failed: HTTP %s", resp.status_code)
                return None
            payload = resp.json()
            token = payload.get("access_token")
            expires_in = int(payload.get("expires_in") or 3600)
            if token:
                _token_cache["access_token"] = token
                _token_cache["expires_at"] = time.time() + expires_in
                return str(token)
        except Exception as exc:
            logger.warning("Spotify token error: %s", exc)
        return None

    return await _token_sf.do("spotify_token", _refresh)


async def fetch_spotify_featured_collections(
    limit: int = 12,
    force_refresh: bool = False,
) -> Optional[List[dict]]:
    """
    Fetches 10-12 featured Spotify playlists/albums for Vietnam (market=VN).
    Cached 60 minutes in RAM with Singleflight. Returns None if Spotify is unconfigured or unavailable.
    """
    if not is_spotify_configured():
        await _get_spotify_token()  # logs clear warning once
        return None

    if not force_refresh:
        cached = _sp_collections_cache.get("vn_spotify_collections")
        if cached is not None:
            return cached[:limit]
    else:
        _sp_collections_cache.delete("vn_spotify_collections")

    async def _load() -> Optional[List[dict]]:
        token = await _get_spotify_token()
        if not token:
            return None

        client = _get_client()
        headers = {"Authorization": f"Bearer {token}"}

        async def _search_topic(query: str, fallback_sub: str) -> List[dict]:
            try:
                resp = await client.get(
                    f"{SPOTIFY_API_BASE}/search",
                    params={
                        "q": query,
                        "type": "playlist",
                        "market": "VN",
                        "limit": 4,
                    },
                    headers=headers,
                    timeout=8.0,
                )
                if resp.status_code != 200:
                    return []
                items = ((resp.json() or {}).get("playlists") or {}).get("items") or []
                out: List[dict] = []
                for pl in items:
                    if not isinstance(pl, dict):
                        continue
                    pid = str(pl.get("id") or "").strip()
                    name = str(pl.get("name") or "").strip()
                    thumb = _pick_best_image(pl.get("images"))
                    total = int(((pl.get("tracks") or {}).get("total")) or 0)
                    if not pid or not name or not thumb or (total > 0 and total < 8):
                        continue
                    desc = _clean_spotify_desc(pl.get("description"))
                    owner = str(((pl.get("owner") or {}).get("display_name")) or "").strip()
                    subtitle = desc or (f"Spotify • {owner}" if owner else fallback_sub)
                    is_official = owner.lower() == "spotify"
                    out.append(
                        {
                            "id": f"sp_{pid}",
                            "browseId": None,
                            "playlistId": f"sp_{pid}",
                            "title": name,
                            "subtitle": subtitle,
                            "thumbnail": thumb,
                            "thumbnailURL": thumb,
                            "track_count": total or None,
                            "isCollection": True,
                            "source": "spotify",
                            "_official": is_official,
                        }
                    )
                # Prefer official Spotify editorial playlists first
                out.sort(key=lambda x: (0 if x.get("_official") else 1))
                return out[:2]
            except Exception:
                return []

        buckets = await asyncio.gather(
            *(_search_topic(q, sub) for q, sub in _SPOTIFY_VN_QUERIES),
            return_exceptions=True,
        )

        seen_ids: Set[str] = set()
        seen_titles: Set[str] = set()
        collected: List[dict] = []

        for depth in range(2):
            for bucket in buckets:
                if not isinstance(bucket, list) or depth >= len(bucket):
                    continue
                item = dict(bucket[depth])
                item.pop("_official", None)
                cid = item["id"]
                tnorm = " ".join(item["title"].lower().split())
                if cid in seen_ids or tnorm in seen_titles:
                    continue
                seen_ids.add(cid)
                seen_titles.add(tnorm)
                collected.append(item)
                if len(collected) >= 16:
                    break
            if len(collected) >= 16:
                break

        if collected:
            _sp_collections_cache.set("vn_spotify_collections", collected, SPOTIFY_COLLECTIONS_TTL)
            return collected
        return None

    result = await _sp_collections_sf.do("vn_spotify_collections", _load)
    return result[:limit] if result else None


async def fetch_spotify_collection_detail(collection_id: str) -> dict:
    """
    Fetches full Spotify playlist metadata & tracks (market=VN, limit=50).
    Automatically attaches cached YouTube video_id from SQLite when already mapped.
    Cached 30 minutes in RAM.
    """
    raw_id = (collection_id or "").strip()
    sp_id = raw_id[3:] if raw_id.startswith("sp_") else raw_id
    if not sp_id:
        raise ValueError("Invalid Spotify playlist ID")

    cached = _sp_detail_cache.get(sp_id)
    if cached is not None:
        return cached

    async def _load() -> dict:
        token = await _get_spotify_token()
        if not token:
            raise RuntimeError("Spotify API chưa được cấu hình (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET)")

        client = _get_client()
        headers = {"Authorization": f"Bearer {token}"}

        meta_resp, tracks_resp = await asyncio.gather(
            client.get(
                f"{SPOTIFY_API_BASE}/playlists/{sp_id}",
                params={
                    "market": "VN",
                    "fields": "id,name,description,images,owner(display_name),tracks(total)",
                },
                headers=headers,
                timeout=8.0,
            ),
            client.get(
                f"{SPOTIFY_API_BASE}/playlists/{sp_id}/tracks",
                params={"market": "VN", "limit": 50},
                headers=headers,
                timeout=10.0,
            ),
        )

        if meta_resp.status_code != 200 and tracks_resp.status_code != 200:
            raise RuntimeError(f"Spotify playlist fetch failed: HTTP {meta_resp.status_code}")

        meta = meta_resp.json() if meta_resp.status_code == 200 else {}
        tracks_payload = tracks_resp.json() if tracks_resp.status_code == 200 else {}

        title = str(meta.get("name") or "Tuyển tập Spotify").strip()
        desc = _clean_spotify_desc(meta.get("description"))
        owner = str(((meta.get("owner") or {}).get("display_name")) or "Spotify").strip()
        subtitle = desc or f"Spotify • {owner}"
        thumb = _pick_best_image(meta.get("images"))

        tracks: List[dict] = []
        seen_sp_ids: Set[str] = set()
        for entry in tracks_payload.get("items") or []:
            tr = (entry or {}).get("track")
            if not isinstance(tr, dict):
                continue
            sp_track_id = str(tr.get("id") or "").strip()
            tr_name = str(tr.get("name") or "").strip()
            if not sp_track_id or not tr_name or sp_track_id in seen_sp_ids:
                continue
            seen_sp_ids.add(sp_track_id)

            artists = [
                str(a.get("name") or "").strip()
                for a in (tr.get("artists") or [])
                if isinstance(a, dict) and a.get("name")
            ]
            artist_str = ", ".join(artists) or "Spotify"
            album_obj = tr.get("album") or {}
            album_name = str(album_obj.get("name") or "").strip()
            tr_thumb = _pick_best_image(album_obj.get("images")) or thumb
            dur_ms = int(tr.get("duration_ms") or 0)
            dur_sec = max(0, int(round(dur_ms / 1000.0)))

            # Check permanent SQLite mapping -> 0ms playback if already mapped!
            mapped_yt_id = await asyncio.to_thread(
                persistent_cache.get_spotify_youtube_id, sp_track_id
            )
            tracks.append(
                {
                    "videoID": mapped_yt_id or f"sp_{sp_track_id}",
                    "spotifyTrackId": sp_track_id,
                    "needsResolve": not bool(mapped_yt_id),
                    "title": tr_name,
                    "channelName": artist_str,
                    "album": album_name,
                    "duration": dur_sec,
                    "thumbnailURL": tr_thumb,
                    "source": "spotify",
                }
            )

        detail = {
            "id": f"sp_{sp_id}",
            "browseId": None,
            "playlistId": f"sp_{sp_id}",
            "title": title,
            "subtitle": subtitle,
            "thumbnail": thumb or (tracks[0]["thumbnailURL"] if tracks else ""),
            "thumbnailURL": thumb or (tracks[0]["thumbnailURL"] if tracks else ""),
            "track_count": len(tracks),
            "source": "spotify",
            "tracks": tracks,
        }
        if tracks:
            _sp_detail_cache.set(sp_id, detail, SPOTIFY_DETAIL_TTL)
        return detail

    return await _sp_detail_sf.do(sp_id, _load)
