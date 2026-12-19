"""Live DJ Audio Intelligence: BPM, Beat/Downbeat Grid, Camelot Key, LUFS Auto-Gain,
Vocal Density Windows, Smart Cue-In/Cue-Out, and Harmonic Queue Ordering.

100% open-source local processing (ffmpeg + librosa/numpy + SQLite cache).
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple

from .cache_store import CACHE_DB_PATH, TTLCache

logger = logging.getLogger("binmusic.mix")

ANALYZER_VERSION = 2
MAX_ANALYSIS_SECONDS = 900
MAX_ANALYSIS_BYTES = 28 * 1024 * 1024
MAX_PENDING = 12
TARGET_LUFS = -14.0
GAIN_TRIM_MIN_DB = -9.0
GAIN_TRIM_MAX_DB = 6.0

# Limit concurrent CPU-heavy analysis to 1 job so streaming and stem separation never peak RAM together.
MIX_WORKERS = asyncio.Semaphore(1)
_jobs: Dict[str, asyncio.Task] = {}
_unavailable: TTLCache[bool] = TTLCache(max_entries=500)

# Krumhansl-Schmuckler key profiles (C=0 .. B=11)
_KS_MAJOR = (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
_KS_MINOR = (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)
_PITCH_NAMES = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")

# Standard Camelot Wheel mapping for pitch class 0..11 (C..B)
_CAMELOT_MAJOR = ("8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B")
_CAMELOT_MINOR = ("5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A")

_EBUR128_I_RE = re.compile(r"^\s*I:\s*(-?\d+(?:\.\d+)?)\s+LUFS", re.MULTILINE)
_CAMELOT_RE = re.compile(r"^(1[0-2]|[1-9])([AB])$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS track_mix_profiles (
    video_id TEXT PRIMARY KEY,
    analyzer_version INTEGER NOT NULL DEFAULT 1,
    bpm REAL NOT NULL DEFAULT 0,
    first_beat REAL NOT NULL DEFAULT 0,
    beats_json TEXT NOT NULL DEFAULT '[]',
    downbeats_json TEXT NOT NULL DEFAULT '[]',
    camelot_key TEXT NOT NULL DEFAULT '',
    key_name TEXT NOT NULL DEFAULT '',
    key_confidence REAL NOT NULL DEFAULT 0,
    lufs REAL NOT NULL DEFAULT -14.0,
    gain_trim_db REAL NOT NULL DEFAULT 0.0,
    energy_level REAL NOT NULL DEFAULT 0.5,
    intro_energy REAL NOT NULL DEFAULT 0.5,
    outro_energy REAL NOT NULL DEFAULT 0.5,
    energy_profile_json TEXT NOT NULL DEFAULT '[]',
    vocal_density_windows_json TEXT NOT NULL DEFAULT '[]',
    best_cue_in_sec REAL NOT NULL DEFAULT 0.0,
    best_cue_out_sec REAL NOT NULL DEFAULT 0.0,
    intro_end REAL NOT NULL DEFAULT 0.0,
    outro_start REAL NOT NULL DEFAULT 0.0,
    duration REAL NOT NULL DEFAULT 0.0,
    updated_at INTEGER NOT NULL
)
"""


class MixAnalysisUnavailable(ValueError):
    pass


def check_dependencies() -> Dict[str, Any]:
    """Check availability of ffmpeg and Python audio DSP libraries."""
    ffmpeg_path = shutil.which("ffmpeg")
    libs: Dict[str, bool] = {}
    for mod in ("numpy", "librosa", "scipy", "essentia"):
        try:
            __import__(mod)
            libs[mod] = True
        except ImportError:
            libs[mod] = False
    status = {
        "ffmpeg": bool(ffmpeg_path),
        "ffmpeg_path": ffmpeg_path,
        **libs,
    }
    if not status["ffmpeg"]:
        logger.warning(
            "mix_analyzer: ffmpeg not found on PATH. Install via `brew install ffmpeg` (macOS) "
            "or `apt-get install ffmpeg` (Linux)."
        )
    if not status["numpy"] or not status["librosa"]:
        logger.warning(
            "mix_analyzer: missing Python libs (numpy=%s, librosa=%s). "
            "Install via `.venv/bin/pip install -r backend/requirements.txt`.",
            status["numpy"],
            status["librosa"],
        )
    return status


