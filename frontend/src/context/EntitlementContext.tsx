import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { fetchDeviceEntitlement } from '../services/api';
import { DeviceEntitlement } from '../types/music';
import { getDeviceIdSync, reconcileDeviceIdWithIndexedDb } from '../utils/deviceId';

const ENTITLEMENT_CACHE_KEY = 'binmusic_entitlement_cache_v1';
const ENTITLEMENT_LOCAL_TTL_MS = 5 * 60 * 1000;

interface CachedEntitlement {
  data: DeviceEntitlement;
  fetchedAt: number;
}

function buildDefaultEntitlement(deviceId: string): DeviceEntitlement {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    deviceId,
    platform: 'Web',
    plan: 'FREE',
    isPro: false,
    hasAds: true,
    has_ads: true,
    hasProAccess: false,
    expiresAt: null,
    isLifetime: false,
    isBlocked: false,
    activeLicenseKey: null,
    totalPlays: 0,
    createdAt: nowSec,
    lastSeenAt: nowSec,
    limits: {
      maxCrossfadeSeconds: 3,
      maxQueueLength: 25,
      canUseAutoMix: false,
      canUseHighQuality: false,
      freeMaxBitrateKbps: 128,
    },
    pricing: {
      monthly: { planType: 'MONTHLY_30D', amount: 29000, currency: 'VND', days: 30 },
      yearly: { planType: 'YEARLY_365D', amount: 249000, currency: 'VND', days: 365 },
    },
  };
}

function loadCachedEntitlement(deviceId: string): DeviceEntitlement | null {
  try {
    const raw = localStorage.getItem(ENTITLEMENT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedEntitlement;
    if (!parsed?.data || parsed.data.deviceId !== deviceId) return null;
    if (Date.now() - parsed.fetchedAt > ENTITLEMENT_LOCAL_TTL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function saveCachedEntitlement(data: DeviceEntitlement): void {
  try {
    const payload: CachedEntitlement = { data, fetchedAt: Date.now() };
    localStorage.setItem(ENTITLEMENT_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

interface EntitlementContextValue {
  deviceId: string;
  entitlement: DeviceEntitlement;
  hasProAccess: boolean;
  isPro: boolean;
  hasAds: boolean;
  maxCrossfadeSeconds: number;
  maxQueueLength: number | null;
  canUseAutoMix: boolean;
  canUseHighQuality: boolean;
  upgradeModalOpen: boolean;
  upgradeReason: string | null;
  openUpgradeModal: (reason?: string) => void;
  closeUpgradeModal: () => void;
  refreshEntitlement: (force?: boolean) => Promise<DeviceEntitlement | null>;
  applyEntitlement: (next: DeviceEntitlement) => void;
  resetToFree: () => void;
}

const EntitlementContext = createContext<EntitlementContextValue | null>(null);

export const EntitlementProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [deviceId, setDeviceId] = useState<string>(() => getDeviceIdSync());
  const [entitlement, setEntitlement] = useState<DeviceEntitlement>(
    () => loadCachedEntitlement(deviceId) ?? buildDefaultEntitlement(deviceId)
  );
  const [upgradeModalOpen, setUpgradeModalOpen] = useState(false);
  const [upgradeReason, setUpgradeReason] = useState<string | null>(null);
  const lastRefreshRef = useRef<number>(0);
  const requestRevision = useRef(0);

  const applyEntitlement = useCallback((next: DeviceEntitlement) => {
    requestRevision.current += 1;
    setEntitlement(next);
    saveCachedEntitlement(next);
    lastRefreshRef.current = Date.now();
  }, []);

  const resetToFree = useCallback(() => {
    try {
      localStorage.removeItem(ENTITLEMENT_CACHE_KEY);
      sessionStorage.removeItem(ENTITLEMENT_CACHE_KEY);
    } catch {
      // ignore storage errors
    }
    requestRevision.current += 1;
    const freeDefault = buildDefaultEntitlement(deviceId);
    setEntitlement(freeDefault);
    lastRefreshRef.current = 0;
  }, [deviceId]);

  const refreshEntitlement = useCallback(
    async (force = false): Promise<DeviceEntitlement | null> => {
      const revision = ++requestRevision.current;
      try {
        const data = await fetchDeviceEntitlement(force);
        if (revision !== requestRevision.current) return null;
        applyEntitlement(data);
        return data;
      } catch {
        return null;
      }
    },
    [applyEntitlement]
  );

  // Reconcile IndexedDB device_id & refresh entitlement asynchronously without blocking UI
  useEffect(() => {
    let active = true;
    reconcileDeviceIdWithIndexedDb()
      .then((resolvedId) => {
        if (!active) return;
        if (resolvedId !== deviceId) {
          setDeviceId(resolvedId);
        }
        return refreshEntitlement(false);
      })
      .catch(() => {});

    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshRef.current > 60_000) {
        void refreshEntitlement(false);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(onVisible, 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [deviceId, refreshEntitlement]);

  const openUpgradeModal = useCallback((reason?: string) => {
    setUpgradeReason(reason ?? null);
    setUpgradeModalOpen(true);
  }, []);

  const closeUpgradeModal = useCallback(() => {
    setUpgradeModalOpen(false);
  }, []);

  const value = useMemo<EntitlementContextValue>(
    () => ({
      deviceId,
      entitlement,
      hasProAccess: entitlement.hasProAccess,
      isPro: entitlement.isPro,
      hasAds: entitlement.hasAds ?? entitlement.has_ads ?? !entitlement.isPro,
      maxCrossfadeSeconds: entitlement.limits?.maxCrossfadeSeconds ?? (entitlement.hasProAccess ? 12 : 3),
      maxQueueLength: entitlement.limits?.maxQueueLength ?? (entitlement.hasProAccess ? null : 25),
      canUseAutoMix: entitlement.limits?.canUseAutoMix ?? entitlement.hasProAccess,
      canUseHighQuality: entitlement.limits?.canUseHighQuality ?? entitlement.hasProAccess,
      upgradeModalOpen,
      upgradeReason,
      openUpgradeModal,
      closeUpgradeModal,
      refreshEntitlement,
      applyEntitlement,
      resetToFree,
    }),
    [
      deviceId,
      entitlement,
      upgradeModalOpen,
      upgradeReason,
      openUpgradeModal,
      closeUpgradeModal,
      refreshEntitlement,
      applyEntitlement,
      resetToFree,
    ]
  );

  return <EntitlementContext.Provider value={value}>{children}</EntitlementContext.Provider>;
};

export function useEntitlement(): EntitlementContextValue {
  const ctx = useContext(EntitlementContext);
  if (!ctx) {
    throw new Error('useEntitlement must be used within EntitlementProvider');
  }
  return ctx;
}
