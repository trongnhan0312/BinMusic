"""Unit tests for BinMusic QA hardening pass:
1. Subscription email sync, 5-device limit eviction, logout unlink, and blocked device enforcement.
2. Lyrics duration matching (<=3s direct, 4-25s offset/TimedText, >25s rejected including plain fallback).
3. Radio / Up-Next exclude_ids filtering.
4. Audio proxy headers (no Content-Length on StreamingResponse, HEAD 206, 503 JSON on upstream error).
"""
from __future__ import annotations

import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.services.licensing import ACCOUNT_DEVICE_LIMIT, LicensingStore
import backend.youtube_service as yt_svc
import backend.main as main_mod


class TestSubscriptionEmailSync(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmpdir.name) / "test_users.db"
        self.store = LicensingStore(db_path=self.db_path)
        self.store.init_db()

    def tearDown(self) -> None:
        if self.store._conn is not None:
            self.store._conn.close()
        self._tmpdir.cleanup()

    def test_pro_sync_max_five_devices_and_logout(self) -> None:
        email = "pro.user@example.com"
        base_now = int(time.time())

        # Link device 1 and grant 30-day Pro via admin_update_device_sync
        self.store.save_device_google_tokens_sync(
            device_id="device-test-0001",
            user_email=email,
            access_token="tok1",
            refresh_token="ref1",
            expires_in=3600,
            claim_slot=True,
        )
        self.store.admin_update_device_sync(
            device_id="device-test-0001",
            plan="PRO_MONTHLY",
            extend_days=30,
        )
        ent1 = self.store.get_entitlement_sync("device-test-0001", user_email=email)
        self.assertEqual(ent1["plan"], "PRO_MONTHLY")
        self.assertTrue(ent1["isPro"])

        # Set device 1 as oldest last_seen_at
        with self.store._lock:
            conn = self.store._get_conn()
            conn.execute("UPDATE devices SET last_seen_at = ? WHERE device_id = ?", (base_now - 600, "device-test-0001"))
            conn.commit()

        # Add 5 more devices (total 6) with increasing last_seen_at -> 6th claims a slot and evicts oldest (device-test-0001)
        for i in range(2, ACCOUNT_DEVICE_LIMIT + 2):
            dev_id = f"device-test-000{i}"
            self.store.save_device_google_tokens_sync(
                device_id=dev_id,
                user_email=email,
                access_token=f"tok{i}",
                refresh_token=f"ref{i}",
                expires_in=3600,
                claim_slot=True,
            )
            with self.store._lock:
                conn = self.store._get_conn()
                conn.execute("UPDATE devices SET last_seen_at = ? WHERE device_id = ?", (base_now + i * 10, dev_id))
                conn.commit()

        # Oldest device (device-test-0001) should have been evicted to FREE; newest 5 keep PRO
        self.assertFalse(self.store.get_entitlement_sync("device-test-0001", user_email=email)["isPro"])
        for i in range(2, ACCOUNT_DEVICE_LIMIT + 2):
            self.assertTrue(
                self.store.get_entitlement_sync(f"device-test-000{i}", user_email=email)["isPro"],
                f"device-test-000{i} should retain PRO access",
            )

        # Logout device-test-0006 -> only device-test-0006 becomes FREE, device-test-0005 remains PRO
        self.store.logout_device_sync("device-test-0006")
        self.assertFalse(self.store.get_entitlement_sync("device-test-0006")["isPro"])
        self.assertTrue(self.store.get_entitlement_sync("device-test-0005", user_email=email)["isPro"])

    def test_blocked_device_flag(self) -> None:
        self.store.get_entitlement_sync("device-block-0001")
        self.assertFalse(self.store.is_device_blocked("device-block-0001"))
        self.store.admin_update_device_sync(device_id="device-block-0001", is_blocked=True)
        self.assertTrue(self.store.is_device_blocked("device-block-0001"))
        self.store.admin_update_device_sync(device_id="device-block-0001", is_blocked=False)
        self.assertFalse(self.store.is_device_blocked("device-block-0001"))


