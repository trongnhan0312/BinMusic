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
