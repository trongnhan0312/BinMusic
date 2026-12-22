import asyncio
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, unquote

try:
    from backend.services.cache_store import SingleFlight
except ImportError:
    from services.cache_store import SingleFlight

logger = logging.getLogger("binmusic.licensing")

_BACKEND_DIR = Path(__file__).resolve().parent.parent
USERS_DB_PATH = _BACKEND_DIR / "data" / "binmusic_users.db"

ACCOUNT_DEVICE_LIMIT = 5
ONLINE_TTL_SECONDS = 95.0  # Device considered Online if pinged within last 95s (matches 60s client heartbeat)
FREE_MAX_CROSSFADE_SECONDS = 3
PRO_MAX_CROSSFADE_SECONDS = 25
FREE_MAX_QUEUE_LENGTH = 25
ORDER_TTL_SECONDS = 30 * 60  # 30 minutes

_KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")

PLAN_DEFINITIONS: Dict[str, Dict[str, Any]] = {
    "MONTHLY_30D": {
        "device_plan": "PRO_MONTHLY",
        "duration_days": 30,
        "label": "Pro 1 tháng (30 ngày)",
    },
    "YEARLY_365D": {
        "device_plan": "PRO_YEARLY",
        "duration_days": 365,
        "label": "Pro 1 năm (365 ngày)",
    },
}

VALID_DEVICE_PLANS = ("FREE", "PRO_MONTHLY", "PRO_YEARLY")


def get_admin_access_token() -> str:
    return os.getenv("ADMIN_ACCESS_TOKEN", "").strip()


def get_billing_webhook_secret() -> str:
    return os.getenv("BILLING_WEBHOOK_SECRET", "").strip()


def get_pricing_config() -> dict:
    def price(name: str, default: int) -> int:
        try:
            return int(os.getenv(name) or default)
        except ValueError:
            return default

    monthly = price("PRO_MONTHLY_PRICE", 29000)
    yearly = price("PRO_YEARLY_PRICE", 249000)
    currency = os.getenv("PAYMENT_CURRENCY", "VND").strip() or "VND"
    return {
        "monthly": {"planType": "MONTHLY_30D", "amount": monthly, "currency": currency, "days": 30},
        "yearly": {"planType": "YEARLY_365D", "amount": yearly, "currency": currency, "days": 365},
    }


def get_payment_bank_info(order_code: str, amount: int) -> dict:
    bank_code = os.getenv("PAYMENT_BANK_CODE", "").strip().upper()
    account_no = os.getenv("PAYMENT_ACCOUNT_NO", "").strip()
    account_name = os.getenv("PAYMENT_ACCOUNT_NAME", "BINMUSIC").strip()
    qr_url: Optional[str] = None
    if bank_code and account_no:
        qr_url = (
            f"https://img.vietqr.io/image/{quote(bank_code)}-{quote(account_no)}-compact2.png"
            f"?amount={int(amount)}&addInfo={quote(order_code)}&accountName={quote(account_name)}"
        )
    return {
        "bankCode": bank_code or "MB",
        "accountNo": account_no or "CHUA_CAU_HINH",
        "accountName": account_name,
        "transferContent": order_code,
        "qrUrl": qr_url,
        "configured": bool(bank_code and account_no),
    }


def sanitize_device_id(raw: Optional[str]) -> Optional[str]:
    if not raw:
        return None
    cleaned = raw.strip()
    return cleaned if _DEVICE_ID_RE.match(cleaned) else None


def normalize_email(value: Optional[str]) -> str:
    email = (value or "").strip().lower()
    return email if len(email) <= 180 and re.fullmatch(r"[^@\s]+@[^@\s]+", email) else ""


def detect_platform(user_agent: str) -> str:
    ua = (user_agent or "").lower()
    if "iphone" in ua:
        return "iPhone"
    if "ipad" in ua:
        return "iPad"
    if "android" in ua:
        return "Android"
    if "macintosh" in ua or "mac os" in ua:
        return "macOS"
    if "windows" in ua:
        return "Windows"
    if "linux" in ua:
        return "Linux"
    return "Web"


def generate_license_code() -> str:
    groups = ["".join(secrets.choice(_KEY_ALPHABET) for _ in range(4)) for _ in range(3)]
    return f"BINM-{'-'.join(groups)}"


def generate_order_code() -> str:
    suffix = "".join(secrets.choice(_KEY_ALPHABET) for _ in range(8))
    return f"BIN{suffix}"