def _connect() -> sqlite3.Connection:
    CACHE_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(CACHE_DB_PATH, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    check_dependencies()
    with closing(_connect()) as conn, conn:
        conn.execute(SCHEMA)


def _row_to_profile(row: sqlite3.Row) -> dict:
    d = dict(row)
    beats = json.loads(d.pop("beats_json", "[]") or "[]")
    downbeats = json.loads(d.pop("downbeats_json", "[]") or "[]")
    energy_profile = json.loads(d.pop("energy_profile_json", "[]") or "[]")
    vocal_density_windows = json.loads(d.pop("vocal_density_windows_json", "[]") or "[]")
    d["beats"] = beats
    d["downbeats"] = downbeats
    d["energy_profile"] = energy_profile
    d["vocal_density_windows"] = vocal_density_windows
    # Compatibility aliases with legacy DjMetadata
    d["cue_in"] = d["best_cue_in_sec"]
    d["cue_out"] = d["best_cue_out_sec"]
    return d


def get_profile(video_id: str) -> Optional[dict]:
    with closing(_connect()) as conn:
        row = conn.execute(
            "SELECT * FROM track_mix_profiles WHERE video_id = ? AND analyzer_version >= ?",
            (video_id, ANALYZER_VERSION),
        ).fetchone()
    if row is None:
        return None
    return _row_to_profile(row)


def get_profiles_batch(video_ids: List[str]) -> Dict[str, dict]:
    if not video_ids:
        return {}
    placeholders = ",".join("?" for _ in video_ids)
    with closing(_connect()) as conn:
        rows = conn.execute(
            f"SELECT * FROM track_mix_profiles WHERE video_id IN ({placeholders}) AND analyzer_version >= ?",
            (*video_ids, ANALYZER_VERSION),
        ).fetchall()
    return {str(r["video_id"]): _row_to_profile(r) for r in rows}


def _save_profile(video_id: str, data: dict) -> None:
    with closing(_connect()) as conn, conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO track_mix_profiles (
                video_id, analyzer_version, bpm, first_beat, beats_json, downbeats_json,
                camelot_key, key_name, key_confidence, lufs, gain_trim_db,
                energy_level, intro_energy, outro_energy, energy_profile_json,
                vocal_density_windows_json, best_cue_in_sec, best_cue_out_sec,
                intro_end, outro_start, duration, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                video_id,
                ANALYZER_VERSION,
                float(data["bpm"]),
                float(data["first_beat"]),
                json.dumps(data["beats"]),
                json.dumps(data["downbeats"]),
                str(data["camelot_key"]),
                str(data["key_name"]),
                float(data["key_confidence"]),
                float(data["lufs"]),
                float(data["gain_trim_db"]),
                float(data["energy_level"]),
                float(data["intro_energy"]),
                float(data["outro_energy"]),
                json.dumps(data["energy_profile"]),
                json.dumps(data["vocal_density_windows"]),
                float(data["best_cue_in_sec"]),
                float(data["best_cue_out_sec"]),
                float(data["intro_end"]),
                float(data["outro_start"]),
                float(data["duration"]),
                int(time.time()),
            ),
        )


def _measure_lufs_ffmpeg(path: Path) -> Optional[float]:
    """Measure integrated LUFS using ffmpeg ebur128 filter."""
    if not shutil.which("ffmpeg"):
        return None
    try:
        proc = subprocess.run(
            [
                "ffmpeg", "-nostdin", "-hide_banner", "-i", str(path),
                "-t", str(MAX_ANALYSIS_SECONDS),
                "-vn", "-af", "ebur128=framelog=quiet", "-f", "null", "-",
            ],
            capture_output=True,
            text=True,
            timeout=25,
        )
        matches = _EBUR128_I_RE.findall(proc.stderr or "")
        if matches:
            val = float(matches[-1])
            if math.isfinite(val) and -60.0 <= val <= 0.0:
                return val
    except Exception as exc:
        logger.debug("ebur128 measurement failed, using RMS fallback: %s", exc)
    return None


