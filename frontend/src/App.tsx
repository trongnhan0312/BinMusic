import React, { useEffect, useRef, useState } from 'react';
import { Home, ListMusic, Loader2, Lock, Search, Settings } from 'lucide-react';
import { AddToPlaylistModal } from './components/AddToPlaylistModal';
import { FullPlayerModal } from './components/FullPlayerModal';
import { MiniPlayerBar } from './components/MiniPlayerBar';
import { QueueDrawer } from './components/QueueDrawer';
import { TrackActionSheet } from './components/TrackActionSheet';
import { LibraryProvider } from './context/LibraryContext';
import { OfflineProvider } from './context/OfflineContext';
import { PlayerProvider, usePlayer } from './context/PlayerContext';
import { DownloadsPage } from './pages/DownloadsPage';
import { HomePage } from './pages/HomePage';
import { LibraryPage } from './pages/LibraryPage';
import { PlaylistDetailPage } from './pages/PlaylistDetailPage';
import { RemotePlaylistPage } from './pages/RemotePlaylistPage';
import { SearchPage } from './pages/SearchPage';
import { SettingsPage } from './pages/SettingsPage';
import {
  fetchAuthStatus,
  fetchHomeFeed,
  fetchYouTubeAuthStatus,
  invalidateClientHomeCache,
  isYouTubeLoggedIn,
  verifyPasscode,
} from './services/api';
import { RemotePlaylist, Track, YouTubeAuthStatus } from './types/music';

type TabKey = 'home' | 'search' | 'library' | 'settings';