class TestLyricsDurationMatching(unittest.IsolatedAsyncioTestCase):
    async def _run_fetch(self, track_dur: int, candidate_dur: int, synced: str, plain: str = ""):
        lrclib_row = {
            "trackName": "Test Song",
            "artistName": "Test Artist",
            "duration": candidate_dur,
            "syncedLyrics": synced,
            "plainLyrics": plain,
        }
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.raise_for_status = MagicMock()
        fake_resp.json.return_value = [lrclib_row]

        fake_client = MagicMock()
        fake_client.get = AsyncMock(return_value=fake_resp)

        with patch("backend.youtube_service._get_yt_http_client", return_value=fake_client), \
             patch("backend.youtube_service._fetch_youtube_manual_captions", new=AsyncMock(return_value=([], 0.0))):
            return await yt_svc.fetch_lyrics(
                video_id=f"vid_{track_dur}_{candidate_dur}",
                title="Test Song",
                artist="Test Artist",
                duration=track_dur,
            )

    async def test_within_3s_uses_synced_directly(self) -> None:
        res = await self._run_fetch(200, 202, "[00:10.00] Hello world")
        self.assertTrue(res["synced"])
        self.assertEqual(res["source"], "LRCLib")
        self.assertEqual(res.get("suggested_offset_sec"), 0.0)

    async def test_between_4_and_25s_returns_suggested_offset(self) -> None:
        res = await self._run_fetch(210, 200, "[00:10.00] Hello world")
        self.assertTrue(res["synced"])
        self.assertEqual(res["source"], "LRCLib")
        self.assertAlmostEqual(res.get("suggested_offset_sec", 0.0), 10.0, places=1)

    async def test_over_25s_rejects_synced_and_plain_fallback(self) -> None:
        res = await self._run_fetch(260, 200, "[00:10.00] Wrong remix", plain="Wrong remix plain")
        self.assertFalse(res["synced"])
        self.assertEqual(res["type"], "none")
        self.assertEqual(res["lines"], [])


class TestQueueExcludeIds(unittest.IsolatedAsyncioTestCase):
    async def test_fetch_up_next_excludes_given_ids(self) -> None:
        seed_id = "aaaaaaaaaaa"
        cache_key = hashlib.sha256(json.dumps([seed_id, None, False, None, None]).encode()).hexdigest()
        yt_svc._UP_NEXT_CACHE.set(
            cache_key,
            {
                "items": [
                    {"videoID": "aaaaaaaaaaa", "title": "Seed", "channelName": "A", "duration": 200, "music_type": "MUSIC_VIDEO_TYPE_ATV"},
                    {"videoID": "bbbbbbbbbbb", "title": "Excluded", "channelName": "B", "duration": 200, "music_type": "MUSIC_VIDEO_TYPE_ATV"},
                    {"videoID": "ccccccccccc", "title": "Kept Track", "channelName": "C", "duration": 200, "music_type": "MUSIC_VIDEO_TYPE_ATV"},
                ],
                "continuation": None,
            },
            60,
        )
        result = await yt_svc.fetch_up_next(
            video_id=seed_id,
            continuation=None,
            exclude_ids=["bbbbbbbbbbb"],
            limit=10,
        )
        returned_ids = [t["videoID"] for t in result["tracks"]]
        self.assertNotIn("aaaaaaaaaaa", returned_ids)
        self.assertNotIn("bbbbbbbbbbb", returned_ids)
        self.assertIn("ccccccccccc", returned_ids)