def _estimate_camelot_key(audio: Any, sr: int) -> Tuple[str, str, float]:
    """Estimate musical key using Krumhansl-Schmuckler template correlation on chroma."""
    import librosa
    import numpy as np

    # Use middle body of the track (skipping quiet intro/outro) for cleaner harmonic estimate
    total = len(audio)
    start = min(int(total * 0.12), max(0, total - sr * 20))
    end = min(total, start + sr * 90)
    segment = audio[start:end] if end - start >= sr * 8 else audio

    try:
        chroma = librosa.feature.chroma_cqt(y=segment, sr=sr, hop_length=1024)
    except Exception:
        chroma = librosa.feature.chroma_stft(y=segment, sr=sr, hop_length=1024)

    chroma_mean = np.mean(chroma, axis=1)
    norm = float(np.linalg.norm(chroma_mean))
    if norm < 1e-6:
        return "", "", 0.0
    chroma_vec = chroma_mean / norm

    maj_t = np.array(_KS_MAJOR, dtype=np.float64)
    min_t = np.array(_KS_MINOR, dtype=np.float64)
    maj_t = (maj_t - maj_t.mean()) / (np.linalg.norm(maj_t - maj_t.mean()) + 1e-9)
    min_t = (min_t - min_t.mean()) / (np.linalg.norm(min_t - min_t.mean()) + 1e-9)

    c_centered = chroma_vec - chroma_vec.mean()
    c_norm = np.linalg.norm(c_centered) + 1e-9
    c_unit = c_centered / c_norm

    best_score = -2.0
    second_score = -2.0
    best_camelot = ""
    best_name = ""

    for shift in range(12):
        rot = np.roll(c_unit, -shift)
        maj_score = float(np.dot(rot, maj_t))
        if maj_score > best_score:
            second_score = best_score
            best_score = maj_score
            best_camelot = _CAMELOT_MAJOR[shift]
            best_name = f"{_PITCH_NAMES[shift]} Major"
        elif maj_score > second_score:
            second_score = maj_score

        min_score = float(np.dot(rot, min_t))
        if min_score > best_score:
            second_score = best_score
            best_score = min_score
            best_camelot = _CAMELOT_MINOR[shift]
            best_name = f"{_PITCH_NAMES[shift]} Minor"
        elif min_score > second_score:
            second_score = min_score

    confidence = max(0.0, min(1.0, (best_score + 1.0) * 0.5 * (1.0 + max(0.0, best_score - second_score))))
    return best_camelot, best_name, round(confidence, 3)


def _compute_vocal_density_windows(audio: Any, sr: int, duration: float) -> List[dict]:
    """Compute vocal-band (300Hz-3200Hz) to total energy ratio in 3s windows
    across the intro (first 45s) and outro (last 55s)."""
    import numpy as np

    win_sec = 3.0
    win_samples = int(sr * win_sec)
    if win_samples <= 0 or len(audio) < win_samples:
        return []

    n_fft = 2048
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    vocal_mask = (freqs >= 300.0) & (freqs <= 3200.0)
    total_mask = (freqs >= 40.0) & (freqs <= 10000.0)

    ranges: List[Tuple[float, float]] = []
    # Intro windows: 0..45s
    t = 0.0
    while t + win_sec <= min(45.0, duration):
        ranges.append((t, t + win_sec))
        t += win_sec
    # Outro windows: last 55s (avoiding overlap with intro on short tracks)
    outro_begin = max(t, max(0.0, duration - 55.0))
    t = outro_begin
    while t + win_sec <= duration + 0.01:
        ranges.append((t, min(duration, t + win_sec)))
        t += win_sec

    windows: List[dict] = []
    for w_start, w_end in ranges:
        i0 = int(w_start * sr)
        i1 = min(len(audio), int(w_end * sr))
        seg = audio[i0:i1]
        if len(seg) < n_fft:
            continue
        # Average power spectrum over non-overlapping frames
        n_frames = len(seg) // n_fft
        frames = seg[: n_frames * n_fft].reshape(n_frames, n_fft) * np.hanning(n_fft)
        spec = np.abs(np.fft.rfft(frames, axis=1)) ** 2
        total_power = float(np.sum(spec[:, total_mask])) + 1e-12
        vocal_power = float(np.sum(spec[:, vocal_mask]))
        ratio = max(0.0, min(1.0, vocal_power / total_power))
        rms_val = float(np.sqrt(np.mean(seg ** 2)))
        windows.append({
            "start": round(w_start, 2),
            "end": round(w_end, 2),
            "vocal_ratio": round(ratio, 3),
            "rms": round(rms_val, 4),
        })
    return windows


