export interface Track {
  uid?: string;
  videoID: string;
  sourceTrackId?: string;
  spotifyTrackId?: string;
  needsResolve?: boolean;
  album?: string;
  source?: string;
  title: string;
  channelName: string;
  duration: number;
  thumbnailURL: string;
  viewCountText?: string;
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
  seedVideoId?: string | null;
  title: string;
  subtitle: string;
  thumbnailURL: string;
  thumbnail?: string;
  isMix?: boolean;
  isCollection?: boolean;
  source?: string;
  track_count?: number | null;
}

export interface CollectionDetail {
  id: string;
  browseId?: string | null;
  playlistId?: string | null;
  title: string;
  subtitle: string;
  thumbnail: string;
  thumbnailURL: string;
  track_count: number;
  tracks: Track[];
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
  recommendation_source?: string;
  feed_source?: string;
  fallback_reason?: string | null;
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
export type HomeFilterMode = 'all' | 'recommended' | 'mix' | 'recent';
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
  plain?: string;
  plainLyrics?: string;
  auto_offset?: number;
  suggested_offset_sec?: number;
  lrc_duration?: number | null;
  synced?: boolean;
  isSynced: boolean;
  source: string;
  isRemix?: boolean;
  note?: string;
  reason?: string;
}

export type DevicePlan = 'FREE' | 'PRO_MONTHLY' | 'PRO_YEARLY';

export type LicensePlanType = 'MONTHLY_30D' | 'YEARLY_365D';

export interface DeviceEntitlement {
  deviceId: string;
  deviceName?: string;
  customDeviceName?: string | null;
  platform: string;
  userEmail?: string | null;
  plan: DevicePlan;
  isPro: boolean;
  hasAds?: boolean;
  has_ads?: boolean;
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

export interface AdminDailyPoint {
  date: string;
  revenue: number;
  orders: number;
  devices: number;
}

export interface AdminStats {
  totalDevices: number;
  onlineNow?: number;
  online_now?: number;
  playingNow?: number;
  playing_now?: number;
  playingDevices?: Array<{
    deviceId: string;
    deviceModel: string;
    currentTrack: string;
  }>;
  activeDevices24h: number;
  totalPlays?: number;
  total_plays?: number;
  retentionPct?: number;
  proDevices: number;
  blockedDevices: number;
  blocked_count?: number;
  expiringSoonCount?: number;
  expiring_soon_count?: number;
  planBreakdown?: {
    free: number;
    pro: number;
    proMonthly?: number;
    proYearly?: number;
  };
  plan_breakdown?: {
    free: number;
    pro: number;
    pro_monthly?: number;
    pro_yearly?: number;
  };
  totalKeys: number;
  activeKeys: number;
  paidOrders: number;
  totalRevenue: number;
  total_revenue_vnd?: number;
  serverUptimeSeconds?: number;
  server_uptime_seconds?: number;
  dailySeries?: AdminDailyPoint[];
  daily_series?: AdminDailyPoint[];
}

export interface AdminDeviceRecord {
  deviceId: string;
  platform: string;
  deviceModel?: string;
  device_model?: string;
  customDeviceName?: string | null;
  userEmail?: string | null;
  user_email?: string | null;
  userAgent: string;
  plan: DevicePlan;
  isPro: boolean;
  hasAds?: boolean;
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
  userEmail?: string | null;
  user_email?: string | null;
  note: string;
  createdBy: 'ADMIN' | 'AUTO_PAYMENT';
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  createdAt: number;
  expiresAt: number | null;
}

export interface AdminHistoryItem {
  id: number;
  deviceId: string;
  deviceModel: string;
  userEmail: string | null;
  videoId: string;
  title: string;
  artist: string;
  thumbnailUrl: string;
  duration: number;
  playedAt: number;
}

export interface AdminHistoryResponse {
  mode: 'device' | 'account';
  deviceId: string | null;
  deviceModel: string | null;
  userEmail: string | null;
  total: number;
  uniqueTracks: number;
  items: AdminHistoryItem[];
}
