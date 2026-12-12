import asyncio
import json
import logging
import sqlite3
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Generic, Optional, Tuple, TypeVar

logger = logging.getLogger("binmusic.cache")

T = TypeVar("T")

LYRICS_PERSISTENT_TTL = 7 * 24 * 60 * 60  # 7 days
LYRICS_MISS_TTL = 12 * 60 * 60  # 12 hours for "not found" results
TRACK_META_PERSISTENT_TTL = 7 * 24 * 60 * 60  # 7 days

_BACKEND_DIR = Path(__file__).resolve().parent.parent
CACHE_DB_PATH = _BACKEND_DIR / "data" / "binmusic_cache.db"


def normalize_query(query: str) -> str:
    """Normalizes search query: lowercase, strip, collapse repeated whitespace."""
    return " ".join((query or "").strip().lower().split())


class TTLCache(Generic[T]):
    """Lightweight in-memory LRU + TTL cache."""

    def __init__(self, max_entries: int = 500) -> None:
        self._max_entries = max(16, max_entries)
        self._store: "OrderedDict[str, Tuple[T, float]]" = OrderedDict()

    def get(self, key: str) -> Optional[T]:
        entry = self._store.get(key)
        if entry is None:
            return None
        val, expires_at = entry
        if expires_at <= time.time():
            self._store.pop(key, None)
            return None
        self._store.move_to_end(key)
        return val

    def set(self, key: str, value: T, ttl_seconds: float) -> None:
        if ttl_seconds <= 0:
            return
        self._store[key] = (value, time.time() + ttl_seconds)
        self._store.move_to_end(key)
        while len(self._store) > self._max_entries:
            self._store.popitem(last=False)

    def delete(self, key: str) -> None:
        self._store.pop(key, None)

    def clear(self) -> None:
        self._store.clear()

    def size(self) -> int:
        now = time.time()
        expired = [k for k, (_, exp) in self._store.items() if exp <= now]
        for k in expired:
            self._store.pop(k, None)
        return len(self._store)


class SingleFlight:
    """Coalesces concurrent identical async requests into a single in-flight execution."""

    def __init__(self) -> None:
        self._in_flight: Dict[str, asyncio.Future] = {}

    async def do(self, key: str, coro_factory: Callable[[], Awaitable[T]]) -> T:
        existing = self._in_flight.get(key)
        if existing is not None and not existing.done():
            return await asyncio.shield(existing)

        task = asyncio.create_task(coro_factory())
        self._in_flight[key] = task

        def clear_finished(finished: asyncio.Task) -> None:
            if self._in_flight.get(key) is finished:
                self._in_flight.pop(key, None)
            if not finished.cancelled():
                finished.exception()

        task.add_done_callback(clear_finished)
        return await asyncio.shield(task)


