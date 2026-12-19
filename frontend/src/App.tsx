import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Home, ListMusic, Loader2, Lock, RefreshCw, Search, Settings } from 'lucide-react';
import { AmbientGlass } from './components/AmbientGlass';
import { getThumbnailFallback } from './utils/time';
import { AddToPlaylistModal } from './components/AddToPlaylistModal';
import { MiniPlayerBar } from './components/MiniPlayerBar';
import { PullToRefresh } from './components/PullToRefresh';
import { SplashScreen } from './components/SplashScreen';
import { TrackActionSheet } from './components/TrackActionSheet';
import { EntitlementProvider, useEntitlement } from './context/EntitlementContext';
import { LibraryProvider } from './context/LibraryContext';
import { OfflineProvider } from './context/OfflineContext';
import { PlayerProvider, usePlayer } from './context/PlayerContext';
import { HomePage } from './pages/HomePage';

// Lazy-loaded chunks to shrink initial mobile JS bundle
const AdminPage = lazy(() =>
  import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }))
);
const UpgradeModal = lazy(() =>
  import('./components/UpgradeModal').then((m) => ({ default: m.UpgradeModal }))
);
const FullPlayerModal = lazy(() =>
  import('./components/FullPlayerModal').then((m) => ({ default: m.FullPlayerModal }))
);
const QueueDrawer = lazy(() =>
  import('./components/QueueDrawer').then((m) => ({ default: m.QueueDrawer }))
);
const SearchPage = lazy(() =>
  import('./pages/SearchPage').then((m) => ({ default: m.SearchPage }))
);
const LibraryPage = lazy(() =>
  import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const DownloadsPage = lazy(() =>
  import('./pages/DownloadsPage').then((m) => ({ default: m.DownloadsPage }))
);
const PlaylistDetailPage = lazy(() =>
  import('./pages/PlaylistDetailPage').then((m) => ({ default: m.PlaylistDetailPage }))
);
const RemotePlaylistPage = lazy(() =>
  import('./pages/RemotePlaylistPage').then((m) => ({ default: m.RemotePlaylistPage }))
);
import {
  fetchAuthStatus,
  fetchHomeCollections,
  fetchHomeFeed,
  fetchYouTubeAuthStatus,
  getStoredYouTubeOAuth,
  invalidateClientCollectionsCache,
  invalidateClientHomeCache,
  isYouTubeLoggedIn,
  verifyPasscode,
} from './services/api';
import { RemotePlaylist, Track, YouTubeAuthStatus } from './types/music';
import { applyAppUpdateNow, startAutoUpdateWatcher } from './utils/autoUpdate';

const tabs = [
  { id: 'home', title: 'Trang chủ', Icon: Home },
  { id: 'search', title: 'Tìm kiếm', Icon: Search },
  { id: 'library', title: 'Thư viện', Icon: ListMusic },
  { id: 'settings', title: 'Cài đặt', Icon: Settings },
] as const;
type TabKey = (typeof tabs)[number]['id'];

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
  const { entitlement, refreshEntitlement, upgradeModalOpen, isPro } = useEntitlement();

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
  const [homeRefreshRevision, setHomeRefreshRevision] = useState(0);
  const [isYoutubeLoggedIn, setIsYoutubeLoggedIn] = useState<boolean>(() => isYouTubeLoggedIn());
  const [youtubeAccountName, setYoutubeAccountName] = useState<string | null>(
    () => getStoredYouTubeOAuth()?.name ?? null
  );
  const [youtubeAccountEmail, setYoutubeAccountEmail] = useState<string | null>(
    () => getStoredYouTubeOAuth()?.email ?? null
  );
  const [youtubeAccountAvatar, setYoutubeAccountAvatar] = useState<string | null>(
    () => getStoredYouTubeOAuth()?.avatar ?? null
  );
  const [isYoutubeSessionExpired, setIsYoutubeSessionExpired] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [hasUpdateAvailable, setHasUpdateAvailable] = useState(false);
  const isPlayingRef = useRef(isPlaying);

  isPlayingRef.current = isPlaying;

  // Proactive version.json + SW auto-update watcher (reload immediately when idle, show banner if playing)
  useEffect(() => {
    return startAutoUpdateWatcher({
      isPlaying: () => isPlayingRef.current,
      onUpdateAvailable: () => setHasUpdateAvailable(true),
    });
  }, []);

  // Automatically apply pending update once playback pauses/stops
  useEffect(() => {
    if (hasUpdateAvailable && !isPlaying) {
      applyAppUpdateNow();
    }
  }, [hasUpdateAvailable, isPlaying]);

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
    const url = new URL(window.location.href);
    if (url.searchParams.get('google_signed_in') !== '1') return;
    invalidateClientHomeCache();
    url.searchParams.delete('google_signed_in');
    window.history.replaceState(window.history.state, '', url);
    setAuthRevision((revision) => revision + 1);
  }, []);

  const syncYouTubeAuthStatus = () => {
    fetchYouTubeAuthStatus()
      .then((st) => {
        if (st.loggedIn) {
          setIsYoutubeLoggedIn(true);
          setYoutubeAccountName((prev) => st.accountName ?? prev);
          setYoutubeAccountEmail((prev) => st.accountEmail ?? prev);
          setYoutubeAccountAvatar((prev) => st.accountAvatar ?? prev);
          setIsYoutubeSessionExpired(false);
        } else {
          setIsYoutubeLoggedIn(false);
          setYoutubeAccountName(null);
          setYoutubeAccountEmail(null);
          setYoutubeAccountAvatar(null);
          setIsYoutubeSessionExpired(Boolean(st.expired));
        }
      })
      .catch(() => {
        // Keep optimistic local state if offline or transient network hiccup
      });
  };

  useEffect(() => {
    if (checkingAccess || lockedByPasscode) return;
    syncYouTubeAuthStatus();
  }, [checkingAccess, lockedByPasscode, authRevision]);

  // Re-sync auth state when user returns to the app from Google sign-in tab
  useEffect(() => {
    if (checkingAccess || lockedByPasscode) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        syncYouTubeAuthStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [checkingAccess, lockedByPasscode]);

  const handleAuthChanged = (override?: YouTubeAuthStatus) => {
    invalidateClientHomeCache();
    if (override) {
      setIsYoutubeLoggedIn(Boolean(override.loggedIn));
      setYoutubeAccountName(override.accountName ?? null);
      setYoutubeAccountEmail(override.accountEmail ?? null);
      setYoutubeAccountAvatar(override.accountAvatar ?? null);
      setIsYoutubeSessionExpired(Boolean(override.expired));
    } else {
      const stored = getStoredYouTubeOAuth();
      setIsYoutubeLoggedIn(Boolean(stored?.access_token));
      setYoutubeAccountName(stored?.name ?? null);
      setYoutubeAccountEmail(stored?.email ?? null);
      setYoutubeAccountAvatar(stored?.avatar ?? null);
      setIsYoutubeSessionExpired(false);
    }
    // Auto-restore Pro entitlement for the newly signed-in account on this device
    void refreshEntitlement(true);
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

  const handleYouTubeSessionExpired = useCallback(() => {
    setIsYoutubeLoggedIn(false);
    setIsYoutubeSessionExpired(true);
  }, []);

  if (checkingAccess) {
    return (
      <div className="app-shell">
        <SplashScreen ready={false} />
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
    if (selectedRemotePlaylist && (activeTab === 'home' || activeTab === 'search')) {
      return (
        <RemotePlaylistPage
          playlist={selectedRemotePlaylist}
          onBack={() => setSelectedRemotePlaylist(null)}
          onOpenTrackActions={setActionTrack}
          onShowToast={showToast}
        />
      );
    }

    if (activeTab === 'home') {
      return (
        <HomePage
          authRevision={authRevision}
          homeRefreshRevision={homeRefreshRevision}
          isYoutubeLoggedIn={isYoutubeLoggedIn}
          youtubeAccountName={youtubeAccountName}
          isYoutubeSessionExpired={isYoutubeSessionExpired}
          onSessionExpired={handleYouTubeSessionExpired}
          onOpenRemotePlaylist={setSelectedRemotePlaylist}
          onOpenTrackActions={setActionTrack}
          onShowToast={showToast}
        />
      );
    }

    if (activeTab === 'search') {
      return <SearchPage onOpenTrackActions={setActionTrack} onOpenRemotePlaylist={setSelectedRemotePlaylist} />;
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
        youtubeAccountEmail={youtubeAccountEmail}
        youtubeAccountAvatar={youtubeAccountAvatar}
        isYoutubeSessionExpired={isYoutubeSessionExpired}
        onAuthChanged={handleAuthChanged}
        onShowToast={showToast}
      />
    );
  };

  const handleGlobalPullRefresh = async () => {
    invalidateClientHomeCache();
    invalidateClientCollectionsCache();

    if (activeTab === 'home' && !selectedRemotePlaylist) {
      syncYouTubeAuthStatus();
      const [feed] = await Promise.allSettled([
        fetchHomeFeed('music', null, true),
        refreshEntitlement(true),
      ]);
      if (feed.status === 'fulfilled') {
        setHomeRefreshRevision((revision) => revision + 1);
        showToast('Đã làm mới đề xuất Trang chủ');
      } else {
        showToast('Không thể làm mới đề xuất Trang chủ');
      }
      return;
    }

    // Other tabs: NEVER reload the page while music is playing (prevents iOS playback stall / loading spinner hang)
    if (isPlaying) {
      syncYouTubeAuthStatus();
      await Promise.allSettled([
        refreshEntitlement(true),
        fetchHomeFeed('music', null, true),
        fetchHomeCollections(12, true),
      ]);
      setAuthRevision((r) => r + 1);
      showToast('Đã làm mới dữ liệu');
      return;
    }

    // Music is paused/stopped: safe to update Service Worker and reload the app cleanly
    await applyAppUpdateNow();
  };

  const isOverlayOpen =
    showFullPlayer ||
    showQueue ||
    upgradeModalOpen ||
    Boolean(actionTrack) ||
    Boolean(playlistModalTrack);

  return (
    <div className="app-shell">
      <AmbientGlass
        identity={currentTrack?.videoID}
        artwork={currentTrack ? getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL, 'small') : undefined}
        active={!showFullPlayer}
      />
      <SplashScreen ready={!checkingAccess} />
      {entitlement.isBlocked && (
        <div
          role="alert"
          className="pwa-update-banner"
          style={{ background: 'rgba(220, 38, 38, 0.92)', color: '#fff', cursor: 'default' }}
        >
          <span>Thiết bị này đã bị tạm khóa truy cập bởi quản trị viên. Vui lòng liên hệ hỗ trợ.</span>
        </div>
      )}

      {hasUpdateAvailable && (
        <button
          type="button"
          className="pwa-update-banner"
          onClick={() => applyAppUpdateNow()}
        >
          <RefreshCw size={14} className="accent-text shrink-0" />
          <span>Đã có bản cập nhật mới — Chạm để làm mới</span>
        </button>
      )}

      <PullToRefresh
        className={`app-main ${currentTrack ? 'has-mini' : ''}`}
        disabled={isOverlayOpen}
        onRefresh={handleGlobalPullRefresh}
      >
        <Suspense
          fallback={
            <div className="center-state" style={{ paddingTop: 64 }}>
              <Loader2 size={22} className="spin accent-text" />
            </div>
          }
        >
          {renderMainContent()}
        </Suspense>
      </PullToRefresh>

      {/* Bottom Floating MiniPlayer + Docked Tab Bar (portaled to document.body for true iOS PWA bottom: 0) */}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="bottom-chrome" hidden={showFullPlayer}>
            <MiniPlayerBar onOpenFullPlayer={() => setShowFullPlayer(true)} />

            <nav
              className="tab-bar lg-surface-floating"
              aria-label="Điều hướng chính"
              style={{ '--dock-index': tabs.findIndex((tab) => tab.id === activeTab) } as React.CSSProperties}
            >
              <span className="dock-selected lg-pill-active" aria-hidden="true" />
              {tabs.map(({ id, title, Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`tab-btn${activeTab === id ? ' is-active' : ''}`}
                  aria-current={activeTab === id ? 'page' : undefined}
                  onClick={() => {
                    setSelectedRemotePlaylist(null);
                    if (id === 'library' && activeTab === 'library') {
                      setSelectedLibraryPlaylistId(null);
                      setShowingDownloads(false);
                    }
                    setActiveTab(id);
                  }}
                >
                  <Icon size={20} aria-hidden="true" />
                  <span>{title}</span>
                </button>
              ))}
            </nav>
          </div>,
          document.body
        )}

      {/* Overlays (lazy-loaded on demand) */}
      {showFullPlayer && (
        <Suspense fallback={null}>
          <FullPlayerModal
            isOpen={showFullPlayer}
            onClose={() => setShowFullPlayer(false)}
            onOpenQueue={() => {
              if (isPro) setShowQueue(true);
            }}
            onAddToPlaylist={(tr) => setPlaylistModalTrack(tr)}
            onShowToast={showToast}
          />
        </Suspense>
      )}

      {isPro && showQueue && (
        <Suspense fallback={null}>
          <QueueDrawer isOpen={showQueue} onClose={() => setShowQueue(false)} />
        </Suspense>
      )}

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

      {upgradeModalOpen && (
        <Suspense fallback={null}>
          <UpgradeModal
            isYoutubeLoggedIn={isYoutubeLoggedIn && !isYoutubeSessionExpired}
            youtubeAccountEmail={youtubeAccountEmail}
            youtubeAccountName={youtubeAccountName}
            onAuthChanged={handleAuthChanged}
            onShowToast={showToast}
          />
        </Suspense>
      )}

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

export const App: React.FC = () => {
  const isAdminRoute =
    typeof window !== 'undefined' && /^\/admin\/?$/.test(window.location.pathname);

  if (isAdminRoute) {
    if (typeof document !== 'undefined') {
      document.getElementById('initial-splash')?.remove();
    }
    return (
      <Suspense
        fallback={
          <div className="app-shell">
            <div className="center-state" style={{ flex: 1 }}>
              <Loader2 size={24} className="spin accent-text" />
            </div>
          </div>
        }
      >
        <AdminPage />
      </Suspense>
    );
  }

  return (
    <OfflineProvider>
      <LibraryProvider>
        <EntitlementProvider>
          <PlayerProvider>
            <AppShell />
          </PlayerProvider>
        </EntitlementProvider>
      </LibraryProvider>
    </OfflineProvider>
  );
};

export default App;
