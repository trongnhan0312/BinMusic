export interface Track {
  uid?: string;
  videoID: string;
  title: string;
  channelName: string;
  duration: number;
  thumbnailURL: string;
}

export interface Playlist {
  id: string;
  name: string;
  tracks: Track[];
  createdAt: number;
}

export interface RemotePlaylist {
  id: string;
  browseId: string | null;
  playlistId: string | null;
  seedVideoId: string | null;
  title: string;
  subtitle: string;
  thumbnailURL: string;
  isMix: boolean;
}

export type HomeItem =
  | { kind: 'track'; id: string; track: Track }
  | { kind: 'playlist'; id: string; playlist: RemotePlaylist };

export interface HomeSection {
  id: string;
  title: string;
  items: HomeItem[];
}

export interface HomeFeedPage {
  sections: HomeSection[];
  continuationToken: string | null;
  personalized?: boolean;
  cookieExpired?: boolean;
  newAccessToken?: string;
  expiresIn?: number;
}

export interface YouTubeAuthStatus {
  loggedIn: boolean;
  connected?: boolean;
  accountName?: string | null;
  accountEmail?: string | null;
  accountAvatar?: string | null;
  expired?: boolean;
  hasCredentials?: boolean;
  newAccessToken?: string;
  expiresIn?: number;
}

export type HomeFeedMode = 'music' | 'video';
export type HomeFilterMode = 'all' | 'playlistsOnly';
export type RepeatMode = 'off' | 'all' | 'one';
export type AudioQuality = 'high' | 'saver';
export type AudioQualityMode = 'auto' | 'high' | 'saver';

export interface LyricWord {
  id: number;
  text: string;
  startTime: number;
  endTime: number;
}

export interface LyricLine {
  id: number;
  time: number | null;
  endTime: number | null;
  text: string;
  words: LyricWord[];
}

export type LyricsMode = 'synced' | 'plain' | 'none';

export interface TrackLyrics {
  type?: LyricsMode;
  lines: LyricLine[];
  plainLyrics?: string;
  isSynced: boolean;
  source: string;
  isRemix?: boolean;
  note?: string;
  reason?: string;
}

export type DevicePlan = 'FREE' | 'PRO_MONTHLY' | 'PRO_YEARLY' | 'VIP_FREE';

export type LicensePlanType =
  | 'MONTHLY_30D'
  | 'YEARLY_365D'
  | 'GIFT_FREE_30D'
  | 'GIFT_FREE_365D'
  | 'GIFT_LIFETIME';

export interface DeviceEntitlement {
  deviceId: string;
  platform: string;
  plan: DevicePlan;
  isPro: boolean;
  isTrial: boolean;
  trialEndsAt: number | null;
  trialDaysLeft: number;
  hasProAccess: boolean;
  expiresAt: number | null;
  isLifetime: boolean;
  isBlocked: boolean;
  activeLicenseKey: string | null;
  totalPlays: number;
  createdAt: number;
  lastSeenAt: number;
  limits: {
    maxCrossfadeSeconds: number;
    maxQueueLength: number | null;
    canUseAutoMix: boolean;
    canUseHighQuality: boolean;
    freeMaxBitrateKbps: number;
  };
  pricing: {
    monthly: { planType: string; amount: number; currency: string; days: number };
    yearly: { planType: string; amount: number; currency: string; days: number };
  };
}

export interface BillingOrder {
  orderCode: string;
  deviceId: string;
  planType: string;
  amount: number;
  currency: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED';
  issuedKey?: string | null;
  expiresAt?: number;
  createdAt?: number;
  paidAt?: number | null;
  payment: {
    bankCode: string;
    accountNo: string;
    accountName: string;
    transferContent: string;
    qrUrl: string | null;
    configured: boolean;
  };
  entitlement?: DeviceEntitlement | null;
}

export interface AdminStats {
  totalDevices: number;
  onlineNow?: number;
  online_now?: number;
  activeDevices24h: number;
  proDevices: number;
  blockedDevices: number;
  totalKeys: number;
  activeKeys: number;
  paidOrders: number;
  totalRevenue: number;
}

export interface AdminDeviceRecord {
  deviceId: string;
  platform: string;
  deviceModel?: string;
  device_model?: string;
  userAgent: string;
  plan: DevicePlan;
  isPro: boolean;
  isTrial: boolean;
  trialDaysLeft: number;
  expiresAt: number | null;
  isLifetime: boolean;
  isBlocked: boolean;
  isOnline?: boolean;
  is_online?: boolean;
  isPlaying?: boolean;
  is_playing?: boolean;
  currentTrack?: string | null;
  current_track?: string | null;
  createdAt: number;
  lastSeenAt: number;
  totalPlays: number;
  activeLicenseKey: string | null;
}

export interface AdminLicenseKey {
  code: string;
  planType: LicensePlanType;
  durationDays: number | null;
  maxDevices: number;
  assignedDeviceId: string | null;
  activatedDeviceIds: string[];
  activatedCount: number;
  note: string;
  createdBy: 'ADMIN' | 'AUTO_PAYMENT';
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  createdAt: number;
  expiresAt: number | null;
}
