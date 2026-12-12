"""Bounded background DJ analysis and persistent beat-grid metadata."""
from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path
from typing import Awaitable, Callable

from .cache_store import CACHE_DB_PATH, TTLCache

logger = logging.getLogger("binmusic.dj")
MAX_ANALYSIS_SECONDS = 900
MAX_ANALYSIS_BYTES = 24 * 1024 * 1024
MAX_PENDING = 6
DJ_WORKERS = asyncio.Semaphore(1)
_jobs: dict[str, asyncio.Task] = {}
_unavailable: TTLCache[bool] = TTLCache(max_entries=500)

SCHEMA = """
CREATE TABLE IF NOT EXISTS track_dj_metadata (
    video_id TEXT PRIMARY KEY, bpm REAL NOT NULL, first_beat REAL NOT NULL,
    beats_json TEXT NOT NULL, downbeats_json TEXT NOT NULL,
    outro_start REAL NOT NULL, intro_end REAL NOT NULL,
    energy_profile_json TEXT NOT NULL, updated_at INTEGER NOT NULL
)
"""


class AnalysisUnavailable(ValueError):
    pass


def _connect() -> sqlite3.Connection:
    CACHE_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(CACHE_DB_PATH, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with closing(_connect()) as conn, conn:
        conn.execute(SCHEMA)


def get_metadata(video_id: str) -> dict | None:
    with closing(_connect()) as conn:
        row = conn.execute("SELECT * FROM track_dj_metadata WHERE video_id = ?", (video_id,)).fetchone()
    if row is None:
        return None
    result = dict(row)
    for field in ("beats", "downbeats", "energy_profile"):
        result[field] = json.loads(result.pop(f"{field}_json"))
    return result


def _save_metadata(video_id: str, data: dict) -> None:
    with closing(_connect()) as conn, conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO track_dj_metadata (
                video_id, bpm, first_beat, beats_json, downbeats_json, outro_start, intro_end,
                energy_profile_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (video_id, data["bpm"], data["first_beat"], json.dumps(data["beats"]), json.dumps(data["downbeats"]),
             data["outro_start"], data["intro_end"], json.dumps(data["energy_profile"]), int(time.time())),
        )


def analyze_audio(path: Path) -> dict:
    import librosa
    import numpy as np

    sr = 22050
    hop = 512
    # Decode the same representation as playback, including WebM or AAC.
    decoded = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-t", str(MAX_ANALYSIS_SECONDS + 1),
         "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1"],
        capture_output=True, check=True, timeout=40,
    )
    audio = np.frombuffer(decoded.stdout, dtype="<f4")
    duration = len(audio) / sr
    if not 15 <= duration <= MAX_ANALYSIS_SECONDS or float(np.max(np.abs(audio))) < 0.002:
        raise AnalysisUnavailable("No analyzable musical signal")
    onset = librosa.onset.onset_strength(y=audio, sr=sr, hop_length=hop)
    _, frames = librosa.beat.beat_track(onset_envelope=onset, sr=sr, hop_length=hop, trim=False)
    grid = librosa.frames_to_time(frames, sr=sr, hop_length=hop)
    if len(grid) < 12:
        raise AnalysisUnavailable("Beat grid is too short")
    intervals = np.diff(grid)
    beat_period = float(np.median(intervals))
    if beat_period <= 0 or float(np.mean(np.abs(intervals - beat_period) < 0.18 * beat_period)) < 0.65:
        raise AnalysisUnavailable("Beat grid is irregular")
    # Count missed beats in gaps and estimate the tempo over the entire grid.
    # A median interval alone is rounded to a single analysis frame.
    beat_count = int(np.maximum(1, np.rint(intervals / beat_period)).sum())
    bpm = 60 * beat_count / float(grid[-1] - grid[0])
    if bpm > 160:
        grid = grid[int(np.mean(onset[frames[1::2]]) > np.mean(onset[frames[::2]]))::2]
        bpm /= 2
    if bpm < 70:
        grid = np.sort(np.concatenate((grid, (grid[1:] + grid[:-1]) / 2)))
        bpm *= 2
    if not 70 <= bpm <= 160:
        raise AnalysisUnavailable("Tempo falls outside the supported range")

    # Emphasize bass/onset accents to infer the first beat of each 4/4 bar.
    low = librosa.feature.melspectrogram(y=audio, sr=sr, hop_length=hop, n_mels=24, fmin=35, fmax=240)
    low_energy = low.mean(axis=0)
    grid_frames = np.clip(librosa.time_to_frames(grid, sr=sr, hop_length=hop), 0, len(onset) - 1)
    peaks = onset / max(float(np.percentile(onset, 95)), 1e-6)
    lows = low_energy / max(float(np.percentile(low_energy, 95)), 1e-6)
    accents = peaks[grid_frames] + 0.75 * lows[grid_frames]
    phase = int(np.argmax([np.mean(accents[i::4]) for i in range(4)]))
    downbeats = grid[phase::4]
    rms = np.array([np.sqrt(np.mean(audio[i:i + sr] ** 2)) for i in range(0, len(audio), sr)])
    rms = np.clip(rms / max(float(np.percentile(rms, 95)), 1e-6), 0, 1)

    def boundary(min_time: float, max_time: float, rising: bool, preferred: float) -> float:
        candidates = [float(t) for t in downbeats if min_time <= t <= max_time]
        if not candidates:
            return 0.0
        def score(t: float) -> float:
            i = int(t)
            delta = float(rms[i:i + 4].mean() - rms[max(0, i - 4):i].mean())
            return (delta if rising else -delta) - abs(t - preferred) * 0.006
        return max(candidates, key=score)

    return {
        "bpm": round(bpm, 2), "first_beat": round(float(grid[0]), 3),
        "beats": np.round(grid, 3).tolist(), "downbeats": np.round(downbeats, 3).tolist(),
        "intro_end": round(boundary(5, min(25, duration - 8), True, 8), 3),
        "outro_start": round(boundary(max(5, duration - 45), duration - 20, False, duration - 22), 3),
        "energy_profile": np.round(rms, 3).tolist(),
    }


async def get_or_queue(video_id: str, download: Callable[[Path], Awaitable[None]]) -> dict:
    cached = await asyncio.to_thread(get_metadata, video_id)
    if cached:
        return {"status": "ready", **cached}
    if _unavailable.get(video_id):
        return {"status": "unavailable"}
    if video_id in _jobs or len(_jobs) >= MAX_PENDING:
        return {"status": "pending"}

    async def work() -> None:
        try:
            async with DJ_WORKERS:
                with tempfile.TemporaryDirectory(prefix="binmusic-dj-") as directory:
                    path = Path(directory) / "source.audio"
                    await download(path)
                    await asyncio.to_thread(_save_metadata, video_id, await asyncio.to_thread(analyze_audio, path))
        except Exception as exc:
            logger.info("DJ analysis unavailable for %s: %s", video_id, type(exc).__name__)
            _unavailable.set(video_id, True, 300)
        finally:
            _jobs.pop(video_id, None)

    _jobs[video_id] = asyncio.create_task(work())
    return {"status": "pending"}


async def shutdown() -> None:
    tasks = list(_jobs.values())
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