def verify_webhook_auth(
    raw_body: bytes,
    header_secret: Optional[str],
    auth_header: Optional[str],
    signature_header: Optional[str],
) -> bool:
    expected = get_billing_webhook_secret()
    if not expected:
        return False

    if header_secret and hmac.compare_digest(header_secret.strip(), expected):
        return True

    if auth_header:
        val = auth_header.strip()
        if val.lower().startswith("bearer "):
            val = val[7:].strip()
        elif val.lower().startswith("apikey "):
            val = val[7:].strip()
        if val and hmac.compare_digest(val, expected):
            return True

    if signature_header:
        sig = signature_header.strip()
        if sig.lower().startswith("sha256="):
            sig = sig[7:].strip()
        digest = hmac.new(expected.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
        if hmac.compare_digest(sig.lower(), digest.lower()):
            return True

    return False


class LicensingStore:
    """Thread-safe SQLite (WAL) store for devices, subscriptions, license keys, and orders."""

    def __init__(self, db_path: Path = USERS_DB_PATH) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None
        self._entitlement_sf = SingleFlight()
        self.online_devices: Dict[str, Dict[str, Any]] = {}
        # Write-batching buffer flushed to SQLite in 1 transaction every 60s
        self._pending_activity: Dict[str, Dict[str, Any]] = {}
        self._blocked_devices: set = set()
        self._activity_lock = threading.Lock()
        self._last_recorded_track: Dict[str, Tuple[str, float]] = {}

    def _get_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            self._db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self._db_path), check_same_thread=False, timeout=5.0)
            conn.row_factory = sqlite3.Row
            conn.create_function("casefold", 1, str.casefold, deterministic=True)
            conn.execute("PRAGMA busy_timeout=5000;")
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA cache_size=-64000;")
            conn.execute("PRAGMA temp_store=MEMORY;")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS google_oauth_accounts (
                    email TEXT PRIMARY KEY,
                    client_id TEXT NOT NULL,
                    access_token TEXT NOT NULL,
                    refresh_token TEXT NOT NULL,
                    expires_at REAL NOT NULL,
                    name TEXT,
                    avatar TEXT
                );
                CREATE TABLE IF NOT EXISTS google_oauth_sessions (
                    session_hash TEXT PRIMARY KEY,
                    email TEXT NOT NULL,
                    expires_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS devices (
                    device_id TEXT PRIMARY KEY,
                    platform TEXT NOT NULL DEFAULT 'Web',
                    device_model TEXT NOT NULL DEFAULT '',
                    user_email TEXT NOT NULL DEFAULT '',
                    user_agent TEXT NOT NULL DEFAULT '',
                    plan TEXT NOT NULL DEFAULT 'FREE',
                    expires_at REAL,
                    is_blocked INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    last_seen_at REAL NOT NULL,
                    updated_at REAL NOT NULL DEFAULT 0,
                    total_plays INTEGER NOT NULL DEFAULT 0,
                    active_license_key TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices(last_seen_at DESC);

                CREATE TABLE IF NOT EXISTS user_subscriptions (
                    email TEXT PRIMARY KEY,
                    tier TEXT NOT NULL,
                    plan_name TEXT NOT NULL,
                    expires_at REAL,
                    license_key TEXT,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS license_keys (
                    code TEXT PRIMARY KEY,
                    plan_type TEXT NOT NULL,
                    duration_days INTEGER,
                    max_devices INTEGER NOT NULL DEFAULT 1,
                    assigned_device_id TEXT,
                    activated_device_ids TEXT NOT NULL DEFAULT '[]',
                    user_email TEXT NOT NULL DEFAULT '',
                    note TEXT NOT NULL DEFAULT '',
                    created_by TEXT NOT NULL DEFAULT 'ADMIN',
                    status TEXT NOT NULL DEFAULT 'ACTIVE',
                    created_at REAL NOT NULL,
                    expires_at REAL
                );
                CREATE INDEX IF NOT EXISTS idx_keys_status ON license_keys(status);
                CREATE INDEX IF NOT EXISTS idx_keys_created ON license_keys(created_at DESC);

                CREATE TABLE IF NOT EXISTS orders (
                    order_code TEXT PRIMARY KEY,
                    device_id TEXT NOT NULL,
                    user_email TEXT NOT NULL DEFAULT '',
                    plan_type TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    currency TEXT NOT NULL DEFAULT 'VND',
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    issued_key TEXT,
                    created_at REAL NOT NULL,
                    paid_at REAL
                );
                CREATE INDEX IF NOT EXISTS idx_orders_device ON orders(device_id);
                CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

                CREATE TABLE IF NOT EXISTS play_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    user_email TEXT NOT NULL DEFAULT '',
                    video_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL DEFAULT '',
                    thumbnail_url TEXT NOT NULL DEFAULT '',
                    duration INTEGER NOT NULL DEFAULT 0,
                    played_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_play_history_device ON play_history(device_id, played_at DESC);
                CREATE INDEX IF NOT EXISTS idx_play_history_email ON play_history(user_email, played_at DESC);
                """
            )
            # Serialize schema inspection and ALTER TABLE across workers.
            conn.execute("BEGIN IMMEDIATE")
            dev_cols = {r[1] for r in conn.execute("PRAGMA table_info(devices)").fetchall()}
            device_columns = {
                "device_model": "TEXT NOT NULL DEFAULT ''",
                "device_name": "TEXT NOT NULL DEFAULT ''",
                "device_hardware": "TEXT NOT NULL DEFAULT ''",
                "account_slot": "INTEGER NOT NULL DEFAULT 0",
                "independent_plan": "TEXT NOT NULL DEFAULT 'FREE'",
                "independent_expires_at": "REAL",
                "independent_key": "TEXT",
                "user_email": "TEXT NOT NULL DEFAULT ''",
                "plan": "TEXT NOT NULL DEFAULT 'FREE'",
                "expires_at": "REAL",
                "updated_at": "REAL NOT NULL DEFAULT 0",
                "google_access_token": "TEXT NOT NULL DEFAULT ''",
                "google_refresh_token": "TEXT NOT NULL DEFAULT ''",
                "google_token_expires_at": "REAL",
            }
            for column, definition in device_columns.items():
                if column not in dev_cols:
                    conn.execute(f"ALTER TABLE devices ADD COLUMN {column} {definition}")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_devices_plan ON devices(plan)")
            conn.execute("UPDATE devices SET updated_at = last_seen_at WHERE updated_at = 0")
            key_cols = {r[1] for r in conn.execute("PRAGMA table_info(license_keys)").fetchall()}
            if "user_email" not in key_cols:
                conn.execute("ALTER TABLE license_keys ADD COLUMN user_email TEXT NOT NULL DEFAULT ''")
            ord_cols = {r[1] for r in conn.execute("PRAGMA table_info(orders)").fetchall()}
            if "user_email" not in ord_cols:
                conn.execute("ALTER TABLE orders ADD COLUMN user_email TEXT NOT NULL DEFAULT ''")
            # Create email indexes AFTER ensuring columns exist on migrated DBs
            conn.execute("CREATE INDEX IF NOT EXISTS idx_devices_email ON devices(user_email)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_keys_email ON license_keys(user_email)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(user_email)")
            # Migrate any legacy TRIAL rows cleanly to permanent FREE tier
            conn.execute("UPDATE devices SET plan = 'FREE', expires_at = NULL WHERE UPPER(plan) = 'TRIAL'")
            # Migrate legacy VIP_FREE devices and GIFT_* keys to PRO_MONTHLY / PRO_YEARLY
            mig_now = time.time()
            conn.execute(
                """
                UPDATE devices
                SET plan = 'PRO_MONTHLY'
                WHERE UPPER(plan) = 'VIP_FREE'
                  AND expires_at IS NOT NULL
                  AND expires_at > ?
                  AND (expires_at - ?) <= ?
                """,
                (mig_now, mig_now, 45 * 86400),
            )
            conn.execute(
                """
                UPDATE devices
                SET plan = 'PRO_YEARLY',
                    expires_at = COALESCE(expires_at, ?)
                WHERE UPPER(plan) = 'VIP_FREE'
                  AND (expires_at IS NULL OR expires_at > ?)
                """,
                (mig_now + 365 * 86400, mig_now),
            )
            conn.execute(
                "UPDATE devices SET plan = 'FREE', expires_at = NULL WHERE UPPER(plan) = 'VIP_FREE'"
            )
            conn.execute(
                """
                UPDATE license_keys
                SET plan_type = 'MONTHLY_30D', duration_days = 30
                WHERE UPPER(plan_type) = 'GIFT_FREE_30D'
                """
            )
            conn.execute(
                """
                UPDATE license_keys
                SET plan_type = 'YEARLY_365D',
                    duration_days = 365,
                    expires_at = CASE
                        WHEN expires_at IS NULL AND status = 'ACTIVE' THEN ?
                        ELSE expires_at
                    END
                WHERE UPPER(plan_type) IN ('GIFT_FREE_365D', 'GIFT_LIFETIME')
                """,
                (mig_now + 365 * 86400,),
            )
            if "account_slot" not in dev_cols:
                conn.execute("UPDATE devices SET user_email = LOWER(TRIM(COALESCE(user_email, '')))")
                conn.execute("UPDATE devices SET user_email = '' WHERE user_email NOT LIKE '%@%'")
                conn.execute("UPDATE license_keys SET user_email = LOWER(TRIM(COALESCE(user_email, '')))")
                conn.execute(
                    """
                    UPDATE devices SET independent_plan = plan, independent_expires_at = expires_at,
                        independent_key = active_license_key
                    WHERE plan IN ('PRO_MONTHLY', 'PRO_YEARLY') AND expires_at > ?
                      AND (user_email = '' OR EXISTS (
                          SELECT 1 FROM license_keys WHERE code = active_license_key
                            AND user_email = '' AND status = 'ACTIVE'
                      ))
                    """, (mig_now,),
                )
                conn.execute(
                    """
                    INSERT OR IGNORE INTO user_subscriptions
                    SELECT user_email, 'pro', plan, expires_at, active_license_key, ?
                    FROM devices WHERE user_email LIKE '%@%' AND plan IN ('PRO_MONTHLY', 'PRO_YEARLY')
                      AND expires_at > ? AND (active_license_key IS NULL OR NOT EXISTS (
                          SELECT 1 FROM license_keys WHERE code = active_license_key AND status != 'ACTIVE'
                      ))
                    ORDER BY expires_at DESC, last_seen_at DESC, device_id
                    """, (mig_now, mig_now),
                )
                conn.execute(
                    """
                    INSERT OR IGNORE INTO user_subscriptions
                    SELECT user_email, 'pro',
                        CASE plan_type WHEN 'YEARLY_365D' THEN 'PRO_YEARLY' ELSE 'PRO_MONTHLY' END,
                        expires_at, code, ?
                    FROM license_keys WHERE user_email LIKE '%@%' AND status = 'ACTIVE'
                      AND plan_type IN ('MONTHLY_30D', 'YEARLY_365D') AND expires_at > ?
                    ORDER BY expires_at DESC, created_at DESC, code
                    """, (mig_now, mig_now),
                )
                for row in conn.execute("SELECT email FROM user_subscriptions").fetchall():
                    self._sync_account_locked(conn, row["email"])
            conn.commit()
            blocked_rows = conn.execute("SELECT device_id FROM devices WHERE is_blocked = 1").fetchall()
            with self._activity_lock:
                self._blocked_devices = {str(r[0]) for r in blocked_rows}
            self._conn = conn
        return self._conn

    def init_db(self) -> None:
        with self._lock:
            self._get_conn()

    def is_device_blocked(self, device_id: Optional[str]) -> bool:
        clean_id = sanitize_device_id(device_id)
        if not clean_id:
            return False
        if self._conn is None:
            self.init_db()
        with self._activity_lock:
            return clean_id in self._blocked_devices

    def _ensure_device_row_locked(
        self, conn: sqlite3.Connection, device_id: str, user_agent: str = "",
        platform_override: Optional[str] = None, device_model: Optional[str] = None,
        user_email: Optional[str] = None, device_hardware: str = "",
    ) -> sqlite3.Row:
        now = time.time()
        row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO devices (device_id, platform, created_at, last_seen_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (device_id, platform_override or detect_platform(user_agent), now, now, now),
            )
            row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()

        model = unquote((device_model or "").strip())[:120]
        hardware = device_hardware if re.fullmatch(r"iphone:[0-9]{3,4}x[0-9]{3,4}@[0-9.]{1,6}", device_hardware) else ""
        email = normalize_email(user_email)
        previous_email = row["user_email"]
        linked = bool(email and email != previous_email)
        if email and hardware and model.startswith("iPhone") and not model.endswith(" (PWA)"):
            peer = conn.execute(
                """
                SELECT device_model FROM devices WHERE user_email = ? AND device_hardware = ?
                  AND device_id != ? AND device_model LIKE 'iPhone % (PWA)' AND device_model NOT LIKE '%/%'
                ORDER BY last_seen_at DESC LIMIT 1
                """, (email, hardware, device_id),
            ).fetchone()
            if peer and model.endswith(")"):
                model = peer["device_model"].removesuffix(" (PWA)") + " (" + model.rsplit(" (", 1)[-1]

        if linked:
            conn.execute(
                """
                UPDATE devices SET user_email = ?, account_slot = 0, google_access_token = '',
                    google_refresh_token = '', google_token_expires_at = NULL WHERE device_id = ?
                """, (email, device_id),
            )
            self._reset_device_plan_locked(conn, device_id)
            if previous_email:
                self._sync_account_locked(conn, previous_email)

        platform = platform_override or (detect_platform(user_agent) if user_agent else row["platform"])
        if model.startswith("iPad"):
            platform = "iPad"
        model_changed = bool(model and model != row["device_model"])
        hardware_changed = bool(hardware and hardware != row["device_hardware"])
        if (email or not previous_email) and (
            linked or model_changed or hardware_changed or now - row["last_seen_at"] >= 30
        ):
            conn.execute(
                """
                UPDATE devices SET last_seen_at = ?, platform = ?,
                    device_model = COALESCE(NULLIF(?, ''), device_model),
                    device_hardware = COALESCE(NULLIF(?, ''), device_hardware),
                    user_agent = COALESCE(NULLIF(?, ''), user_agent)
                WHERE device_id = ?
                """, (now, platform, model, hardware, user_agent[:300], device_id),
            )
        if email:
            self._sync_account_locked(conn, email, device_id if linked else None)
        return conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()

    def _reset_device_plan_locked(self, conn: sqlite3.Connection, device_id: str) -> None:
        conn.execute(
            """
            UPDATE devices SET plan = independent_plan, expires_at = independent_expires_at,
                active_license_key = independent_key, account_slot = 0 WHERE device_id = ?
            """, (device_id,),
        )

    def _sync_account_locked(self, conn: sqlite3.Connection, email: str, preferred: Optional[str] = None) -> None:
        subscription = conn.execute(
            "SELECT * FROM user_subscriptions WHERE email = ? AND tier = 'pro' AND expires_at > ?",
            (email, time.time()),
        ).fetchone()
        devices = conn.execute(
            """
            SELECT * FROM devices WHERE user_email = ?
            ORDER BY CASE WHEN device_id = ? THEN 1 ELSE 0 END DESC,
                account_slot DESC, last_seen_at DESC, device_id
            """, (email, preferred),
        ).fetchall()
        remaining = ACCOUNT_DEVICE_LIMIT if subscription else 0
        for device in devices:
            if remaining and not device["is_blocked"]:
                remaining -= 1
                values = (subscription["plan_name"], subscription["expires_at"], subscription["license_key"], 1)
            else:
                values = (device["independent_plan"], device["independent_expires_at"], device["independent_key"], 0)
            if values != (device["plan"], device["expires_at"], device["active_license_key"], device["account_slot"]):
                conn.execute(
                    "UPDATE devices SET plan = ?, expires_at = ?, active_license_key = ?, account_slot = ? WHERE device_id = ?",
                    (*values, device["device_id"]),
                )

    def _set_subscription_locked(
        self, conn: sqlite3.Connection, email: str, plan: str,
        expires_at: Optional[float], key: Optional[str],
    ) -> None:
        conn.execute(
            """
            INSERT INTO user_subscriptions (email, tier, plan_name, expires_at, license_key, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(email) DO UPDATE SET tier = excluded.tier, plan_name = excluded.plan_name,
                expires_at = excluded.expires_at, license_key = excluded.license_key, updated_at = excluded.updated_at
            """, (email, "free" if plan == "FREE" else "pro", plan, expires_at, key, time.time()),
        )
        self._sync_account_locked(conn, email)

    def _device_display_name(self, row: sqlite3.Row | dict) -> str:
        fields = dict(row)
        return fields.get("device_name") or fields.get("device_model") or fields["platform"]

    def _prune_stale_online(self, now: float) -> None:
        stale = [
            did
            for did, info in self.online_devices.items()
            if now - float(info.get("last_ping") or 0) > ONLINE_TTL_SECONDS
        ]
        for did in stale:
            self.online_devices.pop(did, None)

    def _buffer_activity(
        self,
        device_id: str,
        now: float,
        user_agent: str = "",
        device_model: Optional[str] = None,
        increment_play: bool = False,
    ) -> None:
        clean_model = unquote((device_model or "").strip())[:120]
        clean_ua = (user_agent or "")[:240]
        with self._activity_lock:
            entry = self._pending_activity.get(device_id)
            if entry is None:
                self._pending_activity[device_id] = {
                    "last_seen_at": now,
                    "delta_plays": 1 if increment_play else 0,
                    "device_model": clean_model,
                    "user_agent": clean_ua,
                }
            else:
                if now > entry["last_seen_at"]:
                    entry["last_seen_at"] = now
                if increment_play:
                    entry["delta_plays"] += 1
                if clean_model:
                    entry["device_model"] = clean_model
                if clean_ua:
                    entry["user_agent"] = clean_ua

    def flush_pending_activity_sync(self) -> int:
        """Flushes all buffered last_seen_at and play_count updates to SQLite in 1 transaction."""
        with self._activity_lock:
            if not self._pending_activity:
                return 0
            batch = self._pending_activity
            self._pending_activity = {}

        flushed = 0
        with self._lock:
            conn = self._get_conn()
            for dev_id, item in batch.items():
                last_seen = float(item["last_seen_at"])
                delta_plays = int(item["delta_plays"] or 0)
                model = str(item.get("device_model") or "")
                ua = str(item.get("user_agent") or "")
                cur = conn.execute(
                    """
                    UPDATE devices
                    SET last_seen_at = MAX(last_seen_at, ?),
                        total_plays = total_plays + ?,
                        device_model = CASE WHEN user_email = '' AND ? != '' THEN ? ELSE device_model END,
                        user_agent = CASE WHEN ? != '' THEN ? ELSE user_agent END
                    WHERE device_id = ?
                    """,
                    (last_seen, delta_plays, model, model, ua, ua, dev_id),
                )
                if cur.rowcount == 0:
                    platform = detect_platform(ua)
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO devices (
                            device_id, platform, device_model, user_agent, plan, expires_at,
                            is_blocked, created_at, last_seen_at, total_plays, active_license_key
                        ) VALUES (?, ?, ?, ?, 'FREE', NULL, 0, ?, ?, ?, NULL)
                        """,
                        (dev_id, platform, model, ua, last_seen, last_seen, delta_plays),
                    )
                flushed += 1
            conn.commit()
        return flushed

    def _record_play_history_sync(
        self,
        device_id: str,
        user_email: Optional[str],
        video_id: str,
        title: str,
        artist: str,
        thumbnail_url: str,
        duration: int,
        now: float,
    ) -> None:
        clean_title = (title or "").strip()[:180]
        if not clean_title or clean_title.lower().startswith("quảng cáo"):
            return
        clean_vid = (video_id or "").strip()[:40]
        dedupe_key = clean_vid or clean_title.lower()
        prev = self._last_recorded_track.get(device_id)
        if prev is not None and prev[0] == dedupe_key and (now - prev[1]) < 120.0:
            return
        self._last_recorded_track[device_id] = (dedupe_key, now)
        if len(self._last_recorded_track) > 1000:
            cutoff = now - 300.0
            for k in [dk for dk, (_, ts) in self._last_recorded_track.items() if ts < cutoff]:
                self._last_recorded_track.pop(k, None)

        clean_artist = (artist or "").strip()[:140]
        clean_thumb = (thumbnail_url or "").strip()[:400]
        safe_dur = max(0, int(duration or 0))
        norm_email = (user_email or "").strip().lower()

        with self._lock:
            try:
                conn = self._get_conn()
                if not norm_email:
                    dev_row = conn.execute(
                        "SELECT user_email FROM devices WHERE device_id = ?",
                        (device_id,),
                    ).fetchone()
                    if dev_row and dev_row["user_email"]:
                        norm_email = str(dev_row["user_email"]).strip().lower()
                conn.execute(
                    """
                    INSERT INTO play_history (
                        device_id, user_email, video_id, title, artist, thumbnail_url, duration, played_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (device_id, norm_email, clean_vid, clean_title, clean_artist, clean_thumb, safe_dur, now),
                )
                # Keep at most 500 recent rows per device so SQLite stays lean
                conn.execute(
                    """
                    DELETE FROM play_history
                    WHERE device_id = ? AND id NOT IN (
                        SELECT id FROM play_history WHERE device_id = ? ORDER BY played_at DESC LIMIT 500
                    )
                    """,
                    (device_id, device_id),
                )
                conn.commit()
            except Exception as exc:
                logger.debug("record_play_history error: %s", exc)

    def admin_get_listening_history_sync(
        self,
        device_id: Optional[str] = None,
        user_email: Optional[str] = None,
        limit: int = 100,
    ) -> dict:
        safe_limit = max(1, min(300, int(limit or 100)))
        norm_email = (user_email or "").strip().lower()
        clean_dev = (device_id or "").strip()

        with self._lock:
            conn = self._get_conn()
            dev_model = ""
            resolved_email = norm_email
            if clean_dev:
                drow = conn.execute(
                    "SELECT device_model, platform, user_email FROM devices WHERE device_id = ?",
                    (clean_dev,),
                ).fetchone()
                if drow:
                    dev_model = str(drow["device_model"] or drow["platform"] or "")
                    if not resolved_email and drow["user_email"]:
                        resolved_email = str(drow["user_email"]).strip().lower()

            if norm_email:
                rows = conn.execute(
                    """
                    SELECT h.id, h.device_id, h.user_email, h.video_id, h.title, h.artist,
                           h.thumbnail_url, h.duration, h.played_at,
                           COALESCE(NULLIF(d.device_model, ''), d.platform, '') AS device_model
                    FROM play_history h
                    LEFT JOIN devices d ON d.device_id = h.device_id
                    WHERE LOWER(h.user_email) = ?
                    ORDER BY h.played_at DESC
                    LIMIT ?
                    """,
                    (norm_email, safe_limit),
                ).fetchall()
                total_row = conn.execute(
                    "SELECT COUNT(*) AS cnt, COUNT(DISTINCT COALESCE(NULLIF(video_id, ''), LOWER(title))) AS uniq FROM play_history WHERE LOWER(user_email) = ?",
                    (norm_email,),
                ).fetchone()
                mode = "account"
            else:
                rows = conn.execute(
                    """
                    SELECT h.id, h.device_id, h.user_email, h.video_id, h.title, h.artist,
                           h.thumbnail_url, h.duration, h.played_at,
                           COALESCE(NULLIF(d.device_model, ''), d.platform, '') AS device_model
                    FROM play_history h
                    LEFT JOIN devices d ON d.device_id = h.device_id
                    WHERE h.device_id = ?
                    ORDER BY h.played_at DESC
                    LIMIT ?
                    """,
                    (clean_dev, safe_limit),
                ).fetchall()
                total_row = conn.execute(
                    "SELECT COUNT(*) AS cnt, COUNT(DISTINCT COALESCE(NULLIF(video_id, ''), LOWER(title))) AS uniq FROM play_history WHERE device_id = ?",
                    (clean_dev,),
                ).fetchone()
                mode = "device"

            items = [
                {
                    "id": int(r["id"]),
                    "deviceId": str(r["device_id"]),
                    "deviceModel": str(r["device_model"] or ""),
                    "userEmail": str(r["user_email"] or "") or None,
                    "videoId": str(r["video_id"] or ""),
                    "title": str(r["title"] or ""),
                    "artist": str(r["artist"] or ""),
                    "thumbnailUrl": str(r["thumbnail_url"] or ""),
                    "duration": int(r["duration"] or 0),
                    "playedAt": float(r["played_at"]),
                }
                for r in rows
            ]
            return {
                "mode": mode,
                "deviceId": clean_dev or None,
                "deviceModel": dev_model or None,
                "userEmail": resolved_email or None,
                "total": int(total_row["cnt"]) if total_row else len(items),
                "uniqueTracks": int(total_row["uniq"]) if total_row else len(items),
                "items": items,
            }

    def record_heartbeat_sync(
        self,
        device_id: str,
        device_model: str = "",
        is_playing: bool = False,
        current_track: Optional[str] = None,
        user_agent: str = "",
        user_email: Optional[str] = None,
        device_hardware: str = "",
        current_video_id: Optional[str] = None,
        current_artist: Optional[str] = None,
        current_thumbnail: Optional[str] = None,
        current_duration: Optional[int] = None,
    ) -> dict:
        """Record playback presence, log listening history, and reconcile access for a verified account."""
        now = time.time()
        clean_model = unquote((device_model or "").strip())[:120]
        clean_track = (current_track or "").strip()[:160] or None

        self.online_devices[device_id] = {
            "last_ping": now,
            "is_playing": bool(is_playing),
            "current_track": clean_track if is_playing else None,
            "device_model": clean_model,
        }
        if len(self.online_devices) > 500:
            self._prune_stale_online(now)

        if is_playing and clean_track:
            self._record_play_history_sync(
                device_id=device_id,
                user_email=user_email,
                video_id=current_video_id or "",
                title=clean_track,
                artist=current_artist or "",
                thumbnail_url=current_thumbnail or "",
                duration=int(current_duration or 0),
                now=now,
            )

        self._buffer_activity(
            device_id,
            now=now,
            user_agent=user_agent,
            device_model=None if user_email else clean_model,
            increment_play=False,
        )
        entitlement = self.get_entitlement_sync(
            device_id, user_agent, device_model=clean_model, user_email=user_email, device_hardware=device_hardware,
        ) if user_email else None
        return {"ok": True, "online": True, "entitlement": entitlement}

    def mark_device_offline(self, device_id: str) -> None:
        self.online_devices.pop(device_id, None)

    def free_entitlement(self, device_id: str, user_agent: str = "") -> dict:
        now = time.time()
        return self._row_to_entitlement({
            "device_id": device_id, "platform": detect_platform(user_agent), "user_email": "",
            "plan": "FREE", "expires_at": None, "is_blocked": False, "active_license_key": None,
            "total_plays": 0, "created_at": now, "last_seen_at": now,
        })

    def _row_to_entitlement(self, row: sqlite3.Row | dict) -> dict:
        now = time.time()
        plan = str(row["plan"] or "FREE")
        expires_at = float(row["expires_at"]) if row["expires_at"] is not None else None
        is_blocked = bool(row["is_blocked"])
        created_at = float(row["created_at"])

        is_paid_active = plan in ("PRO_MONTHLY", "PRO_YEARLY") and (
            expires_at is not None and expires_at > now
        )
        if not is_paid_active:
            plan = "FREE"
            expires_at = None

        has_pro_access = is_paid_active and not is_blocked
        has_ads = not has_pro_access

        return {
            "deviceId": row["device_id"],
            "platform": row["platform"],
            "deviceName": self._device_display_name(row),
            "customDeviceName": dict(row).get("device_name") or None,
            "userEmail": (str(row["user_email"] or "") or None) if "user_email" in row.keys() else None,
            "plan": plan,
            "isPro": has_pro_access,
            "hasAds": has_ads,
            "has_ads": has_ads,
            "hasProAccess": has_pro_access,
            "expiresAt": expires_at,
            "isLifetime": False,
            "isBlocked": is_blocked,
            "activeLicenseKey": row["active_license_key"],
            "totalPlays": int(row["total_plays"] or 0),
            "createdAt": created_at,
            "lastSeenAt": float(row["last_seen_at"]),
            "limits": {
                "maxCrossfadeSeconds": PRO_MAX_CROSSFADE_SECONDS if has_pro_access else FREE_MAX_CROSSFADE_SECONDS,
                "maxQueueLength": None if has_pro_access else FREE_MAX_QUEUE_LENGTH,
                "canUseAutoMix": has_pro_access,
                "canUseHighQuality": has_pro_access,
                "freeMaxBitrateKbps": 128,
            },
            "features": {
                "has_ads": has_ads,
                "allow_automix": has_pro_access,
                "allow_high_quality": has_pro_access,
                "allow_skip_non_music": has_pro_access,
            },
            "pricing": get_pricing_config(),
        }

    def create_google_session(
        self, session_hash: str, email: str, client_id: str, tokens: dict,
        name: Optional[str], avatar: Optional[str], ttl: int,
        device_id: Optional[str] = None, user_agent: str = "",
    ) -> bool:
        now = time.time()
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT refresh_token FROM google_oauth_accounts WHERE email = ? AND client_id = ?",
                (email, client_id),
            ).fetchone()
            refresh = tokens.get("refresh_token") or (existing["refresh_token"] if existing else None)
            if not refresh:
                return False
            conn.execute(
                """
                INSERT INTO google_oauth_accounts (email, client_id, access_token, refresh_token, expires_at, name, avatar)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(email) DO UPDATE SET client_id = excluded.client_id,
                    access_token = excluded.access_token, refresh_token = excluded.refresh_token,
                    expires_at = excluded.expires_at, name = excluded.name, avatar = excluded.avatar
                """,
                (email, client_id, tokens["access_token"], refresh, now + int(tokens.get("expires_in") or 3600), name, avatar),
            )
            conn.execute("DELETE FROM google_oauth_sessions WHERE expires_at <= ?", (now,))
            conn.execute(
                "INSERT INTO google_oauth_sessions (session_hash, email, expires_at) VALUES (?, ?, ?)",
                (session_hash, email, now + ttl),
            )
            if device_id:
                self._ensure_device_row_locked(conn, device_id, user_agent=user_agent, user_email=email)
                self._sync_account_locked(conn, email, device_id)
        return True

    def get_google_session(self, session_hash: str, client_id: str) -> Optional[dict]:
        with self._lock:
            row = self._get_conn().execute(
                """
                SELECT account.* FROM google_oauth_sessions AS session
                JOIN google_oauth_accounts AS account USING (email)
                WHERE session.session_hash = ? AND session.expires_at > ? AND account.client_id = ?
                """,
                (session_hash, time.time(), client_id),
            ).fetchone()
        return dict(row) if row else None

    def refresh_google_session_tokens(self, account: dict, tokens: dict) -> None:
        with self._lock, self._get_conn() as conn:
            conn.execute(
                """
                UPDATE google_oauth_accounts
                SET access_token = ?, refresh_token = ?, expires_at = ?
                WHERE email = ? AND client_id = ? AND refresh_token = ? AND access_token = ?
                """,
                (tokens["access_token"], tokens.get("refresh_token") or account["refresh_token"],
                 time.time() + int(tokens.get("expires_in") or 3600),
                 account["email"], account["client_id"], account["refresh_token"], account["access_token"]),
            )

    def delete_google_session(self, session_hash: str) -> None:
        with self._lock, self._get_conn() as conn:
            conn.execute("DELETE FROM google_oauth_sessions WHERE session_hash = ?", (session_hash,))

    def save_device_google_tokens_sync(
        self,
        device_id: Optional[str],
        user_email: Optional[str] = None,
        access_token: Optional[str] = None,
        refresh_token: Optional[str] = None,
        expires_in: Optional[int] = None,
        claim_slot: bool = False,
    ) -> None:
        if not device_id and not user_email:
            return
        now = time.time()
        expires_at = now + int(expires_in) if expires_in and int(expires_in) > 0 else (now + 3500 if access_token else None)
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if device_id:
                self._ensure_device_row_locked(conn, device_id, user_email=user_email)
                fields = ["last_seen_at = ?"]
                params: List[Any] = [now]
                if access_token:
                    fields.append("google_access_token = ?")
                    params.append(access_token.strip())
                if refresh_token:
                    fields.append("google_refresh_token = ?")
                    params.append(refresh_token.strip())
                if expires_at is not None:
                    fields.append("google_token_expires_at = ?")
                    params.append(expires_at)
                params.append(device_id)
                conn.execute(f"UPDATE devices SET {', '.join(fields)} WHERE device_id = ?", tuple(params))
                if claim_slot and (email := normalize_email(user_email)):
                    self._sync_account_locked(conn, email, device_id)
            elif user_email:
                fields = ["last_seen_at = ?"]
                params = [now]
                if access_token:
                    fields.append("google_access_token = ?")
                    params.append(access_token.strip())
                if refresh_token:
                    fields.append("google_refresh_token = ?")
                    params.append(refresh_token.strip())
                if expires_at is not None:
                    fields.append("google_token_expires_at = ?")
                    params.append(expires_at)
                params.append(user_email.strip().lower())
                conn.execute(
                    f"UPDATE devices SET {', '.join(fields)} WHERE LOWER(user_email) = ?",
                    tuple(params),
                )

    def get_device_google_tokens_sync(
        self,
        device_id: Optional[str] = None,
        user_email: Optional[str] = None,
    ) -> Optional[dict]:
        if not device_id and not user_email:
            return None
        with self._lock:
            conn = self._get_conn()
            row = None
            if device_id:
                row = conn.execute(
                    """
                    SELECT device_id, user_email, google_access_token, google_refresh_token, google_token_expires_at
                    FROM devices WHERE device_id = ?
                    """,
                    (device_id,),
                ).fetchone()
            if (row is None or (not row["google_access_token"] and not row["google_refresh_token"])) and user_email:
                row = conn.execute(
                    """
                    SELECT device_id, user_email, google_access_token, google_refresh_token, google_token_expires_at
                    FROM devices
                    WHERE LOWER(user_email) = ? AND (google_access_token != '' OR google_refresh_token != '')
                    ORDER BY last_seen_at DESC LIMIT 1
                    """,
                    (user_email.strip().lower(),),
                ).fetchone()
            if row is None:
                return None
            return {
                "device_id": row["device_id"],
                "user_email": (row["user_email"] or "").strip() or None,
                "access_token": (row["google_access_token"] or "").strip() or None,
                "refresh_token": (row["google_refresh_token"] or "").strip() or None,
                "expires_at": float(row["google_token_expires_at"]) if row["google_token_expires_at"] is not None else None,
            }

    def logout_device_sync(
        self, device_id: str, user_email: Optional[str] = None, has_device_cookie: bool = False,
    ) -> dict:
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()
            if not row:
                return self.free_entitlement(device_id)
            email = row["user_email"]
            verified_email = normalize_email(user_email)
            if email and email != verified_email and (verified_email or not has_device_cookie):
                return self._independent_entitlement(row)
            conn.execute(
                """
                UPDATE devices SET user_email = '', google_access_token = '', google_refresh_token = '',
                    google_token_expires_at = NULL, last_seen_at = ? WHERE device_id = ?
                """, (time.time(), device_id),
            )
            self._reset_device_plan_locked(conn, device_id)
            if email:
                self._sync_account_locked(conn, email)
            return self._independent_entitlement(row)

    def _independent_entitlement(self, row: sqlite3.Row) -> dict:
        return self._row_to_entitlement({
            **dict(row), "user_email": "", "plan": row["independent_plan"],
            "expires_at": row["independent_expires_at"], "active_license_key": row["independent_key"],
        })

    def get_entitlement_sync(
        self, device_id: str, user_agent: str = "", platform_override: Optional[str] = None,
        device_model: Optional[str] = None, user_email: Optional[str] = None, device_hardware: str = "",
    ) -> dict:
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = self._ensure_device_row_locked(
                conn, device_id, user_agent, platform_override, device_model, user_email, device_hardware,
            )
            if normalize_email(user_email):
                return self._row_to_entitlement(row)
            return self._independent_entitlement(row)

    async def get_entitlement_async(
        self, device_id: str, user_agent: str = "", platform_override: Optional[str] = None,
        device_model: Optional[str] = None, user_email: Optional[str] = None,
        device_hardware: str = "",
    ) -> dict:
        return await self._entitlement_sf.do(
            json.dumps((device_id, normalize_email(user_email), device_model, device_hardware)),
            lambda: asyncio.to_thread(
                self.get_entitlement_sync, device_id, user_agent, platform_override,
                device_model, user_email, device_hardware,
            ),
        )

    def record_device_activity_sync(
        self,
        device_id: str,
        user_agent: str = "",
        device_model: Optional[str] = None,
        increment_play: bool = False,
    ) -> bool:
        """Buffers device presence / play count in RAM (flushed every 60s) and checks blocked set in 0ms."""
        self._buffer_activity(
            device_id,
            now=time.time(),
            user_agent=user_agent,
            device_model=device_model,
            increment_play=increment_play,
        )
        with self._activity_lock:
            return device_id in self._blocked_devices

    def _issue_unique_key_locked(
        self,
        conn: sqlite3.Connection,
        plan_type: str,
        max_devices: int = 1,
        assigned_device_id: Optional[str] = None,
        note: str = "",
        created_by: str = "ADMIN",
        auto_activate_device_id: Optional[str] = None,
        user_email: str = "",
    ) -> dict:
        if plan_type not in PLAN_DEFINITIONS:
            raise ValueError(f"Gói không hợp lệ: {plan_type}")
        spec = PLAN_DEFINITIONS[plan_type]
        duration_days = spec["duration_days"]
        now = time.time()
        clean_email = normalize_email(user_email)

        code = generate_license_code()
        for _ in range(12):
            exists = conn.execute("SELECT 1 FROM license_keys WHERE code = ?", (code,)).fetchone()
            if not exists:
                break
            code = generate_license_code()

        activated: List[str] = []
        key_expires_at: Optional[float] = None

        if auto_activate_device_id:
            activated.append(auto_activate_device_id)
            key_expires_at = (now + duration_days * 86400) if duration_days is not None else None

        conn.execute(
            """
            INSERT INTO license_keys (
                code, plan_type, duration_days, max_devices, assigned_device_id,
                activated_device_ids, user_email, note, created_by, status, created_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
            """,
            (
                code,
                plan_type,
                duration_days,
                max(1, min(20, int(max_devices))),
                assigned_device_id,
                json.dumps(activated),
                clean_email,
                (note or "").strip()[:240],
                created_by,
                now,
                key_expires_at,
            ),
        )

        if auto_activate_device_id:
            self._apply_plan_to_device_locked(
                conn,
                device_id=auto_activate_device_id,
                device_plan=spec["device_plan"],
                duration_days=duration_days,
                license_code=code,
                user_email=clean_email,
            )

        row = conn.execute("SELECT * FROM license_keys WHERE code = ?", (code,)).fetchone()
        return self._serialize_key(row)

    def _apply_plan_to_device_locked(
        self, conn: sqlite3.Connection, device_id: str, device_plan: str,
        duration_days: Optional[int], license_code: Optional[str], user_email: str = "",
    ) -> None:
        now = time.time()
        email = normalize_email(user_email)
        row = self._ensure_device_row_locked(conn, device_id)
        source = conn.execute("SELECT expires_at FROM user_subscriptions WHERE email = ?", (email,)).fetchone() if email else None
        previous_expiry = source["expires_at"] if source else row["independent_expires_at"] if not email else None
        expires_at = max(now, previous_expiry or 0) + duration_days * 86400 if duration_days is not None else None
        if email:
            self._set_subscription_locked(conn, email, device_plan, expires_at, license_code)
            if license_code:
                conn.execute("UPDATE license_keys SET expires_at = ? WHERE code = ?", (expires_at, license_code))
        else:
            self._set_independent_plan_locked(conn, device_id, device_plan, expires_at, license_code)

    def _set_independent_plan_locked(
        self, conn: sqlite3.Connection, device_id: str, plan: str,
        expires_at: Optional[float], key: Optional[str],
    ) -> None:
        conn.execute(
            "UPDATE devices SET independent_plan = ?, independent_expires_at = ?, independent_key = ? WHERE device_id = ?",
            (plan, expires_at, key, device_id),
        )
        row = conn.execute("SELECT user_email, account_slot FROM devices WHERE device_id = ?", (device_id,)).fetchone()
        if row["user_email"]:
            self._sync_account_locked(conn, row["user_email"])
        else:
            self._reset_device_plan_locked(conn, device_id)

    def activate_license_sync(
        self, code_raw: str, device_id: str, user_agent: str = "", user_email: Optional[str] = None,
    ) -> dict:
        code = (code_raw or "").strip().upper()
        if not code:
            raise ValueError("Vui lòng nhập mã License Key.")

        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            dev_row = self._ensure_device_row_locked(conn, device_id, user_agent=user_agent, user_email=user_email)
            if dev_row["is_blocked"]:
                raise PermissionError("Thiết bị này đang bị khóa.")

            key_row = conn.execute("SELECT * FROM license_keys WHERE code = ?", (code,)).fetchone()
            if key_row is None:
                raise ValueError("Mã License Key không tồn tại.")

            key_email = normalize_email(key_row["user_email"])
            if key_email and key_email != normalize_email(user_email):
                raise PermissionError("License Key thuộc tài khoản Google khác.")

            status = str(key_row["status"] or "ACTIVE")
            if status == "REVOKED":
                raise ValueError("Mã License Key này đã bị thu hồi.")
            if status == "EXPIRED":
                raise ValueError("Mã License Key này đã hết hạn.")

            now = time.time()
            key_expires_at = float(key_row["expires_at"]) if key_row["expires_at"] is not None else None
            if key_expires_at is not None and key_expires_at <= now:
                conn.execute("UPDATE license_keys SET status = 'EXPIRED' WHERE code = ?", (code,))
                conn.commit()
                raise ValueError("Mã License Key này đã hết hạn sử dụng.")

            max_devices = int(key_row["max_devices"] or 1)
            assigned = key_row["assigned_device_id"]
            if not key_email and assigned and assigned != device_id:
                raise ValueError(
                    f"License Key này đã được kích hoạt trên thiết bị khác (tối đa {max_devices} thiết bị)."
                )

            try:
                activated: List[str] = json.loads(key_row["activated_device_ids"] or "[]")
            except Exception:
                activated = []

            already_activated = device_id in activated
            if not key_email and not already_activated and len(activated) >= max_devices:
                raise ValueError(
                    f"License Key này đã được kích hoạt trên thiết bị khác (tối đa {max_devices} thiết bị)."
                )

            plan_type = str(key_row["plan_type"])
            spec = PLAN_DEFINITIONS.get(plan_type)
            if not spec:
                raise ValueError("Loại gói của key không hợp lệ.")

            duration_days = key_row["duration_days"]
            if key_expires_at is None and duration_days is not None:
                key_expires_at = now + int(duration_days) * 86400

            if not already_activated:
                activated.append(device_id)

            conn.execute(
                """
                UPDATE license_keys
                SET activated_device_ids = ?, expires_at = ?
                WHERE code = ?
                """,
                (json.dumps(activated), key_expires_at, code),
            )

            if key_email:
                existing = conn.execute(
                    "SELECT tier, expires_at, updated_at FROM user_subscriptions WHERE email = ?", (key_email,),
                ).fetchone()
                if existing and existing["tier"] == "free" and key_row["created_at"] <= existing["updated_at"]:
                    raise ValueError("Gói của mã License Key này đã bị thu hồi.")
                if not existing or (key_expires_at or 0) >= (existing["expires_at"] or 0):
                    self._set_subscription_locked(conn, key_email, spec["device_plan"], key_expires_at, code)
                self._sync_account_locked(conn, key_email, device_id)
            else:
                self._set_independent_plan_locked(conn, device_id, spec["device_plan"], key_expires_at, code)
            updated_dev = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()
            entitlement = self._row_to_entitlement(updated_dev) if normalize_email(user_email) else self._independent_entitlement(updated_dev)

        return {
            "ok": True,
            "code": code,
            "planType": plan_type,
            "entitlement": entitlement,
        }

    # -----------------------------------------------------------------------
    # Billing / Orders / Webhook
    # -----------------------------------------------------------------------

    def create_order_sync(
        self,
        device_id: str,
        plan_choice: str,
        user_email: str,
        user_agent: str = "",
        device_model: str = "",
    ) -> dict:
        clean_email = normalize_email(user_email)
        if not clean_email:
            raise PermissionError("Vui lòng đăng nhập trước khi mua gói.")

        choice = (plan_choice or "").strip().upper()
        pricing = get_pricing_config()
        if choice in ("MONTHLY", "PRO_MONTHLY", "MONTHLY_30D"):
            plan_type = "MONTHLY_30D"
            amount = int(pricing["monthly"]["amount"])
            currency = str(pricing["monthly"]["currency"])
        elif choice in ("YEARLY", "PRO_YEARLY", "YEARLY_365D"):
            plan_type = "YEARLY_365D"
            amount = int(pricing["yearly"]["amount"])
            currency = str(pricing["yearly"]["currency"])
        else:
            raise ValueError("Gói thanh toán chỉ hỗ trợ MONTHLY hoặc YEARLY.")

        now = time.time()
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._ensure_device_row_locked(
                conn,
                device_id,
                user_agent=user_agent,
                device_model=device_model,
                user_email=clean_email,
            )

            order_code = generate_order_code()
            for _ in range(10):
                if not conn.execute("SELECT 1 FROM orders WHERE order_code = ?", (order_code,)).fetchone():
                    break
                order_code = generate_order_code()

            conn.execute(
                """
                INSERT INTO orders (
                    order_code, device_id, user_email, plan_type, amount, currency, status, issued_key, created_at, paid_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, NULL)
                """,
                (order_code, device_id, clean_email, plan_type, amount, currency, now),
            )
            conn.commit()

        return {
            "orderCode": order_code,
            "deviceId": device_id,
            "userEmail": clean_email,
            "planType": plan_type,
            "amount": amount,
            "currency": currency,
            "status": "PENDING",
            "expiresAt": now + ORDER_TTL_SECONDS,
            "payment": get_payment_bank_info(order_code, amount),
        }

    def get_order_sync(self, order_code: str) -> Optional[dict]:
        code = (order_code or "").strip().upper()
        if not code:
            return None
        now = time.time()
        with self._lock:
            conn = self._get_conn()
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (code,)).fetchone()
            if row is None:
                return None
            status = str(row["status"])
            if status == "PENDING" and (now - float(row["created_at"]) > ORDER_TTL_SECONDS):
                conn.execute("UPDATE orders SET status = 'EXPIRED' WHERE order_code = ?", (code,))
                conn.commit()
                status = "EXPIRED"

            entitlement = None
            if status == "PAID":
                dev_row = conn.execute(
                    "SELECT * FROM devices WHERE device_id = ?", (row["device_id"],)
                ).fetchone()
                if dev_row is not None:
                    entitlement = self._row_to_entitlement(dev_row)

            return {
                "orderCode": row["order_code"],
                "deviceId": row["device_id"],
                "planType": row["plan_type"],
                "amount": int(row["amount"]),
                "currency": row["currency"],
                "status": status,
                "issuedKey": row["issued_key"],
                "createdAt": float(row["created_at"]),
                "paidAt": float(row["paid_at"]) if row["paid_at"] is not None else None,
                "payment": get_payment_bank_info(row["order_code"], int(row["amount"])),
                "entitlement": entitlement,
            }

    def mark_order_paid_sync(
        self,
        order_code: str,
        paid_amount: Optional[int] = None,
        note: str = "Thanh toán tự động",
    ) -> dict:
        code = (order_code or "").strip().upper()
        if not code:
            raise ValueError("Thiếu order_code.")

        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM orders WHERE order_code = ?", (code,)).fetchone()
            if row is None:
                raise KeyError(f"Không tìm thấy đơn hàng {code}")

            if row["status"] == "PAID" and row["issued_key"]:
                dev_row = conn.execute(
                    "SELECT * FROM devices WHERE device_id = ?", (row["device_id"],)
                ).fetchone()
                return {
                    "ok": True,
                    "alreadyPaid": True,
                    "orderCode": code,
                    "issuedKey": row["issued_key"],
                    "deviceId": row["device_id"],
                    "entitlement": self._row_to_entitlement(dev_row) if dev_row else None,
                }

            expected_amount = int(row["amount"])
            if paid_amount is not None and int(paid_amount) < expected_amount:
                raise ValueError(
                    f"Số tiền thanh toán không đủ ({paid_amount} < {expected_amount})."
                )

            device_id = str(row["device_id"])
            order_email = str(row["user_email"] or "") if "user_email" in row.keys() else ""
            plan_type = str(row["plan_type"])
            key_info = self._issue_unique_key_locked(
                conn,
                plan_type=plan_type,
                max_devices=1,
                assigned_device_id=device_id,
                note=f"{note} ({code})",
                created_by="AUTO_PAYMENT",
                auto_activate_device_id=device_id,
                user_email=order_email,
            )

            now = time.time()
            conn.execute(
                "UPDATE orders SET status = 'PAID', issued_key = ?, paid_at = ? WHERE order_code = ?",
                (key_info["code"], now, code),
            )
            conn.commit()
            dev_row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()
            entitlement = self._row_to_entitlement(dev_row) if dev_row else None

        return {
            "ok": True,
            "alreadyPaid": False,
            "orderCode": code,
            "issuedKey": key_info["code"],
            "deviceId": device_id,
            "entitlement": entitlement,
        }

    # -----------------------------------------------------------------------
    # Admin Operations
    # -----------------------------------------------------------------------

    def _serialize_device(self, row: sqlite3.Row, now: Optional[float] = None) -> dict:
        ts_now = now if now is not None else time.time()
        ent = self._row_to_entitlement(row)
        dev_id = row["device_id"]
        live = self.online_devices.get(dev_id)
        is_online = bool(live and (ts_now - float(live.get("last_ping") or 0) <= ONLINE_TTL_SECONDS))
        is_playing = bool(is_online and live and live.get("is_playing"))
        current_track = (live.get("current_track") if (is_online and live) else None)
        db_model = str(row["device_model"] or "") if "device_model" in row.keys() else ""
        live_model = str(live.get("device_model") or "") if (is_online and live) else ""
        resolved_model = row["device_name"] or db_model or live_model or str(row["platform"] or "Web")
        effective_last_seen = max(
            float(row["last_seen_at"]),
            float(live.get("last_ping") or 0) if (is_online and live) else 0.0,
        )
        return {
            "deviceId": dev_id,
            "platform": row["platform"],
            "deviceModel": resolved_model,
            "device_model": resolved_model,
            "customDeviceName": row["device_name"] or None,
            "userEmail": (str(row["user_email"]) or None) if "user_email" in row.keys() else None,
            "user_email": (str(row["user_email"]) or None) if "user_email" in row.keys() else None,
            "userAgent": row["user_agent"],
            "plan": ent["plan"],
            "isPro": ent["isPro"],
            "hasAds": ent["hasAds"],
            "expiresAt": ent["expiresAt"],
            "isLifetime": ent["isLifetime"],
            "isBlocked": bool(row["is_blocked"]),
            "isOnline": is_online,
            "is_online": is_online,
            "isPlaying": is_playing,
            "is_playing": is_playing,
            "currentTrack": current_track,
            "current_track": current_track,
            "createdAt": float(row["created_at"]),
            "lastSeenAt": effective_last_seen,
            "totalPlays": int(row["total_plays"] or 0),
            "activeLicenseKey": row["active_license_key"],
        }

    def _serialize_key(self, row: sqlite3.Row) -> dict:
        try:
            activated = json.loads(row["activated_device_ids"] or "[]")
        except Exception:
            activated = []
        now = time.time()
        status = str(row["status"] or "ACTIVE")
        exp = float(row["expires_at"]) if row["expires_at"] is not None else None
        if status == "ACTIVE" and exp is not None and exp <= now:
            status = "EXPIRED"
        return {
            "code": row["code"],
            "planType": row["plan_type"],
            "durationDays": row["duration_days"],
            "maxDevices": int(row["max_devices"] or 1),
            "assignedDeviceId": row["assigned_device_id"],
            "activatedDeviceIds": activated,
            "activatedCount": len(activated),
            "userEmail": (str(row["user_email"]) or None) if "user_email" in row.keys() else None,
            "user_email": (str(row["user_email"]) or None) if "user_email" in row.keys() else None,
            "note": row["note"] or "",
            "createdBy": row["created_by"] or "ADMIN",
            "status": status,
            "createdAt": float(row["created_at"]),
            "expiresAt": exp,
        }

    def admin_stats_sync(self, server_uptime_seconds: float = 0.0) -> dict:
        self.flush_pending_activity_sync()
        now = time.time()
        self._prune_stale_online(now)
        online_now = len(self.online_devices)
        playing_devices: List[dict] = []
        for did, info in self.online_devices.items():
            if info.get("is_playing"):
                playing_devices.append(
                    {
                        "deviceId": did,
                        "deviceModel": info.get("device_model") or "Web",
                        "currentTrack": info.get("current_track") or "Đang phát nhạc",
                    }
                )
        playing_now = len(playing_devices)
        day_ago = now - 86400
        expiring_cutoff = now + 7 * 86400

        with self._lock:
            conn = self._get_conn()
            total_devices = int(conn.execute("SELECT COUNT(*) FROM devices").fetchone()[0] or 0)
            active_24h = int(
                conn.execute(
                    "SELECT COUNT(*) FROM devices WHERE last_seen_at >= ?", (day_ago,)
                ).fetchone()[0]
                or 0
            )
            total_plays = int(
                conn.execute("SELECT COALESCE(SUM(total_plays), 0) FROM devices").fetchone()[0] or 0
            )

            pro_monthly = int(
                conn.execute(
                    """
                    SELECT COUNT(*) FROM devices
                    WHERE plan = 'PRO_MONTHLY'
                      AND expires_at IS NOT NULL
                      AND expires_at > ?
                      AND is_blocked = 0
                    """,
                    (now,),
                ).fetchone()[0]
                or 0
            )
            pro_yearly = int(
                conn.execute(
                    """
                    SELECT COUNT(*) FROM devices
                    WHERE plan = 'PRO_YEARLY'
                      AND expires_at IS NOT NULL
                      AND expires_at > ?
                      AND is_blocked = 0
                    """,
                    (now,),
                ).fetchone()[0]
                or 0
            )
            paid_devices = pro_monthly + pro_yearly

            blocked_devices = int(
                conn.execute("SELECT COUNT(*) FROM devices WHERE is_blocked = 1").fetchone()[0] or 0
            )
            free_count = max(0, total_devices - paid_devices)

            expiring_soon = int(
                conn.execute(
                    """
                    SELECT COUNT(*) FROM devices
                    WHERE plan IN ('PRO_MONTHLY', 'PRO_YEARLY')
                      AND expires_at IS NOT NULL
                      AND expires_at > ?
                      AND expires_at <= ?
                    """,
                    (now, expiring_cutoff),
                ).fetchone()[0]
                or 0
            )

            total_keys = int(conn.execute("SELECT COUNT(*) FROM license_keys").fetchone()[0] or 0)
            active_keys = int(
                conn.execute(
                    "SELECT COUNT(*) FROM license_keys WHERE status = 'ACTIVE' AND (expires_at IS NULL OR expires_at > ?)",
                    (now,),
                ).fetchone()[0]
                or 0
            )
            paid_orders_row = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(amount), 0) FROM orders WHERE status = 'PAID'"
            ).fetchone()
            paid_orders_count = int(paid_orders_row[0] or 0)
            total_revenue = int(paid_orders_row[1] or 0)

            # Build 12-day daily_series (revenue & new/active devices per day)
            from datetime import datetime, timedelta

            today = datetime.now().date()
            day_keys = [(today - timedelta(days=offset)) for offset in range(11, -1, -1)]
            series_map: Dict[str, dict] = {
                d.strftime("%Y-%m-%d"): {
                    "date": d.strftime("%d/%m"),
                    "revenue": 0,
                    "orders": 0,
                    "devices": 0,
                }
                for d in day_keys
            }
            window_start = time.mktime(day_keys[0].timetuple())

            for row in conn.execute(
                "SELECT amount, paid_at FROM orders WHERE status = 'PAID' AND paid_at >= ?",
                (window_start,),
            ).fetchall():
                if row["paid_at"]:
                    dk = datetime.fromtimestamp(float(row["paid_at"])).strftime("%Y-%m-%d")
                    if dk in series_map:
                        series_map[dk]["revenue"] += int(row["amount"] or 0)
                        series_map[dk]["orders"] += 1

            for row in conn.execute(
                "SELECT last_seen_at FROM devices WHERE last_seen_at >= ?",
                (window_start,),
            ).fetchall():
                if row["last_seen_at"]:
                    dk = datetime.fromtimestamp(float(row["last_seen_at"])).strftime("%Y-%m-%d")
                    if dk in series_map:
                        series_map[dk]["devices"] += 1

            daily_series = [series_map[d.strftime("%Y-%m-%d")] for d in day_keys]
            effective_active_24h = max(active_24h, online_now)
            retention_pct = (
                min(100, int(round((effective_active_24h / total_devices) * 100)))
                if total_devices > 0
                else 0
            )

            return {
                "totalDevices": total_devices,
                "onlineNow": online_now,
                "online_now": online_now,
                "playingNow": playing_now,
                "playing_now": playing_now,
                "playingDevices": playing_devices[:6],
                "activeDevices24h": effective_active_24h,
                "totalPlays": total_plays,
                "total_plays": total_plays,
                "retentionPct": retention_pct,
                "proDevices": paid_devices,
                "blockedDevices": blocked_devices,
                "blocked_count": blocked_devices,
                "expiringSoonCount": expiring_soon,
                "expiring_soon_count": expiring_soon,
                "planBreakdown": {
                    "free": free_count,
                    "pro": paid_devices,
                    "proMonthly": pro_monthly,
                    "proYearly": pro_yearly,
                },
                "plan_breakdown": {
                    "free": free_count,
                    "pro": paid_devices,
                    "pro_monthly": pro_monthly,
                    "pro_yearly": pro_yearly,
                },
                "totalKeys": total_keys,
                "activeKeys": active_keys,
                "paidOrders": paid_orders_count,
                "totalRevenue": total_revenue,
                "total_revenue_vnd": total_revenue,
                "serverUptimeSeconds": round(max(0.0, float(server_uptime_seconds)), 1),
                "server_uptime_seconds": round(max(0.0, float(server_uptime_seconds)), 1),
                "dailySeries": daily_series,
                "daily_series": daily_series,
            }

    def admin_list_devices_sync(self, query: str = "", limit: int = 100) -> List[dict]:
        self.flush_pending_activity_sync()
        q = (query or "").strip().casefold()
        lim = max(1, min(500, int(limit)))
        now = time.time()
        self._prune_stale_online(now)
        with self._lock:
            conn = self._get_conn()
            if q:
                like = f"%{q}%"
                rows = conn.execute(
                    """
                    SELECT DISTINCT d.*
                    FROM devices d
                    LEFT JOIN license_keys k
                      ON k.code = d.active_license_key OR k.assigned_device_id = d.device_id
                    WHERE LOWER(d.device_id) LIKE ?
                       OR LOWER(COALESCE(d.active_license_key, '')) LIKE ?
                       OR LOWER(COALESCE(d.platform, '')) LIKE ?
                       OR LOWER(COALESCE(d.device_model, '')) LIKE ?
                       OR casefold(d.device_name) LIKE ?
                       OR LOWER(COALESCE(d.user_email, '')) LIKE ?
                       OR LOWER(COALESCE(k.note, '')) LIKE ?
                    ORDER BY d.last_seen_at DESC
                    LIMIT ?
                    """,
                    (like, like, like, like, like, like, like, lim),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM devices ORDER BY last_seen_at DESC LIMIT ?", (lim,)
                ).fetchall()
            serialized = [self._serialize_device(r, now=now) for r in rows]
            # Sort online devices to the top, then by most recent activity
            serialized.sort(key=lambda d: (0 if d["isOnline"] else 1, -float(d["lastSeenAt"] or 0)))
            return serialized

    def admin_update_device_sync(
        self, device_id: str, plan: Optional[str] = None, extend_days: Optional[int] = None,
        is_blocked: Optional[bool] = None, device_name: Optional[str] = None,
    ) -> dict:
        now = time.time()
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = self._ensure_device_row_locked(conn, device_id)
            email = normalize_email(row["user_email"])
            if is_blocked is not None:
                conn.execute("UPDATE devices SET is_blocked = ? WHERE device_id = ?", (int(is_blocked), device_id))
            if device_name is not None:
                conn.execute("UPDATE devices SET device_name = ? WHERE device_id = ?", (device_name.strip()[:120], device_id))

            if plan is not None or extend_days:
                source = conn.execute("SELECT * FROM user_subscriptions WHERE email = ?", (email,)).fetchone() if email else None
                next_plan = (source["plan_name"] if source else "FREE") if email else row["independent_plan"]
                next_exp = (source["expires_at"] if source else None) if email else row["independent_expires_at"]
                key = (source["license_key"] if source else None) if email else row["independent_key"]
                if plan is not None:
                    next_plan = plan.strip().upper()
                    if next_plan not in VALID_DEVICE_PLANS:
                        raise ValueError(f"Gói thiết bị không hợp lệ: {next_plan}")
                elif extend_days and extend_days > 0:
                    next_plan = "PRO_YEARLY" if extend_days >= 180 else "PRO_MONTHLY"
                if extend_days and next_plan != "FREE":
                    next_exp = max(now, next_exp or 0) + extend_days * 86400
                if next_plan == "FREE" or not next_exp or next_exp <= now:
                    next_plan, next_exp, key = "FREE", None, None
                if email:
                    if next_plan == "FREE":
                        conn.execute(
                            "UPDATE license_keys SET status = 'REVOKED' WHERE user_email = ? AND status = 'ACTIVE'",
                            (email,),
                        )
                    self._set_subscription_locked(conn, email, next_plan, next_exp, key)
                else:
                    self._set_independent_plan_locked(conn, device_id, next_plan, next_exp, key)
            elif email and is_blocked is not None:
                self._sync_account_locked(conn, email)

            updated = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,)).fetchone()
            result = self._serialize_device(updated)
        if is_blocked is not None:
            with self._activity_lock:
                if is_blocked:
                    self._blocked_devices.add(device_id)
                else:
                    self._blocked_devices.discard(device_id)
        return result

    def admin_create_keys_sync(
        self,
        plan_type: str,
        quantity: int = 1,
        max_devices: int = 1,
        note: str = "",
        assigned_device_id: Optional[str] = None,
        auto_activate: bool = False,
    ) -> List[dict]:
        qty = max(1, min(50, int(quantity)))
        target_dev = sanitize_device_id(assigned_device_id) if assigned_device_id else None
        if target_dev:
            qty = 1

        created: List[dict] = []
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            target_row = conn.execute("SELECT user_email FROM devices WHERE device_id = ?", (target_dev,)).fetchone()
            email = normalize_email(target_row["user_email"]) if target_row else ""
            for _ in range(qty):
                key_obj = self._issue_unique_key_locked(
                    conn,
                    plan_type=plan_type,
                    max_devices=max_devices,
                    assigned_device_id=target_dev,
                    note=note,
                    created_by="ADMIN",
                    user_email=email,
                    auto_activate_device_id=target_dev if (target_dev and auto_activate) else None,
                )
                created.append(key_obj)

        return created

    def admin_list_keys_sync(self, query: str = "", status: str = "", limit: int = 150) -> List[dict]:
        q = (query or "").strip().lower()
        st = (status or "").strip().upper()
        lim = max(1, min(500, int(limit)))
        with self._lock:
            conn = self._get_conn()
            clauses: List[str] = []
            params: List[Any] = []
            if q:
                like = f"%{q}%"
                clauses.append(
                    "(LOWER(code) LIKE ? OR LOWER(note) LIKE ? OR LOWER(COALESCE(user_email, '')) LIKE ? OR LOWER(COALESCE(assigned_device_id, '')) LIKE ? OR LOWER(activated_device_ids) LIKE ?)"
                )
                params.extend([like, like, like, like, like])
            if st in ("ACTIVE", "REVOKED", "EXPIRED"):
                clauses.append("status = ?")
                params.append(st)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(lim)
            rows = conn.execute(
                f"SELECT * FROM license_keys {where} ORDER BY created_at DESC LIMIT ?",
                tuple(params),
            ).fetchall()
            return [self._serialize_key(r) for r in rows]

    def admin_revoke_key_sync(self, code_raw: str) -> dict:
        code = (code_raw or "").strip().upper()
        if not code:
            raise ValueError("Thiếu mã License Key.")
        with self._lock, self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM license_keys WHERE code = ?", (code,)).fetchone()
            if row is None:
                raise KeyError("Không tìm thấy mã License Key.")
            conn.execute("UPDATE license_keys SET status = 'REVOKED' WHERE code = ?", (code,))
            independent = conn.execute("SELECT device_id FROM devices WHERE independent_key = ?", (code,)).fetchall()
            for device in independent:
                self._set_independent_plan_locked(conn, device["device_id"], "FREE", None, None)
            owners = conn.execute("SELECT email FROM user_subscriptions WHERE license_key = ?", (code,)).fetchall()
            for owner in owners:
                self._set_subscription_locked(conn, owner["email"], "FREE", None, None)
            updated = conn.execute("SELECT * FROM license_keys WHERE code = ?", (code,)).fetchone()
            return self._serialize_key(updated)


licensing_store = LicensingStore()