const AppShell: React.FC = () => {
  const {
    currentTrack,
    isPlaying,
    errorMessage,
    clearError,
    playSingleTrackWithRadio,
    playNext,
    appendToQueue,
  } = usePlayer();

  const [checkingAccess, setCheckingAccess] = useState(true);
  const [lockedByPasscode, setLockedByPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [verifyingPasscode, setVerifyingPasscode] = useState(false);

  const [activeTab, setActiveTab] = useState<TabKey>('home');
  const [selectedRemotePlaylist, setSelectedRemotePlaylist] = useState<RemotePlaylist | null>(null);
  const [selectedLibraryPlaylistId, setSelectedLibraryPlaylistId] = useState<string | null>(null);
  const [showingDownloads, setShowingDownloads] = useState(false);

  const [showFullPlayer, setShowFullPlayer] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [actionTrack, setActionTrack] = useState<Track | null>(null);
  const [playlistModalTrack, setPlaylistModalTrack] = useState<Track | null>(null);
  const [authRevision, setAuthRevision] = useState(0);
  const [isYoutubeLoggedIn, setIsYoutubeLoggedIn] = useState<boolean>(() => isYouTubeLoggedIn());
  const [youtubeAccountName, setYoutubeAccountName] = useState<string | null>(null);
  const [isYoutubeCookieExpired, setIsYoutubeCookieExpired] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const hasUpdateReadyRef = useRef(false);
  const isPlayingRef = useRef(isPlaying);
  const reloadingForUpdateRef = useRef(false);
  const prevTrackIdRef = useRef<string | null>(currentTrack?.videoID ?? null);

  isPlayingRef.current = isPlaying;

  // Seamless PWA auto-update: reload immediately if idle, or wait until paused / track switch
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const triggerSafeReload = () => {
      if (reloadingForUpdateRef.current) return;
      reloadingForUpdateRef.current = true;
      window.location.reload();
    };

    const handleControllerChange = () => {
      hasUpdateReadyRef.current = true;
      if (!isPlayingRef.current) {
        triggerSafeReload();
      }
    };

    const handleVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        hasUpdateReadyRef.current &&
        !isPlayingRef.current
      ) {
        triggerSafeReload();
      }
    };

    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // Apply deferred update once user pauses or switches to a different track
  useEffect(() => {
    const curId = currentTrack?.videoID ?? null;
    const trackChanged = prevTrackIdRef.current !== null && curId !== prevTrackIdRef.current;
    prevTrackIdRef.current = curId;

    if (hasUpdateReadyRef.current && (!isPlaying || trackChanged) && !reloadingForUpdateRef.current) {
      reloadingForUpdateRef.current = true;
      window.location.reload();
    }
  }, [isPlaying, currentTrack?.videoID]);

  useEffect(() => {
    fetchAuthStatus()
      .then((status) => {
        if (status.passcodeRequired && !status.authorized) {
          setLockedByPasscode(true);
        }
      })
      .catch(() => {})
      .finally(() => setCheckingAccess(false));
  }, []);

  useEffect(() => {
    if (checkingAccess || lockedByPasscode) return;
    if (!isYouTubeLoggedIn()) {
      setIsYoutubeLoggedIn(false);
      setYoutubeAccountName(null);
      setIsYoutubeCookieExpired(false);
      return;
    }
    fetchYouTubeAuthStatus()
      .then((st) => {
        setIsYoutubeLoggedIn(Boolean(st.loggedIn));
        setYoutubeAccountName(st.accountName ?? null);
        setIsYoutubeCookieExpired(Boolean(st.expired));
      })
      .catch(() => {
        // Keep optimistic local state if offline
      });
  }, [checkingAccess, lockedByPasscode, authRevision]);

  const handleAuthChanged = (override?: YouTubeAuthStatus) => {
    invalidateClientHomeCache();
    if (override) {
      setIsYoutubeLoggedIn(Boolean(override.loggedIn));
      setYoutubeAccountName(override.accountName ?? null);
      setIsYoutubeCookieExpired(Boolean(override.expired));
    } else {
      setIsYoutubeLoggedIn(isYouTubeLoggedIn());
    }
    // Pre-refresh both Music & Video home tabs in background so switching tabs is instant
    Promise.all([
      fetchHomeFeed('music', null, true).catch(() => null),
      fetchHomeFeed('video', null, true).catch(() => null),
    ]).finally(() => {
      setAuthRevision((r) => r + 1);
    });
    setAuthRevision((r) => r + 1);
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcodeInput.trim()) return;
    setVerifyingPasscode(true);
    setPasscodeError(null);
    try {
      const ok = await verifyPasscode(passcodeInput);
      if (ok) {
        setLockedByPasscode(false);
        setAuthRevision((r) => r + 1);
      } else {
        setPasscodeError('Mã truy cập không đúng. Vui lòng thử lại.');
      }
    } catch {
      setPasscodeError('Không thể kết nối tới máy chủ.');
    } finally {
      setVerifyingPasscode(false);
    }
  };

  if (checkingAccess) {
    return (
      <div className="app-shell">
        <div className="center-state" style={{ flex: 1 }}>
          <img src="/icons/icon-192.png" alt="BinMusic" className="brand-hero-logo" />
          <Loader2 size={24} className="spin accent-text" />
        </div>
      </div>
    );
  }

  if (lockedByPasscode) {
    return (
      <div className="app-shell">
        <div className="center-state" style={{ flex: 1 }}>
          <img src="/icons/icon-192.png" alt="BinMusic" className="brand-hero-logo" />
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Lock size={16} className="accent-text" />
            <h3 style={{ margin: 0 }}>BinMusic Riêng tư</h3>
          </div>
          <p>Nhập mã truy cập do chủ server cung cấp để nghe nhạc.</p>
          <form onSubmit={handleUnlock} style={{ width: '100%', maxWidth: 280, marginTop: 8 }}>
            <input
              type="password"
              className="text-input"
              placeholder="Nhập mã truy cập..."
              value={passcodeInput}
              onChange={(e) => setPasscodeInput(e.target.value)}
              autoFocus
            />
            {passcodeError && (
              <p className="danger-text" style={{ fontSize: 12, marginTop: 6 }}>
                {passcodeError}
              </p>
            )}
            <button
              type="submit"
              className="pill-accent"
              style={{ width: '100%', marginTop: 12 }}
              disabled={verifyingPasscode || !passcodeInput.trim()}
            >
              {verifyingPasscode ? 'Đang kiểm tra...' : 'Mở khóa'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const showToast = (msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 2000);
  };

  const renderMainContent = () => {
    if (activeTab === 'home') {
      if (selectedRemotePlaylist) {
        return (
          <RemotePlaylistPage
            playlist={selectedRemotePlaylist}
            onBack={() => setSelectedRemotePlaylist(null)}
            onOpenTrackActions={setActionTrack}
            onShowToast={showToast}
          />
        );
      }
      return (
        <HomePage
          authRevision={authRevision}
          isYoutubeLoggedIn={isYoutubeLoggedIn}
          youtubeAccountName={youtubeAccountName}
          isYoutubeCookieExpired={isYoutubeCookieExpired}
          onCookieExpired={() => {
            setIsYoutubeLoggedIn(false);
            setYoutubeAccountName(null);
            setIsYoutubeCookieExpired(true);
          }}
          onOpenRemotePlaylist={setSelectedRemotePlaylist}
          onOpenTrackActions={setActionTrack}
          onShowToast={showToast}
        />
      );
    }

    if (activeTab === 'search') {
      return <SearchPage onOpenTrackActions={setActionTrack} />;
    }

    if (activeTab === 'library') {
      if (showingDownloads) {
        return <DownloadsPage onBack={() => setShowingDownloads(false)} />;
      }
      if (selectedLibraryPlaylistId) {
        return (
          <PlaylistDetailPage
            playlistId={selectedLibraryPlaylistId}
            onBack={() => setSelectedLibraryPlaylistId(null)}
          />
        );
      }
      return (
        <LibraryPage
          onOpenPlaylist={(id) => setSelectedLibraryPlaylistId(id)}
          onOpenDownloads={() => setShowingDownloads(true)}
        />
      );
    }

    return (
      <SettingsPage
        isYoutubeLoggedIn={isYoutubeLoggedIn}
        youtubeAccountName={youtubeAccountName}
        isYoutubeCookieExpired={isYoutubeCookieExpired}
        onAuthChanged={handleAuthChanged}
        onShowToast={showToast}
      />
    );
  };

  return (
    <div className="app-shell">
      <main className={`app-main ${currentTrack ? 'has-mini' : ''}`}>{renderMainContent()}</main>

      {/* Bottom Floating MiniPlayer + Tab Bar */}
      <div className="bottom-chrome">
        <MiniPlayerBar onOpenFullPlayer={() => setShowFullPlayer(true)} />

        <nav className="tab-bar" aria-label="Điều hướng chính">
          <button
            type="button"
            className={`tab-btn ${activeTab === 'home' ? 'is-active' : ''}`}
            onClick={() => {
              if (activeTab === 'home') setSelectedRemotePlaylist(null);
              setActiveTab('home');
            }}
          >
            <Home size={20} />
            <span>Trang chủ</span>
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'search' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('search')}
          >
            <Search size={20} />
            <span>Tìm kiếm</span>
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'library' ? 'is-active' : ''}`}
            onClick={() => {
              if (activeTab === 'library') {
                setSelectedLibraryPlaylistId(null);
                setShowingDownloads(false);
              }
              setActiveTab('library');
            }}
          >
            <ListMusic size={20} />
            <span>Thư viện</span>
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'settings' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('settings')}
          >
            <Settings size={20} />
            <span>Cài đặt</span>
          </button>
        </nav>
      </div>

      {/* Overlays */}
      <FullPlayerModal
        isOpen={showFullPlayer}
        onClose={() => setShowFullPlayer(false)}
        onOpenQueue={() => setShowQueue(true)}
        onAddToPlaylist={(tr) => setPlaylistModalTrack(tr)}
        onShowToast={showToast}
      />

      <QueueDrawer isOpen={showQueue} onClose={() => setShowQueue(false)} />

      <TrackActionSheet
        track={actionTrack}
        onClose={() => setActionTrack(null)}
        onPlayRadio={(tr) => {
          playSingleTrackWithRadio(tr);
          showToast('Đang phát Radio theo bài hát');
        }}
        onPlayNext={(tr) => {
          playNext(tr);
          showToast('Sẽ phát tiếp theo');
        }}
        onAppendQueue={(tr) => {
          appendToQueue(tr);
          showToast('Đã thêm vào hàng chờ');
        }}
        onAddToPlaylist={(tr) => setPlaylistModalTrack(tr)}
        onShowToast={showToast}
      />

      <AddToPlaylistModal
        track={playlistModalTrack}
        onClose={() => setPlaylistModalTrack(null)}
        onAdded={(plName) => showToast(`Đã thêm vào "${plName}"`)}
      />

      {toastMessage && <div className="toast-pill">{toastMessage}</div>}

      {errorMessage && (
        <div className="sheet-backdrop" onClick={clearError}>
          <div className="dialog-card" onClick={(e) => e.stopPropagation()}>
            <h3>Lỗi phát nhạc</h3>
            <p className="row-sub-text" style={{ marginBottom: 14 }}>
              {errorMessage}
            </p>
            <div className="dialog-actions">
              <button type="button" className="pill-accent" onClick={clearError}>
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <OfflineProvider>
    <LibraryProvider>
      <PlayerProvider>
        <AppShell />
      </PlayerProvider>
    </LibraryProvider>
  </OfflineProvider>
);

export default App;