def _vocal_ratio_at(windows: List[dict], t: float) -> float:
    for w in windows:
        if w["start"] <= t <= w["end"]:
            return float(w["vocal_ratio"])
    return 0.5


def analyze_mix_profile(path: Path) -> dict:
    """Full local DSP analysis producing a Live DJ mix_profile."""
    import librosa
    import numpy as np

    if not shutil.which("ffmpeg"):
        raise MixAnalysisUnavailable("ffmpeg is not installed")

    sr = 22050
    hop = 512
    decoded = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-i", str(path),
            "-t", str(MAX_ANALYSIS_SECONDS + 1),
            "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1",
        ],
        capture_output=True,
        check=True,
        timeout=40,
    )
    audio = np.frombuffer(decoded.stdout, dtype="<f4")
    duration = len(audio) / sr
    if not 15 <= duration <= MAX_ANALYSIS_SECONDS or float(np.max(np.abs(audio))) < 0.002:
        raise MixAnalysisUnavailable("No analyzable musical signal")

    # 1. Audible bounds (-38 dB RMS threshold)
    rms_step = sr // 10
    n_steps = len(audio) // rms_step
    step_rms = np.sqrt(np.mean(audio[: n_steps * rms_step].reshape(n_steps, rms_step) ** 2, axis=1))
    audible = np.flatnonzero(step_rms >= 10 ** (-38 / 20))
    raw_cue_in = max(0.0, (float(audible[0]) - 1) / 10.0) if len(audible) else 0.0
    raw_cue_out = min(duration, (float(audible[-1]) + 2) / 10.0) if len(audible) else duration

    # 2. 1-second energy profile + overall / intro / outro energy
    sec_rms = np.array([
        float(np.sqrt(np.mean(audio[i : i + sr] ** 2))) for i in range(0, len(audio), sr)
    ])
    p95 = max(float(np.percentile(sec_rms, 95)), 1e-6)
    norm_rms = np.clip(sec_rms / p95, 0.0, 1.0)

    # Energy level combines loudness & spectral brightness/percussiveness (0.0 - 1.0)
    mean_rms_db = 20.0 * math.log10(max(float(np.sqrt(np.mean(audio ** 2))), 1e-6))
    loudness_score = max(0.0, min(1.0, (mean_rms_db + 30.0) / 22.0))
    zcr_mean = float(np.mean(librosa.feature.zero_crossing_rate(y=audio, hop_length=1024)))
    brightness_score = max(0.0, min(1.0, zcr_mean / 0.14))
    energy_level = round(max(0.0, min(1.0, 0.72 * loudness_score + 0.28 * brightness_score)), 3)

    intro_slice = norm_rms[int(raw_cue_in) : min(len(norm_rms), int(raw_cue_in) + 20)]
    outro_slice = norm_rms[max(0, int(raw_cue_out) - 25) : max(1, int(raw_cue_out))]
    intro_energy = round(float(np.mean(intro_slice)) if len(intro_slice) else energy_level, 3)
    outro_energy = round(float(np.mean(outro_slice)) if len(outro_slice) else energy_level, 3)

    # 3. LUFS & Auto-Gain Trim (-14 LUFS target, clamped [-9.0, +6.0] dB)
    measured_lufs = _measure_lufs_ffmpeg(path)
    if measured_lufs is None:
        # RMS fallback calibrated approximately to integrated LUFS
        measured_lufs = max(-40.0, min(-3.0, mean_rms_db - 0.8))
    gain_trim_db = round(
        max(GAIN_TRIM_MIN_DB, min(GAIN_TRIM_MAX_DB, TARGET_LUFS - measured_lufs)),
        2,
    )

    # 4. Camelot Key estimation
    camelot_key, key_name, key_confidence = _estimate_camelot_key(audio, sr)

    # 5. Vocal density windows (300Hz-3200Hz ratio in intro & outro)
    vocal_windows = _compute_vocal_density_windows(audio, sr, duration)

    # 6. Beat & Downbeat grid (BPM)
    onset = librosa.onset.onset_strength(y=audio, sr=sr, hop_length=hop)
    _, frames = librosa.beat.beat_track(onset_envelope=onset, sr=sr, hop_length=hop, trim=False)
    grid = librosa.frames_to_time(frames, sr=sr, hop_length=hop)

    bpm = 0.0
    first_beat = 0.0
    beats_list: List[float] = []
    downbeats_list: List[float] = []
    intro_end = 0.0
    outro_start = max(0.0, raw_cue_out - 20.0)
    best_cue_in = raw_cue_in
    best_cue_out = raw_cue_out

    if len(grid) >= 12:
        intervals = np.diff(grid)
        beat_period = float(np.median(intervals))
        if beat_period > 0 and float(np.mean(np.abs(intervals - beat_period) < 0.18 * beat_period)) >= 0.62:
            beat_count = int(np.maximum(1, np.rint(intervals / beat_period)).sum())
            est_bpm = 60.0 * beat_count / max(float(grid[-1] - grid[0]), 1e-3)
            if est_bpm > 165.0:
                grid = grid[int(np.mean(onset[frames[1::2]]) > np.mean(onset[frames[::2]])) :: 2]
                est_bpm /= 2.0
            if est_bpm < 68.0:
                grid = np.sort(np.concatenate((grid, (grid[1:] + grid[:-1]) / 2.0)))
                est_bpm *= 2.0
            if 68.0 <= est_bpm <= 165.0:
                bpm = round(est_bpm, 2)
                first_beat = round(float(grid[0]), 3)
                # Downbeat phase inference using low-end (35-240Hz) + onset accents
                low = librosa.feature.melspectrogram(y=audio, sr=sr, hop_length=hop, n_mels=24, fmin=35, fmax=240)
                low_energy = low.mean(axis=0)
                grid_frames = np.clip(librosa.time_to_frames(grid, sr=sr, hop_length=hop), 0, len(onset) - 1)
                peaks = onset / max(float(np.percentile(onset, 95)), 1e-6)
                lows = low_energy / max(float(np.percentile(low_energy, 95)), 1e-6)
                accents = peaks[grid_frames] + 0.75 * lows[grid_frames]
                phase = int(np.argmax([np.mean(accents[i::4]) for i in range(4)]))
                downbeats = grid[phase::4]

                # Keep beats/downbeats focused on intro (first 45s) + outro (last 55s) to keep JSON light
                def _keep_edge_times(arr: Any) -> List[float]:
                    outro_cut = max(45.0, duration - 55.0)
                    return [round(float(t), 3) for t in arr if t <= 45.0 or t >= outro_cut]

                beats_list = _keep_edge_times(grid)
                downbeats_list = _keep_edge_times(downbeats)

                # Phrase-aligned best_cue_in_sec:
                # Prefer a downbeat after silence (raw_cue_in) within +12s that has low vocal density
                intro_cands = [float(t) for t in downbeats if raw_cue_in <= t <= min(raw_cue_in + 12.0, duration * 0.25)]
                if intro_cands:
                    best_cue_in = min(
                        intro_cands,
                        key=lambda t: _vocal_ratio_at(vocal_windows, t) * 1.4 + (t - raw_cue_in) * 0.04,
                    )
                else:
                    best_cue_in = raw_cue_in

                # Intro end boundary (where full groove enters)
                intro_end_cands = [float(t) for t in downbeats if 5.0 <= t <= min(28.0, duration - 10.0)]
                if intro_end_cands:
                    intro_end = max(
                        intro_end_cands,
                        key=lambda t: float(norm_rms[int(t) : int(t) + 4].mean() - norm_rms[max(0, int(t) - 4) : int(t)].mean())
                        - abs(t - 10.0) * 0.006,
                    )

                # Phrase-aligned best_cue_out_sec:
                # Prefer a downbeat in [duration-42s, raw_cue_out-6s] with lower vocal density (anti vocal clash)
                outro_lo = max(best_cue_in + 20.0, raw_cue_out - 42.0)
                outro_hi = max(outro_lo, raw_cue_out - 6.0)
                outro_cands = [float(t) for t in downbeats if outro_lo <= t <= outro_hi]
                if outro_cands:
                    preferred_out = max(outro_lo, raw_cue_out - 16.0)
                    outro_start = max(
                        outro_cands,
                        key=lambda t: (1.0 - _vocal_ratio_at(vocal_windows, t)) * 1.5
                        - abs(t - preferred_out) * 0.015
                        - float(norm_rms[int(t) : int(t) + 4].mean()) * 0.35,
                    )
                    # best_cue_out_sec is the playable end anchor (after outro_start)
                    tail_cands = [float(t) for t in downbeats if outro_start + 4.0 <= t <= raw_cue_out]
                    best_cue_out = tail_cands[-1] if tail_cands else raw_cue_out
                else:
                    outro_start = max(0.0, raw_cue_out - 18.0)
                    best_cue_out = raw_cue_out

    return {
        "bpm": bpm,
        "first_beat": first_beat,
        "beats": beats_list,
        "downbeats": downbeats_list,
        "camelot_key": camelot_key,
        "key_name": key_name,
        "key_confidence": key_confidence,
        "lufs": round(measured_lufs, 2),
        "gain_trim_db": gain_trim_db,
        "energy_level": energy_level,
        "intro_energy": intro_energy,
        "outro_energy": outro_energy,
        "energy_profile": np.round(norm_rms, 3).tolist(),
        "vocal_density_windows": vocal_windows,
        "best_cue_in_sec": round(best_cue_in, 3),
        "best_cue_out_sec": round(best_cue_out, 3),
        "intro_end": round(intro_end, 3),
        "outro_start": round(outro_start, 3),
        "duration": round(duration, 3),
        "cue_in": round(best_cue_in, 3),
        "cue_out": round(best_cue_out, 3),
    }


