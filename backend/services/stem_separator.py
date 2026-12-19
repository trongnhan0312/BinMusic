"""Neural Stem DJ Separator (Acapella-over-Beat) powered by demucs-mlx on Apple Silicon (M4 Pro).

Design guarantees:
- Reads STEM_* environment variables from backend/.env with safe defaults.
- Keeps exactly ONE persistent lazy-initialized Separator(model="htdemucs") instance
  protected by a worker lock so Metal kernels are never recompiled per request.
- Applies mx.set_cache_limit(STEM_MLX_CACHE_LIMIT_MB * 1024**2) and clears MLX cache
  safely after STEM_IDLE_CLEAR_SEC of inactivity.
- Cuts short intro/outro windows via ffmpeg before neural inference and outputs
  faststart 128k AAC .m4a stems for low-latency iPhone/Cloudflare delivery.
- Enforces strict stem filename whitelist (anti path traversal) and LRU cache pruning.
- Gracefully degrades to status="unavailable" if demucs-mlx/Metal is not present.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Literal, Optional, Tuple

from .cache_store import TTLCache

logger = logging.getLogger("binmusic.stems")

StemPart = Literal["intro", "outro", "both"]

ALLOWED_STEM_NAMES = frozenset({
    "outro_vocals.m4a",
    "outro_inst.m4a",
    "intro_vocals.m4a",
    "intro_beat.m4a",
    "intro_inst.m4a",
})

STEM_CACHE_DIR = Path(__file__).resolve().parents[2] / "cache" / "stems"


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        return max(minimum, int(os.getenv(name, str(default)).strip()))
    except (TypeError, ValueError):
        return default


def get_stem_config() -> Dict[str, int]:
    return {
        "mlx_cache_limit_mb": _env_int("STEM_MLX_CACHE_LIMIT_MB", 1024, 128),
        "outro_sec": _env_int("STEM_OUTRO_SEC", 30, 8),
        "intro_sec": _env_int("STEM_INTRO_SEC", 26, 8),
        "max_concurrent_jobs": _env_int("STEM_MAX_CONCURRENT_JOBS", 1, 1),
        "idle_clear_sec": _env_int("STEM_IDLE_CLEAR_SEC", 900, 60),
        "cache_max_mb": _env_int("STEM_CACHE_MAX_MB", 1536, 128),
    }


_init_lock = threading.Lock()
_separator_instance: Any = None
_availability_checked = False
_is_available = False
_device_label = "unavailable"
_unavailable_reason: Optional[str] = None
_last_job_finished_at: float = 0.0

_semaphore: Optional[asyncio.Semaphore] = None
_jobs: Dict[str, asyncio.Task] = {}
_failed_cache: TTLCache[bool] = TTLCache(max_entries=300)
_idle_task: Optional[asyncio.Task] = None


def _get_semaphore() -> asyncio.Semaphore:
    global _semaphore
    if _semaphore is None:
        cfg = get_stem_config()
        _semaphore = asyncio.Semaphore(cfg["max_concurrent_jobs"])
    return _semaphore


def _clear_mlx_cache_safe() -> bool:
    """Safely release MLX Metal cache across MLX versions without raising."""
    try:
        import mlx.core as mx  # type: ignore

        if hasattr(mx, "clear_cache"):
            mx.clear_cache()
            return True
        metal = getattr(mx, "metal", None)
        if metal is not None and hasattr(metal, "clear_cache"):
            metal.clear_cache()
            return True
    except Exception as exc:
        logger.debug("MLX cache clear skipped: %s", exc)
    return False


def _probe_availability_sync() -> Tuple[bool, str, Optional[str]]:
    global _availability_checked, _is_available, _device_label, _unavailable_reason
    with _init_lock:
        if _availability_checked:
            return _is_available, _device_label, _unavailable_reason
        _availability_checked = True
        if not shutil.which("ffmpeg"):
            _is_available = False
            _device_label = "unavailable"
            _unavailable_reason = "ffmpeg chưa được cài đặt"
            return _is_available, _device_label, _unavailable_reason
        try:
            import mlx.core as mx  # type: ignore
            import demucs_mlx  # type: ignore  # noqa: F401

            dev = str(mx.default_device())
            _is_available = True
            _device_label = dev
            _unavailable_reason = None
        except Exception as exc:
            _is_available = False
            _device_label = "unavailable"
            _unavailable_reason = f"Chưa cài demucs-mlx ({type(exc).__name__})"
            logger.info("Neural Stem DJ unavailable on this host: %s", exc)
        return _is_available, _device_label, _unavailable_reason


def _get_separator_sync() -> Any:
    """Lazy-initialize and reuse ONE Separator(model='htdemucs') instance."""
    global _separator_instance, _is_available, _unavailable_reason
    with _init_lock:
        if _separator_instance is not None:
            return _separator_instance
        cfg = get_stem_config()
        try:
            import mlx.core as mx  # type: ignore
            from demucs_mlx.api import Separator  # type: ignore

            limit_bytes = cfg["mlx_cache_limit_mb"] * 1024 * 1024
            if hasattr(mx, "set_cache_limit"):
                mx.set_cache_limit(limit_bytes)
            elif hasattr(mx, "metal") and hasattr(mx.metal, "set_cache_limit"):
                mx.metal.set_cache_limit(limit_bytes)

            logger.info(
                "Initializing demucs-mlx Separator(model='htdemucs') with cache limit %d MB...",
                cfg["mlx_cache_limit_mb"],
            )
            _separator_instance = Separator(model="htdemucs")
            _is_available = True
            _unavailable_reason = None
            return _separator_instance
        except Exception as exc:
            _is_available = False
            _unavailable_reason = f"Lỗi khởi tạo demucs-mlx: {exc}"
            logger.warning("Failed to initialize demucs-mlx Separator: %s", exc)
            raise RuntimeError(_unavailable_reason) from exc


def get_status() -> Dict[str, Any]:
    available, device, reason = _probe_availability_sync()
    cfg = get_stem_config()
    return {
        "available": available,
        "device": device,
        "reason": reason,
        "model": "htdemucs",
        "config": cfg,
        "active_jobs": len(_jobs),
    }


def _track_dir(video_id: str) -> Path:
    return STEM_CACHE_DIR / video_id


def _meta_path(video_id: str) -> Path:
    return _track_dir(video_id) / "meta.json"


def _read_meta(video_id: str) -> Dict[str, Any]:
    mp = _meta_path(video_id)
    if not mp.is_file():
        return {}
    try:
        data = json.loads(mp.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_meta(video_id: str, meta: Dict[str, Any]) -> None:
    tdir = _track_dir(video_id)
    tdir.mkdir(parents=True, exist_ok=True)
    tmp = tdir / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(_meta_path(video_id))


def _part_files_ready(video_id: str, part: str) -> bool:
    tdir = _track_dir(video_id)
    if part == "outro":
        return (tdir / "outro_vocals.m4a").is_file() and (tdir / "outro_inst.m4a").is_file()
    if part == "intro":
        return (
            (tdir / "intro_vocals.m4a").is_file()
            and (tdir / "intro_beat.m4a").is_file()
            and (tdir / "intro_inst.m4a").is_file()
        )
    return False


def get_stems_manifest(video_id: str, base_url_prefix: str = "/api/mix/stems") -> Dict[str, Any]:
    """Return available stem URLs and timing metadata for video_id."""
    meta = _read_meta(video_id)
    tdir = _track_dir(video_id)
    outro_ready = _part_files_ready(video_id, "outro")
    intro_ready = _part_files_ready(video_id, "intro")
    stems: Dict[str, Any] = {}

    if outro_ready:
        out_m = meta.get("outro") or {}
        stems["outro"] = {
            "start_sec": float(out_m.get("start_sec") or 0.0),
            "duration_sec": float(out_m.get("duration_sec") or 0.0),
            "vocals_url": f"{base_url_prefix}/{video_id}/outro_vocals.m4a",
            "inst_url": f"{base_url_prefix}/{video_id}/outro_inst.m4a",
        }
    if intro_ready:
        in_m = meta.get("intro") or {}
        stems["intro"] = {
            "start_sec": float(in_m.get("start_sec") or 0.0),
            "duration_sec": float(in_m.get("duration_sec") or 0.0),
            "vocals_url": f"{base_url_prefix}/{video_id}/intro_vocals.m4a",
            "beat_url": f"{base_url_prefix}/{video_id}/intro_beat.m4a",
            "inst_url": f"{base_url_prefix}/{video_id}/intro_inst.m4a",
        }

    # Touch directory mtime for LRU freshness
    if (outro_ready or intro_ready) and tdir.is_dir():
        try:
            os.utime(tdir, None)
        except OSError:
            pass

    return {
        "video_id": video_id,
        "available": get_status()["available"],
        "outro_ready": outro_ready,
        "intro_ready": intro_ready,
        "stems": stems,
    }


def resolve_stem_file(video_id: str, stem_name: str) -> Optional[Path]:
    """Strictly validate stem_name against whitelist to prevent path traversal."""
    if stem_name not in ALLOWED_STEM_NAMES:
        return None
    target = (_track_dir(video_id) / stem_name).resolve()
    root = STEM_CACHE_DIR.resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    return target if target.is_file() else None


def prune_stem_cache_lru() -> Dict[str, Any]:
    """Prune oldest track stem folders when total size exceeds STEM_CACHE_MAX_MB."""
    cfg = get_stem_config()
    max_bytes = cfg["cache_max_mb"] * 1024 * 1024
    if not STEM_CACHE_DIR.is_dir():
        return {"total_bytes": 0, "pruned": 0}

    entries = []
    total_bytes = 0
    for child in STEM_CACHE_DIR.iterdir():
        if not child.is_dir():
            continue
        size = sum(f.stat().st_size for f in child.rglob("*") if f.is_file())
        mtime = child.stat().st_mtime
        entries.append((mtime, size, child))
        total_bytes += size

    pruned = 0
    if total_bytes > max_bytes:
        entries.sort(key=lambda item: item[0])  # Oldest first
        for _, size, folder in entries:
            if total_bytes <= max_bytes:
                break
            shutil.rmtree(folder, ignore_errors=True)
            total_bytes -= size
            pruned += 1
    return {"total_bytes": total_bytes, "pruned": pruned}


def _probe_duration_ffprobe(path: Path) -> float:
    try:
        proc = subprocess.run(
            [
                "ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
        val = float((proc.stdout or "").strip())
        return val if val > 0 else 0.0
    except Exception:
        return 0.0


def _encode_array_to_m4a(audio_np: Any, sr: int, output_path: Path) -> None:
    """Encode a (channels, samples) float32 numpy array to faststart 128k AAC .m4a."""
    import numpy as np

    arr = np.asarray(audio_np, dtype=np.float32)
    if arr.ndim == 1:
        arr = np.stack([arr, arr], axis=0)
    elif arr.shape[0] > 2 and arr.shape[1] <= 2:
        arr = arr.T
    if arr.shape[0] == 1:
        arr = np.repeat(arr, 2, axis=0)
    arr = np.clip(arr[:2], -1.0, 1.0)
    interleaved = np.ascontiguousarray(arr.T, dtype="<f4")

    tmp_out = output_path.with_suffix(".tmp.m4a")
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-y", "-v", "error",
            "-f", "f32le", "-ar", str(sr), "-ac", "2", "-i", "pipe:0",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
            str(tmp_out),
        ],
        input=interleaved.tobytes(),
        capture_output=True,
        check=True,
        timeout=30,
    )
    tmp_out.replace(output_path)


def _extract_stem_dict(sep_result: Any) -> Tuple[int, Dict[str, Any]]:
    """Normalize demucs-mlx Separator.separate_audio_file output across API versions."""
    import numpy as np

    sr = 44100
    stems_map: Dict[str, Any] = {}
    if isinstance(sep_result, tuple) and len(sep_result) == 2:
        first, second = sep_result
        if isinstance(second, dict):
            stems_map = second
            if isinstance(first, (int, float)):
                sr = int(first)
        elif isinstance(first, dict):
            stems_map = first
    elif isinstance(sep_result, dict):
        stems_map = sep_result

    converted: Dict[str, Any] = {}
    for k, v in stems_map.items():
        # Convert mlx.core.array -> numpy float32 safely
        converted[str(k).lower()] = np.asarray(v, dtype=np.float32)
    return sr, converted


def _separate_window_sync(
    video_id: str,
    source_path: Path,
    part: Literal["intro", "outro"],
    start_sec: float,
    window_sec: float,
) -> Dict[str, Any]:
    global _last_job_finished_at
    t0 = time.perf_counter()
    separator = _get_separator_sync()
    tdir = _track_dir(video_id)
    tdir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="binmusic-stem-win-") as tmp:
        wav_path = Path(tmp) / f"{part}.wav"
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-y", "-v", "error",
                "-ss", f"{max(0.0, start_sec):.3f}",
                "-t", f"{max(4.0, window_sec):.3f}",
                "-i", str(source_path),
                "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le",
                str(wav_path),
            ],
            capture_output=True,
            check=True,
            timeout=30,
        )
        actual_dur = _probe_duration_ffprobe(wav_path) or window_sec

        # Run neural separation on the short WAV window
        sep_out = separator.separate_audio_file(str(wav_path))
        sr, stems = _extract_stem_dict(sep_out)
        if hasattr(separator, "samplerate") and getattr(separator, "samplerate"):
            sr = int(getattr(separator, "samplerate"))

        vocals = stems.get("vocals")
        drums = stems.get("drums")
        bass = stems.get("bass")
        other = stems.get("other")
        if vocals is None or drums is None or bass is None or other is None:
            raise RuntimeError(f"Unexpected stems returned by htdemucs: {list(stems.keys())}")

        if part == "outro":
            inst = drums + bass + other
            _encode_array_to_m4a(vocals, sr, tdir / "outro_vocals.m4a")
            _encode_array_to_m4a(inst, sr, tdir / "outro_inst.m4a")
        else:
            beat = drums + bass
            inst = beat + other
            _encode_array_to_m4a(vocals, sr, tdir / "intro_vocals.m4a")
            _encode_array_to_m4a(beat, sr, tdir / "intro_beat.m4a")
            _encode_array_to_m4a(inst, sr, tdir / "intro_inst.m4a")

    elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
    _last_job_finished_at = time.time()

    meta = _read_meta(video_id)
    meta[part] = {
        "start_sec": round(max(0.0, start_sec), 3),
        "duration_sec": round(actual_dur, 3),
        "elapsed_ms": elapsed_ms,
        "created_at": int(time.time()),
    }
    _write_meta(video_id, meta)
    prune_stem_cache_lru()
    logger.info(
        "Neural stem %s separated for %s (start=%.1fs, dur=%.1fs) in %.1fms",
        part, video_id, start_sec, actual_dur, elapsed_ms,
    )
    return meta[part]


async def prepare_stems(
    video_id: str,
    part: StemPart,
    download: Callable[[Path], Awaitable[None]],
    cue_in_sec: Optional[float] = None,
    cue_out_sec: Optional[float] = None,
    duration_sec: Optional[float] = None,
) -> Dict[str, Any]:
    available, _, reason = await asyncio.to_thread(_probe_availability_sync)
    if not available:
        return {"status": "unavailable", "video_id": video_id, "reason": reason}

    parts_needed: list[Literal["intro", "outro"]] = []
    if part in ("outro", "both") and not _part_files_ready(video_id, "outro"):
        parts_needed.append("outro")
    if part in ("intro", "both") and not _part_files_ready(video_id, "intro"):
        parts_needed.append("intro")

    if not parts_needed:
        return {"status": "ready", **get_stems_manifest(video_id)}

    if _failed_cache.get(f"{video_id}:{part}"):
        return {"status": "unavailable", "video_id": video_id, "reason": "Tách stem tạm thất bại"}

    job_key = f"{video_id}:{part}"
    if job_key in _jobs:
        return {"status": "pending", "video_id": video_id}

    cfg = get_stem_config()

    async def _worker() -> None:
        try:
            async with _get_semaphore():
                with tempfile.TemporaryDirectory(prefix="binmusic-stem-src-") as directory:
                    src_path = Path(directory) / "source.audio"
                    await download(src_path)
                    total_dur = duration_sec or await asyncio.to_thread(_probe_duration_ffprobe, src_path)
                    for p in parts_needed:
                        if p == "outro":
                            win = float(cfg["outro_sec"])
                            end_anchor = cue_out_sec if (cue_out_sec and cue_out_sec > win) else total_dur
                            start_s = max(0.0, (end_anchor or win) - win)
                        else:
                            win = float(cfg["intro_sec"])
                            start_s = max(0.0, cue_in_sec or 0.0)
                        await asyncio.to_thread(
                            _separate_window_sync, video_id, src_path, p, start_s, win
                        )
        except Exception as exc:
            logger.warning("Stem separation failed for %s (%s): %s", video_id, part, exc)
            _failed_cache.set(job_key, True, 300)
        finally:
            _jobs.pop(job_key, None)

    _jobs[job_key] = asyncio.create_task(_worker())
    return {"status": "pending", "video_id": video_id}


async def _idle_cache_watchdog() -> None:
    """Release MLX Metal cache after STEM_IDLE_CLEAR_SEC of inactivity."""
    while True:
        await asyncio.sleep(60)
        cfg = get_stem_config()
        if (
            _last_job_finished_at > 0
            and not _jobs
            and (time.time() - _last_job_finished_at) >= cfg["idle_clear_sec"]
        ):
            cleared = await asyncio.to_thread(_clear_mlx_cache_safe)
            if cleared:
                logger.info("Cleared MLX Metal cache after %ds idle", cfg["idle_clear_sec"])


def start_background_tasks() -> None:
    global _idle_task
    STEM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    _probe_availability_sync()
    if _idle_task is None or _idle_task.done():
        try:
            _idle_task = asyncio.create_task(_idle_cache_watchdog())
        except RuntimeError:
            pass


async def shutdown() -> None:
    global _idle_task
    tasks = list(_jobs.values())
    if _idle_task is not None:
        tasks.append(_idle_task)
        _idle_task = None
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