class PersistentSQLiteCache:
    """SQLite-backed 7-day persistent cache for lyrics and track metadata (no audio files)."""

    def __init__(self, db_path: Path = CACHE_DB_PATH) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None

    def _get_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            self._db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self._db_path), check_same_thread=False, timeout=5.0)
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA busy_timeout=5000;")
            conn.execute("PRAGMA cache_size=-64000;")
            conn.execute("PRAGMA temp_store=MEMORY;")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS lyrics_cache (
                    cache_key TEXT PRIMARY KEY,
                    video_id TEXT,
                    payload TEXT NOT NULL,
                    expires_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            conn.execute("""
                CREATE TABLE IF NOT EXISTS lyric_user_offsets (
                    owner TEXT NOT NULL, video_id TEXT NOT NULL, offset_sec REAL NOT NULL,
                    PRIMARY KEY (owner, video_id)
                )
            """)
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_lyrics_video_id ON lyrics_cache(video_id)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_lyrics_expires ON lyrics_cache(expires_at)"
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS track_metadata_cache (
                    video_id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    expires_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_meta_expires ON track_metadata_cache(expires_at)"
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS stream_cache (
                    video_id TEXT PRIMARY KEY,
                    raw_video_id TEXT NOT NULL DEFAULT '',
                    url TEXT NOT NULL,
                    mime_type TEXT NOT NULL DEFAULT 'audio/mp4',
                    payload TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_stream_expires ON stream_cache(expires_at)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_stream_raw_vid ON stream_cache(raw_video_id)"
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS spotify_youtube_map (
                    spotify_track_id TEXT PRIMARY KEY,
                    youtube_video_id TEXT NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS track_mappings (
                    source_id TEXT PRIMARY KEY,
                    youtube_video_id TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                )
                """
            )
            conn.commit()
            self._conn = conn
        return self._conn

    def get_lyrics(self, cache_key: str, video_id: Optional[str] = None) -> Optional[dict]:
        now = time.time()
        with self._lock:
            try:
                conn = self._get_conn()
                row = conn.execute(
                    "SELECT payload, expires_at FROM lyrics_cache WHERE cache_key = ?",
                    (cache_key,),
                ).fetchone()
                if row is None and video_id:
                    row = conn.execute(
                        "SELECT payload, expires_at FROM lyrics_cache WHERE video_id = ? ORDER BY updated_at DESC LIMIT 1",
                        (video_id,),
                    ).fetchone()
                if row is None:
                    return None
                payload_str, expires_at = row
                if expires_at <= now:
                    conn.execute("DELETE FROM lyrics_cache WHERE cache_key = ?", (cache_key,))
                    conn.commit()
                    return None
                return json.loads(payload_str)
            except Exception as exc:
                logger.debug("SQLite get_lyrics error: %s", exc)
                return None

    def set_lyrics(
        self,
        cache_key: str,
        video_id: Optional[str],
        payload: dict,
        ttl_seconds: float = LYRICS_PERSISTENT_TTL,
    ) -> None:
        now = time.time()
        expires_at = now + ttl_seconds
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute(
                    """
                    INSERT INTO lyrics_cache (cache_key, video_id, payload, expires_at, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(cache_key) DO UPDATE SET
                        video_id = excluded.video_id,
                        payload = excluded.payload,
                        expires_at = excluded.expires_at,
                        updated_at = excluded.updated_at
                    """,
                    (cache_key, video_id or "", json.dumps(payload, ensure_ascii=False), expires_at, now),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite set_lyrics error: %s", exc)

    def get_lyric_offset(self, owner: str, video_id: str) -> Optional[float]:
        with self._lock:
            row = self._get_conn().execute(
                "SELECT offset_sec FROM lyric_user_offsets WHERE owner = ? AND video_id = ?",
                (owner, video_id),
            ).fetchone()
        return row[0] if row else None

    def set_lyric_offset(self, owner: str, video_id: str, offset_sec: float) -> None:
        with self._lock:
            conn = self._get_conn()
            with conn:
                conn.execute("""
                    INSERT INTO lyric_user_offsets (owner, video_id, offset_sec)
                    VALUES (?, ?, ?)
                    ON CONFLICT(owner, video_id) DO UPDATE SET offset_sec = excluded.offset_sec
                """, (owner, video_id, offset_sec))

    def get_track_metadata(self, video_id: str) -> Optional[dict]:
        if not video_id:
            return None
        now = time.time()
        with self._lock:
            try:
                conn = self._get_conn()
                row = conn.execute(
                    "SELECT payload, expires_at FROM track_metadata_cache WHERE video_id = ?",
                    (video_id,),
                ).fetchone()
                if row is None:
                    return None
                payload_str, expires_at = row
                if expires_at <= now:
                    conn.execute("DELETE FROM track_metadata_cache WHERE video_id = ?", (video_id,))
                    conn.commit()
                    return None
                return json.loads(payload_str)
            except Exception as exc:
                logger.debug("SQLite get_track_metadata error: %s", exc)
                return None

    def set_track_metadata(
        self,
        video_id: str,
        payload: dict,
        ttl_seconds: float = TRACK_META_PERSISTENT_TTL,
    ) -> None:
        if not video_id or not payload:
            return
        now = time.time()
        expires_at = now + ttl_seconds
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute(
                    """
                    INSERT INTO track_metadata_cache (video_id, payload, expires_at, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(video_id) DO UPDATE SET
                        payload = excluded.payload,
                        expires_at = excluded.expires_at,
                        updated_at = excluded.updated_at
                    """,
                    (video_id, json.dumps(payload, ensure_ascii=False), expires_at, now),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite set_track_metadata error: %s", exc)

    def get_stream_cache(self, cache_key: str) -> Optional[Tuple[dict, float]]:
        if not cache_key:
            return None
        now = int(time.time())
        with self._lock:
            try:
                conn = self._get_conn()
                row = conn.execute(
                    "SELECT payload, expires_at FROM stream_cache WHERE video_id = ?",
                    (cache_key,),
                ).fetchone()
                if row is None:
                    return None
                payload_str, expires_at = row
                if int(expires_at) <= now:
                    conn.execute("DELETE FROM stream_cache WHERE video_id = ?", (cache_key,))
                    conn.commit()
                    return None
                return (json.loads(payload_str), float(expires_at))
            except Exception as exc:
                logger.debug("SQLite get_stream_cache error: %s", exc)
                return None

    def set_stream_cache(
        self,
        cache_key: str,
        raw_video_id: str,
        url: str,
        mime_type: str,
        payload: dict,
        expires_at: float,
    ) -> None:
        if not cache_key or not url:
            return
        now = int(time.time())
        exp_int = int(expires_at)
        if exp_int <= now:
            return
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute(
                    """
                    INSERT INTO stream_cache (video_id, raw_video_id, url, mime_type, payload, expires_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(video_id) DO UPDATE SET
                        raw_video_id = excluded.raw_video_id,
                        url = excluded.url,
                        mime_type = excluded.mime_type,
                        payload = excluded.payload,
                        expires_at = excluded.expires_at,
                        updated_at = excluded.updated_at
                    """,
                    (
                        cache_key,
                        raw_video_id or cache_key,
                        url,
                        mime_type or "audio/mp4",
                        json.dumps(payload, ensure_ascii=False),
                        exp_int,
                        now,
                    ),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite set_stream_cache error: %s", exc)

    def delete_stream_cache(self, cache_key: Optional[str] = None, raw_video_id: Optional[str] = None) -> None:
        with self._lock:
            try:
                conn = self._get_conn()
                if cache_key:
                    conn.execute("DELETE FROM stream_cache WHERE video_id = ?", (cache_key,))
                elif raw_video_id:
                    conn.execute("DELETE FROM stream_cache WHERE raw_video_id = ?", (raw_video_id,))
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite delete_stream_cache error: %s", exc)

    def get_track_mapping(self, source_id: str) -> Optional[str]:
        if not source_id:
            return None
        with self._lock:
            try:
                conn = self._get_conn()
                row = conn.execute(
                    "SELECT youtube_video_id FROM track_mappings WHERE source_id = ?",
                    (source_id,),
                ).fetchone()
                return str(row[0]) if row and row[0] else None
            except Exception as exc:
                logger.debug("SQLite get_track_mapping error: %s", exc)
                return None

    def set_track_mapping(self, source_id: str, youtube_video_id: str) -> None:
        if not source_id or not youtube_video_id:
            return
        now_int = int(time.time())
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute(
                    """
                    INSERT INTO track_mappings (source_id, youtube_video_id, created_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(source_id) DO UPDATE SET
                        youtube_video_id = excluded.youtube_video_id,
                        created_at = excluded.created_at
                    """,
                    (source_id, youtube_video_id, now_int),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite set_track_mapping error: %s", exc)

    def get_spotify_youtube_id(self, spotify_track_id: str) -> Optional[str]:
        if not spotify_track_id:
            return None
        with self._lock:
            try:
                conn = self._get_conn()
                row = conn.execute(
                    "SELECT youtube_video_id FROM spotify_youtube_map WHERE spotify_track_id = ?",
                    (spotify_track_id,),
                ).fetchone()
                return str(row[0]) if row and row[0] else None
            except Exception as exc:
                logger.debug("SQLite get_spotify_youtube_id error: %s", exc)
                return None

    def set_spotify_youtube_id(self, spotify_track_id: str, youtube_video_id: str) -> None:
        if not spotify_track_id or not youtube_video_id:
            return
        now = time.time()
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute(
                    """
                    INSERT INTO spotify_youtube_map (spotify_track_id, youtube_video_id, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(spotify_track_id) DO UPDATE SET
                        youtube_video_id = excluded.youtube_video_id,
                        updated_at = excluded.updated_at
                    """,
                    (spotify_track_id, youtube_video_id, now),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite set_spotify_youtube_id error: %s", exc)

    def cleanup_expired(self) -> None:
        now = time.time()
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute("DELETE FROM lyrics_cache WHERE expires_at <= ?", (now,))
                conn.execute("DELETE FROM track_metadata_cache WHERE expires_at <= ?", (now,))
                conn.execute("DELETE FROM stream_cache WHERE expires_at <= ?", (int(now),))
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite cleanup_expired error: %s", exc)

    def clear_all(self) -> None:
        with self._lock:
            try:
                conn = self._get_conn()
                conn.execute("DELETE FROM lyrics_cache")
                conn.execute("DELETE FROM track_metadata_cache")
                conn.execute("DELETE FROM stream_cache")
                conn.commit()
            except Exception as exc:
                logger.debug("SQLite clear_all error: %s", exc)

    def get_stats(self) -> dict:
        now = time.time()
        with self._lock:
            try:
                conn = self._get_conn()
                lyrics_count = conn.execute(
                    "SELECT COUNT(*) FROM lyrics_cache WHERE expires_at > ?", (now,)
                ).fetchone()[0]
                meta_count = conn.execute(
                    "SELECT COUNT(*) FROM track_metadata_cache WHERE expires_at > ?", (now,)
                ).fetchone()[0]
                streams_count = conn.execute(
                    "SELECT COUNT(*) FROM stream_cache WHERE expires_at > ?", (int(now),)
                ).fetchone()[0]
                return {
                    "lyrics_sqlite": int(lyrics_count),
                    "metadata_sqlite": int(meta_count),
                    "streams_sqlite": int(streams_count),
                }
            except Exception:
                return {"lyrics_sqlite": 0, "metadata_sqlite": 0, "streams_sqlite": 0}


persistent_cache = PersistentSQLiteCache()
