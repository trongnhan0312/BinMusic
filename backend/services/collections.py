"""
Zero-cost Spotify-style Featured Collections & Albums for BinMusic.
Combines:
  1. Deezer Public API (no API key required) — square high-res artwork & rich curated playlists
  2. YouTube Music Curated Playlists (InnerTube WEB_REMIX, no API key required) — genre-pure VN collections
"""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, List, Optional, Set, Tuple

import httpx

from backend.services.cache_store import SingleFlight, TTLCache, persistent_cache

logger = logging.getLogger("binmusic.collections")

DEEZER_API_BASE = "https://api.deezer.com"
FEATURED_COLLECTIONS_TTL = 60 * 60  # 60 minutes
COLLECTION_DETAIL_TTL = 30 * 60  # 30 minutes

_featured_cache: TTLCache[List[dict]] = TTLCache(max_entries=10)
_featured_sf = SingleFlight()
_detail_cache: TTLCache[dict] = TTLCache(max_entries=80)
_detail_sf = SingleFlight()

_http_client: Optional[httpx.AsyncClient] = None

_DEEZER_TOPICS: List[Tuple[str, str]] = [
    ("Nhạc Trẻ V-Pop", "V-Pop chọn lọc"),
    ("Nhạc Việt Chill", "Nhạc Việt Chill & Thư giãn"),
    ("Ballad Việt", "Ballad Việt sâu lắng"),
    ("Remix Việt", "Nhạc Remix & Vinahouse"),
    ("Top Hits Vietnam", "Hits nổi bật tại Việt Nam"),
    ("US-UK Hits", "US-UK Pop Hits quốc tế"),
    ("Lofi Chill", "Lofi Chill & Tập trung"),
]

_MIXED_CHART_RE = re.compile(
    r"(?:\btop\s*(?:20|100)\b|\bglobal\s*charts?\b|\bbảng\s*xếp\s*hạng\b|\bvideo\s*nhạc\s*hàng\s*đầu\b)",
    re.IGNORECASE,
)


def _get_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(8.0, connect=4.0),
            limits=httpx.Limits(max_connections=30, max_keepalive_connections=15),
        )
    return _http_client


def _norm_title(text: str) -> str:
    return " ".join(re.sub(r"[^\w\s]", " ", (text or "").lower()).split())


async def _fetch_deezer_topic(query: str, fallback_sub: str) -> List[dict]:
    client = _get_client()
    try:
        resp = await client.get(
            f"{DEEZER_API_BASE}/search/playlist",
            params={"q": query, "limit": 5},
            timeout=7.0,
        )
        if resp.status_code != 200:
            return []
        data = (resp.json() or {}).get("data") or []
        out: List[dict] = []
        for pl in data:
            if not isinstance(pl, dict):
                continue
            pid = pl.get("id")
            title = str(pl.get("title") or "").strip()
            nb_tracks = int(pl.get("nb_tracks") or 0)
            thumb = str(pl.get("picture_xl") or pl.get("picture_big") or pl.get("picture_medium") or "").strip()
            if not pid or not title or not thumb or nb_tracks < 12:
                continue
            if _MIXED_CHART_RE.search(title):
                continue
            curator = str(((pl.get("user") or {}).get("name")) or "").strip()
            subtitle = f"{curator} • {nb_tracks} bài hát" if curator else f"{fallback_sub} • {nb_tracks} bài hát"
            out.append(
                {
                    "id": f"dz_{pid}",
                    "browseId": None,
                    "playlistId": f"dz_{pid}",
                    "title": title,
                    "subtitle": subtitle,
                    "thumbnail": thumb,
                    "thumbnailURL": thumb,
                    "track_count": nb_tracks,
                    "isCollection": True,
                    "source": "deezer",
                }
            )
            if len(out) >= 2:
                break
        return out
    except Exception as exc:
        logger.debug("Deezer topic fetch failed (%s): %s", query, exc)
        return []


async def fetch_featured_collections(
    limit: int = 12,
    force_refresh: bool = False,
) -> List[dict]:
    """
    Fetches 10-12 curated Spotify-style collections combining Deezer Public API (dz_)
    and YouTube Music Curated Playlists (ytm_). Zero API keys required.
    Cached 60 minutes in RAM with Singleflight.
    """
    if not force_refresh:
        cached = _featured_cache.get("featured_collections_v1")
        if cached is not None:
            return cached[:limit]
    else:
        _featured_cache.delete("featured_collections_v1")

    async def _load() -> List[dict]:
        from backend.youtube_service import fetch_home_collections as fetch_ytm_collections

        deezer_tasks = [_fetch_deezer_topic(q, sub) for q, sub in _DEEZER_TOPICS]
        ytm_task = fetch_ytm_collections(limit=6, force_refresh=force_refresh)

        all_results = await asyncio.gather(*deezer_tasks, ytm_task, return_exceptions=True)
        deezer_buckets = all_results[:-1]
        ytm_raw = all_results[-1]

        # Build Deezer list via round-robin across topics (up to 8 diverse playlists)
        seen_ids: Set[str] = set()
        seen_titles: Set[str] = set()
        deezer_list: List[dict] = []

        for depth in range(2):
            for bucket in deezer_buckets:
                if not isinstance(bucket, list) or depth >= len(bucket):
                    continue
                item = bucket[depth]
                cid = item["id"]
                tnorm = _norm_title(item["title"])
                if cid in seen_ids or (tnorm and tnorm in seen_titles):
                    continue
                seen_ids.add(cid)
                if tnorm:
                    seen_titles.add(tnorm)
                deezer_list.append(item)
                if len(deezer_list) >= 9:
                    break
            if len(deezer_list) >= 9:
                break

        # Add 3-4 YouTube Music curated playlists prefixed with ytm_
        ytm_list: List[dict] = []
        if isinstance(ytm_raw, list):
            for raw in ytm_raw:
                raw_id = str(raw.get("id") or "").strip()
                title = str(raw.get("title") or "").strip()
                tnorm = _norm_title(title)
                if not raw_id or not title or (tnorm and tnorm in seen_titles):
                    continue
                if _MIXED_CHART_RE.search(title):
                    continue
                ytm_id = raw_id if raw_id.startswith("ytm_") else f"ytm_{raw_id}"
                if ytm_id in seen_ids:
                    continue
                seen_ids.add(ytm_id)
                if tnorm:
                    seen_titles.add(tnorm)
                ytm_list.append(
                    {
                        **raw,
                        "id": ytm_id,
                        "playlistId": ytm_id,
                        "isCollection": True,
                        "source": "youtube_music",
                    }
                )
                if len(ytm_list) >= 4:
                    break

        # Interleave Deezer & YouTube Music smoothly (2 Deezer : 1 YTM) -> 10-12 diverse cards
        merged: List[dict] = []
        di = 0
        yi = 0
        while len(merged) < 12 and (di < len(deezer_list) or yi < len(ytm_list)):
            for _ in range(2):
                if di < len(deezer_list) and len(merged) < 12:
                    merged.append(deezer_list[di])
                    di += 1
            if yi < len(ytm_list) and len(merged) < 12:
                merged.append(ytm_list[yi])
                yi += 1

        if merged:
            _featured_cache.set("featured_collections_v1", merged, FEATURED_COLLECTIONS_TTL)
        return merged

    result = await _featured_sf.do("featured_collections_v1", _load)
    return result[:limit]