def _parse_camelot(key: str) -> Optional[Tuple[int, str]]:
    m = _CAMELOT_RE.match((key or "").strip().upper())
    if not m:
        return None
    return int(m.group(1)), m.group(2)


def camelot_compatibility(key_a: str, key_b: str) -> Tuple[float, bool]:
    """Return (score 0..40, is_harmonic_match) for two Camelot Wheel keys."""
    a = _parse_camelot(key_a)
    b = _parse_camelot(key_b)
    if a is None or b is None:
        return 10.0, False
    num_a, let_a = a
    num_b, let_b = b
    dist = min((num_a - num_b) % 12, (num_b - num_a) % 12)
    if dist == 0 and let_a == let_b:
        return 40.0, True  # Perfect key match
    if dist == 0 and let_a != let_b:
        return 34.0, True  # Relative major/minor (8A <-> 8B)
    if dist == 1 and let_a == let_b:
        return 32.0, True  # Adjacent Camelot step (8A <-> 9A / 7A)
    if dist == 2 and let_a == let_b:
        return 18.0, False  # Energy boost (+2 steps)
    if dist == 1 and let_a != let_b:
        return 14.0, False  # Diagonal adjacent
    return 0.0, False


def bpm_compatibility(bpm_a: float, bpm_b: float) -> Tuple[float, bool]:
    """Return (score -10..35, is_bpm_match) supporting double/half-time."""
    if bpm_a <= 0 or bpm_b <= 0:
        return 8.0, False
    ratios = (bpm_b / bpm_a, (bpm_b * 2.0) / bpm_a, (bpm_b * 0.5) / bpm_a)
    min_diff = min(abs(r - 1.0) for r in ratios)
    if min_diff <= 0.03:
        return 35.0, True
    if min_diff <= 0.06:
        return 30.0, True
    if min_diff <= 0.10:
        return 15.0, False
    if min_diff <= 0.15:
        return 4.0, False
    return -10.0, False


