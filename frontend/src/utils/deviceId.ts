const DEVICE_ID_STORAGE_KEY = 'binmusic_device_id';
const DEVICE_ID_COOKIE_NAME = 'binmusic_device_id';
const DEVICE_ID_DB_NAME = 'binmusic_identity_db';
const DEVICE_ID_STORE_NAME = 'kv';
const DEVICE_ID_MAX_AGE = 315360000; // 10 years

let _cachedDeviceId: string | null = null;
let _idbSynced = false;

function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isValidDeviceId(val: string | null | undefined): val is string {
  return Boolean(val && /^[A-Za-z0-9_-]{8,128}$/.test(val.trim()));
}

function readCookieDeviceId(): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const parts = document.cookie.split(';');
    for (const part of parts) {
      const [k, v] = part.split('=');
      if (k && k.trim() === DEVICE_ID_COOKIE_NAME && v) {
        const decoded = decodeURIComponent(v.trim());
        if (isValidDeviceId(decoded)) return decoded;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function writeCookieDeviceId(id: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${DEVICE_ID_COOKIE_NAME}=${encodeURIComponent(id)}; Path=/; SameSite=Lax; Max-Age=${DEVICE_ID_MAX_AGE}`;
  } catch {
    // ignore
  }
}

function readLocalDeviceId(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim();
    return isValidDeviceId(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeLocalDeviceId(id: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, id);
  } catch {
    // ignore
  }
}

function openIdentityDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DEVICE_ID_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DEVICE_ID_STORE_NAME)) {
          db.createObjectStore(DEVICE_ID_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readIndexedDbDeviceId(): Promise<string | null> {
  const db = await openIdentityDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DEVICE_ID_STORE_NAME, 'readonly');
      const req = tx.objectStore(DEVICE_ID_STORE_NAME).get(DEVICE_ID_STORAGE_KEY);
      req.onsuccess = () => {
        const val = typeof req.result === 'string' ? req.result.trim() : null;
        resolve(isValidDeviceId(val) ? val : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeIndexedDbDeviceId(id: string): Promise<void> {
  const db = await openIdentityDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(DEVICE_ID_STORE_NAME, 'readwrite');
      tx.objectStore(DEVICE_ID_STORE_NAME).put(id, DEVICE_ID_STORAGE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function persistEverywhere(id: string): void {
  _cachedDeviceId = id;
  writeLocalDeviceId(id);
  writeCookieDeviceId(id);
  void writeIndexedDbDeviceId(id);
}

/**
 * Synchronous getter for instant non-blocking X-Device-Id header injection.
 * Automatically reconciles with IndexedDB in the background.
 */
export function getDeviceIdSync(): string {
  if (_cachedDeviceId) return _cachedDeviceId;

  const fromLocal = readLocalDeviceId();
  const fromCookie = readCookieDeviceId();
  const existing = fromLocal || fromCookie;

  if (existing) {
    persistEverywhere(existing);
  } else {
    const fresh = generateUuidV4();
    persistEverywhere(fresh);
  }

  if (!_idbSynced) {
    _idbSynced = true;
    void reconcileDeviceIdWithIndexedDb();
  }

  return _cachedDeviceId!;
}

/**
 * Reconciles device_id with IndexedDB so clearing localStorage/cookies does not lose identity.
 */
export async function reconcileDeviceIdWithIndexedDb(): Promise<string> {
  const current = _cachedDeviceId || readLocalDeviceId() || readCookieDeviceId();
  const fromIdb = await readIndexedDbDeviceId();

  // If IndexedDB had an older persisted ID and localStorage/cookie were empty on startup, restore it
  if (fromIdb && !readLocalDeviceId() && !readCookieDeviceId()) {
    persistEverywhere(fromIdb);
    return fromIdb;
  }

  const chosen = current || fromIdb || generateUuidV4();
  persistEverywhere(chosen);
  return chosen;
}