class TestAudioProxyHeadersAndErrors(unittest.TestCase):
    def test_streaming_response_omits_content_length_and_safari_probe_keeps_it(self) -> None:
        import httpx

        def _make_upstream(cr: str, cl: str, payload: bytes):
            up = MagicMock()
            up.status_code = 206
            up.headers = httpx.Headers({
                "content-type": "audio/mp4",
                "content-length": cl,
                "content-range": cr,
            })
            up.aclose = AsyncMock(return_value=None)

            async def _aiter(chunk_size: int = 65536):
                yield payload

            up.aiter_bytes = _aiter
            return up

        fake_info = {"url": "https://rr1---sn.googlevideo.com/videoplayback", "mime_type": "audio/mp4"}

        with TestClient(main_mod.app) as client, \
             patch.object(main_mod, "_resolve_stream_for_proxy", new=AsyncMock(return_value=fake_info)):
            # 1. Open-ended stream (Range: bytes=0-) -> StreamingResponse MUST NOT forward Content-Length
            with patch.object(
                main_mod,
                "_open_audio_cdn",
                new=AsyncMock(return_value=(_make_upstream("bytes 0-99999/100000", "100000", b"\x00" * 1024), fake_info)),
            ):
                get_resp = client.get(
                    "/api/stream/audio/dQw4w9WgXcQ",
                    headers={"Range": "bytes=0-"},
                )
                self.assertEqual(get_resp.status_code, 206)
                self.assertEqual(get_resp.headers.get("accept-ranges"), "bytes")
                self.assertEqual(get_resp.headers.get("x-accel-buffering"), "no")
                self.assertNotIn("content-length", {k.lower() for k in get_resp.headers.keys()})

            # 2. Safari AVFoundation tiny probe (Range: bytes=0-1) -> fixed Response WITH exact Content-Length: 2
            with patch.object(
                main_mod,
                "_open_audio_cdn",
                new=AsyncMock(return_value=(_make_upstream("bytes 0-1/100000", "2", b"\x00\x01"), fake_info)),
            ):
                probe_resp = client.get(
                    "/api/stream/audio/dQw4w9WgXcQ",
                    headers={"Range": "bytes=0-1"},
                )
                self.assertEqual(probe_resp.status_code, 206)
                self.assertEqual(probe_resp.headers.get("content-length"), "2")
                self.assertEqual(probe_resp.content, b"\x00\x01")

            # 3. HEAD request -> returns 206 with Content-Range
            with patch.object(
                main_mod,
                "_open_audio_cdn",
                new=AsyncMock(return_value=(_make_upstream("bytes 0-1023/100000", "1024", b""), fake_info)),
            ):
                head_resp = client.head(
                    "/api/stream/audio/dQw4w9WgXcQ",
                    headers={"Range": "bytes=0-1023"},
                )
                self.assertEqual(head_resp.status_code, 206)
                self.assertEqual(head_resp.headers.get("content-range"), "bytes 0-1023/100000")

    def test_rejected_url_bypasses_innertube_to_ytdlp(self) -> None:
        import asyncio
        import backend.services.streamer as st

        fallback_payload = {
            "stream_url": "https://rr2---sn.googlevideo.com/videoplayback?c=WEB",
            "http_headers": {"User-Agent": "Mozilla/5.0"},
            "content_type": "audio/mp4",
            "mimeType": "audio/mp4",
            "filesize": 123456,
            "duration": 200.0,
            "resolver": "ytdlp:default",
        }
        innertube_mock = AsyncMock(side_effect=AssertionError("InnerTube must be skipped on rejected_url retry"))
        with patch.object(st, "resolve_via_innertube", new=innertube_mock), \
             patch.object(st, "_resolve_blocking", return_value=fallback_payload) as ytdlp_mock:
            res = asyncio.run(
                st.resolve_audio_info_async(
                    "8sVtL0o-v7U",
                    quality="high",
                    rejected_url="https://rr1---sn.googlevideo.com/videoplayback?c=ANDROID_VR",
                )
            )
            self.assertEqual(res["resolver"], "ytdlp:default")
            innertube_mock.assert_not_called()
            ytdlp_mock.assert_called_once()

    def test_upstream_error_returns_503_json(self) -> None:
        fake_info = {"url": "https://rr1---sn.googlevideo.com/videoplayback", "mime_type": "audio/mp4"}
        with TestClient(main_mod.app) as client, \
             patch.object(main_mod, "_resolve_stream_for_proxy", new=AsyncMock(return_value=fake_info)), \
             patch.object(
                 main_mod,
                 "_open_audio_cdn",
                 new=AsyncMock(side_effect=HTTPException(status_code=503, detail="Upstream unavailable")),
             ):
            resp = client.get("/api/stream/audio/dQw4w9WgXcQ", headers={"Range": "bytes=0-1023"})
            self.assertEqual(resp.status_code, 503)
            self.assertIn("detail", resp.json())


class TestMixAnalyzerAndStems(unittest.TestCase):
    def test_camelot_and_harmonic_suggest_order(self) -> None:
        from backend.services import mix_analyzer as ma

        score_same, ok_same = ma.camelot_compatibility("8A", "8A")
        score_adj, ok_adj = ma.camelot_compatibility("12A", "1A")
        score_rel, ok_rel = ma.camelot_compatibility("8A", "8B")
        score_far, ok_far = ma.camelot_compatibility("8A", "2B")
        self.assertTrue(ok_same and ok_adj and ok_rel)
        self.assertFalse(ok_far)
        self.assertGreater(score_same, score_adj)
        self.assertGreater(score_adj, score_far)

        profiles = {
            "cur11111111": {"bpm": 124.0, "camelot_key": "8A", "energy_level": 0.7, "outro_energy": 0.7},
            "bad22222222": {"bpm": 85.0, "camelot_key": "2B", "energy_level": 0.2, "intro_energy": 0.2},
            "good3333333": {"bpm": 126.0, "camelot_key": "9A", "energy_level": 0.75, "intro_energy": 0.72},
        }
        ordered = ma.suggest_mix_order("cur11111111", ["bad22222222", "good3333333"], profiles)
        self.assertEqual(ordered[0]["videoID"], "good3333333")
        self.assertIn(ordered[0]["reason"], ("harmonic_match", "bpm_match"))

    def test_stem_filename_whitelist_blocks_traversal(self) -> None:
        from backend.services import stem_separator as ss

        self.assertIsNone(ss.resolve_stem_file("dQw4w9WgXcQ", "../secret.txt"))
        self.assertIsNone(ss.resolve_stem_file("dQw4w9WgXcQ", "meta.json"))
        self.assertIsNone(ss.resolve_stem_file("dQw4w9WgXcQ", "outro_vocals.m4a/../../etc/passwd"))


if __name__ == "__main__":
    unittest.main()