def energy_compatibility(energy_a: float, energy_b: float) -> Tuple[float, bool]:
    """Score smooth energy arc progression (0..25)."""
    delta = energy_b - energy_a
    abs_delta = abs(delta)
    if abs_delta <= 0.15:
        return 25.0, True
    if 0.0 <= delta <= 0.28:
        return 22.0, True  # Natural energy build
    if abs_delta <= 0.30:
        return 16.0, True
    return max(0.0, 12.0 - abs_delta * 15.0), False


def score_transition(prof_a: Optional[dict], prof_b: Optional[dict]) -> Tuple[float, str]:
    """Score transitioning from track A to track B and return (total_score, reason_tag)."""
    if not prof_a or not prof_b:
        return 15.0, "energy_bridge"

    cam_score, is_harmonic = camelot_compatibility(
        str(prof_a.get("camelot_key") or ""), str(prof_b.get("camelot_key") or "")
    )
    bpm_score, is_bpm = bpm_compatibility(
        float(prof_a.get("bpm") or 0.0), float(prof_b.get("bpm") or 0.0)
    )
    eng_score, _ = energy_compatibility(
        float(prof_a.get("outro_energy") or prof_a.get("energy_level") or 0.5),
        float(prof_b.get("intro_energy") or prof_b.get("energy_level") or 0.5),
    )
    total = round(cam_score + bpm_score + eng_score, 2)
    if is_harmonic and cam_score >= bpm_score:
        reason = "harmonic_match"
    elif is_bpm:
        reason = "bpm_match"
    else:
        reason = "energy_bridge"
    return total, reason