async def fetch_featured_collection_detail(collection_id: str) -> dict:
    """
    Fetches full album/collection metadata & tracks for dz_ (Deezer) or ytm_ (YouTube Music) collections.
    Cached 30 minutes in RAM.
    """
    clean_id = (collection_id or "").strip()
    if not clean_id:
        raise ValueError("Invalid collection ID")

    if clean_id.startswith("dz_"):
        deezer_id = clean_id[3:]
        cached = _detail_cache.get(clean_id)
        if cached is not None:
            return cached

        async def _load_deezer() -> dict:
            client = _get_client()
            resp = await client.get(f"{DEEZER_API_BASE}/playlist/{deezer_id}", timeout=9.0)
            if resp.status_code != 200:
                raise RuntimeError(f"Deezer playlist fetch failed: HTTP {resp.status_code}")
            pl = resp.json() or {}
            if pl.get("error"):
                raise RuntimeError(f"Deezer API error: {pl['error']}")

            title = str(pl.get("title") or "Tuyển tập Deezer").strip()
            curator = str(((pl.get("creator") or {}).get("name")) or "Deezer").strip()
            nb_tracks = int(pl.get("nb_tracks") or 0)
            thumb = str(pl.get("picture_xl") or pl.get("picture_big") or pl.get("picture_medium") or "").strip()
            desc = str(pl.get("description") or "").strip()
            subtitle = desc[:140] if desc else f"{curator} • {nb_tracks} bài hát"

            raw_tracks = ((pl.get("tracks") or {}).get("data")) or []
            tracks: List[dict] = []
            seen_tids: Set[str] = set()
            for tr in raw_tracks[:60]:
                if not isinstance(tr, dict):
                    continue
                tid = tr.get("id")
                tr_title = str(tr.get("title_short") or tr.get("title") or "").strip()
                if not tid or not tr_title:
                    continue
                source_id = f"dz_track_{tid}"
                if source_id in seen_tids:
                    continue
                seen_tids.add(source_id)

                artist_name = str(((tr.get("artist") or {}).get("name")) or "Unknown Artist").strip()
                album_obj = tr.get("album") or {}
                album_title = str(album_obj.get("title") or "").strip()
                tr_thumb = str(
                    album_obj.get("cover_xl")
                    or album_obj.get("cover_big")
                    or album_obj.get("cover_medium")
                    or thumb
                ).strip()
                dur_sec = max(0, int(tr.get("duration") or 0))

                # Check permanent SQLite track_mappings -> instant 0ms playback if already mapped!
                mapped_yt = await asyncio.to_thread(persistent_cache.get_track_mapping, source_id)
                tracks.append(
                    {
                        "videoID": mapped_yt or source_id,
                        "sourceTrackId": source_id,
                        "needsResolve": not bool(mapped_yt),
                        "title": tr_title,
                        "channelName": artist_name,
                        "album": album_title,
                        "duration": dur_sec,
                        "thumbnailURL": tr_thumb,
                        "source": "deezer",
                    }
                )

            detail = {
                "id": clean_id,
                "browseId": None,
                "playlistId": clean_id,
                "title": title,
                "subtitle": subtitle,
                "thumbnail": thumb or (tracks[0]["thumbnailURL"] if tracks else ""),
                "thumbnailURL": thumb or (tracks[0]["thumbnailURL"] if tracks else ""),
                "track_count": len(tracks) or nb_tracks,
                "source": "deezer",
                "tracks": tracks,
            }
            if tracks:
                _detail_cache.set(clean_id, detail, COLLECTION_DETAIL_TTL)
            return detail

        return await _detail_sf.do(clean_id, _load_deezer)

    # YouTube Music curated playlist (ytm_...) or raw YouTube playlist ID
    from backend.youtube_service import fetch_collection_detail as fetch_ytm_detail

    raw_ytm_id = clean_id[4:] if clean_id.startswith("ytm_") else clean_id
    detail = await fetch_ytm_detail(raw_ytm_id)
    return {**detail, "id": clean_id, "source": "youtube_music"}