def suggest_mix_order(
    current_video_id: str,
    candidates: List[str],
    profiles: Dict[str, dict],
) -> List[dict]:
    """Harmonic & BPM greedy-chain ordering for up to 10 upcoming Radio candidates."""
    unique_cands: List[str] = []
    seen = {current_video_id}
    for vid in candidates[:10]:
        if vid and vid not in seen:
            seen.add(vid)
            unique_cands.append(vid)

    if not unique_cands:
        return []

    remaining = list(unique_cands)
    ordered: List[dict] = []
    cur_prof = profiles.get(current_video_id)

    while remaining:
        best_vid = remaining[0]
        best_score = -999.0
        best_reason = "energy_bridge"
        for idx, vid in enumerate(remaining):
            cand_prof = profiles.get(vid)
            sc, reason = score_transition(cur_prof, cand_prof)
            # Slight tie-break preference for preserving original Radio relevance order
            adj_sc = sc - idx * 0.35
            if adj_sc > best_score:
                best_score = adj_sc
                best_vid = vid
                best_reason = reason
        remaining.remove(best_vid)
        chosen_prof = profiles.get(best_vid)
        ordered.append({
            "videoID": best_vid,
            "score": round(best_score, 2),
            "reason": best_reason,
            "bpm": chosen_prof.get("bpm") if chosen_prof else None,
            "camelot_key": chosen_prof.get("camelot_key") if chosen_prof else None,
            "energy_level": chosen_prof.get("energy_level") if chosen_prof else None,
        })
        if chosen_prof:
            cur_prof = chosen_prof

    return ordered


async def get_or_queue_profile(
    video_id: str,
    download: Callable[[Path], Awaitable[None]],
) -> dict:
    """Return cached mix_profile immediately (<5ms) or queue background analysis."""
    cached = await asyncio.to_thread(get_profile, video_id)
    if cached is not None:
        return {"status": "ready", **cached}
    if _unavailable.get(video_id):
        return {"status": "unavailable"}
    if video_id in _jobs or len(_jobs) >= MAX_PENDING:
        return {"status": "pending"}

    async def _work() -> None:
        try:
            async with MIX_WORKERS:
                with tempfile.TemporaryDirectory(prefix="binmusic-mix-") as directory:
                    path = Path(directory) / "source.audio"
                    await download(path)
                    profile = await asyncio.to_thread(analyze_mix_profile, path)
                    await asyncio.to_thread(_save_profile, video_id, profile)
        except Exception as exc:
            logger.info("Mix analysis unavailable for %s: %s", video_id, exc)
            _unavailable.set(video_id, True, 300)
        finally:
            _jobs.pop(video_id, None)

    _jobs[video_id] = asyncio.create_task(_work())
    return {"status": "pending"}


async def shutdown() -> None:
    tasks = list(_jobs.values())
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
