import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Crown,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  Smartphone,
  Trash2,
  Youtube,
} from 'lucide-react';
import { useEntitlement } from '../context/EntitlementContext';
import { useOffline } from '../context/OfflineContext';
import { usePlayer } from '../context/PlayerContext';
import {
  MAX_CROSSFADE_SECONDS,
  MIN_CROSSFADE_SECONDS,
  TransitionMode,
} from '../store/playerStore';
import {
  clearBackendCache,
  getApiBaseUrl,
  logoutYouTubeServer,
  pollYouTubeDeviceLogin,
  saveYouTubeOAuth,
  setApiBaseUrl,
  startYouTubeDeviceLogin,
  testBackendHealth,
} from '../services/api';
import { YouTubeAuthStatus } from '../types/music';

interface SettingsPageProps {
  isYoutubeLoggedIn: boolean;
  youtubeAccountName: string | null;
  youtubeAccountEmail: string | null;
  youtubeAccountAvatar: string | null;
  isYoutubeSessionExpired: boolean;
  onAuthChanged: (override?: YouTubeAuthStatus) => void;
  onShowToast: (msg: string) => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  isYoutubeLoggedIn,
  youtubeAccountName,
  youtubeAccountEmail,
  youtubeAccountAvatar,
  isYoutubeSessionExpired,
  onAuthChanged,
  onShowToast,
}) => {
  const { records, totalStorageFormatted, removeAllDownloads } = useOffline();
  const {
    transitionMode,
    crossfadeSeconds,
    sponsorBlockEnabled,
    setTransitionMode,
    setCrossfadeSeconds,
    setSponsorBlockEnabled,
  } = usePlayer();
  const { deviceId, entitlement, isPro, isTrial, trialDaysLeft, openUpgradeModal } =
    useEntitlement();

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [copiedDeviceId, setCopiedDeviceId] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyDeviceId = useCallback(async () => {
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(deviceId);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = deviceId;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ta.setSelectionRange(0, deviceId.length);
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedDeviceId(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedDeviceId(false);
        copyTimerRef.current = null;
      }, 1800);
    } else {
      onShowToast('Không thể sao chép Device ID');
    }
  }, [deviceId, onShowToast]);

  // Google Device Login state
  const [deviceLoading, setDeviceLoading] = useState(false);
  const [devicePollingNow, setDevicePollingNow] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<{
    device_code: string;
    user_code: string;
    verification_url: string;
    interval: number;
  } | null>(null);

  const onAuthChangedRef = useRef(onAuthChanged);
  const onShowToastRef = useRef(onShowToast);
  const pollInFlightRef = useRef(false);
  onAuthChangedRef.current = onAuthChanged;
  onShowToastRef.current = onShowToast;

  // Backend state
  const [apiUrl, setApiUrl] = useState(() => {
    const current = getApiBaseUrl();
    return current === '/api' ? '' : current;
  });
  const [testingConn, setTestingConn] = useState(false);
  const [connStatus, setConnStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  const beginDeviceFlow = async () => {
    setDeviceLoading(true);
    setDeviceError(null);
    setDeviceInfo(null);
    try {
      const res = await startYouTubeDeviceLogin();
      setDeviceInfo({
        device_code: res.device_code,
        user_code: res.user_code,
        verification_url: res.verification_url || 'https://www.google.com/device',
        interval: Math.max(5, res.interval || 5),
      });
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : 'Không tạo được mã đăng nhập Google.');
    } finally {
      setDeviceLoading(false);
    }
  };

  const pollDeviceOnce = useCallback(async (code: string, showSpinner = false) => {
    if (!code || pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    if (showSpinner) setDevicePollingNow(true);
    try {
      const res = await pollYouTubeDeviceLogin(code);
      if (res.status === 'authorized' && res.access_token) {
        const name = res.user?.name ?? null;
        const email = res.user?.email ?? null;
        const avatar = res.user?.avatar ?? null;
        saveYouTubeOAuth({
          access_token: res.access_token,
          refresh_token: res.refresh_token,
          expires_in: res.expires_in,
          name,
          email,
          avatar,
        });
        setShowLoginModal(false);
        setDeviceInfo(null);
        setDeviceError(null);
        onAuthChangedRef.current({
          loggedIn: true,
          connected: true,
          accountName: name,
          accountEmail: email,
          accountAvatar: avatar,
          expired: false,
        });
        onShowToastRef.current(
          name ? `Đã kết nối YouTube (${name})` : 'Đăng nhập Google thành công!'
        );
      } else if (res.status === 'error') {
        setDeviceError(res.error || 'Mã hết hạn hoặc bị từ chối.');
      } else if (showSpinner) {
        onShowToastRef.current('Google chưa xác nhận xong, vui lòng hoàn tất bước nhập mã.');
      }
    } catch {
      // ignore transient poll errors
    } finally {
      pollInFlightRef.current = false;
      if (showSpinner) setDevicePollingNow(false);
    }
  }, []);

  useEffect(() => {
    const code = deviceInfo?.device_code;
    const intervalSec = deviceInfo?.interval ?? 5;
    if (!showLoginModal || !code) return;

    const timer = window.setInterval(() => {
      void pollDeviceOnce(code, false);
    }, intervalSec * 1000);

    // Poll immediately when user switches back from Google sign-in tab
    const onReturn = () => {
      if (document.visibilityState === 'visible') {
        void pollDeviceOnce(code, false);
      }
    };
    const onFocus = () => {
      void pollDeviceOnce(code, false);
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onFocus);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onFocus);
    };
  }, [showLoginModal, deviceInfo?.device_code, deviceInfo?.interval, pollDeviceOnce]);

  const handleOpenLoginModal = () => {
    setShowLoginModal(true);
    if (!deviceInfo && !deviceLoading) {
      beginDeviceFlow();
    }
  };

  const handleCopyAndOpenGoogle = async () => {
    if (!deviceInfo) return;
    try {
      await navigator.clipboard.writeText(deviceInfo.user_code);
      onShowToast(`Đã chép mã ${deviceInfo.user_code}`);
    } catch {
      // ignore clipboard restrictions
    }
    window.open(deviceInfo.verification_url, '_blank', 'noopener,noreferrer');
  };

  const handleLogout = async () => {
    await logoutYouTubeServer();
    onAuthChanged({
      loggedIn: false,
      connected: false,
      accountName: null,
      accountEmail: null,
      accountAvatar: null,
      expired: false,
    });
    onShowToast('Đã đăng xuất tài khoản Google');
  };

  const handleTestBackend = async () => {
    setTestingConn(true);
    setConnStatus(null);
    setApiBaseUrl(apiUrl);
    try {
      const msg = await testBackendHealth(apiUrl);
      setConnStatus({ ok: true, msg });
    } catch (err) {
      setConnStatus({
        ok: false,
        msg: err instanceof Error ? err.message : 'Kết nối thất bại',
      });
    } finally {
      setTestingConn(false);
    }
  };

  const handleClearCache = async () => {
    try {
      await clearBackendCache();
      onShowToast('Đã xóa toàn bộ bộ nhớ đệm');
    } catch {
      onShowToast('Không thể xóa cache backend');
    }
  };

  const handleDeleteAllOffline = async () => {
    await removeAllDownloads();
    onShowToast('Đã xóa toàn bộ nhạc tải Offline');
  };

  return (
    <div className="page-container">
      <header className="page-top-header">
        <h1>Cài đặt</h1>
      </header>

      <div className="settings-stack">
        {/* BinMusic Pro & Device Identity */}
        <div className="settings-group">
          <div className="settings-group-title">GÓI BINMUSIC PRO &amp; THIẾT BỊ</div>
          <div className="card-block settings-card">
            <div className="settings-status-row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                <Crown size={20} className="accent-text shrink-0" />
                <div style={{ minWidth: 0 }}>
                  <div className="row-main-text">
                    {isPro
                      ? entitlement.isLifetime
                        ? 'VIP Vĩnh viễn'
                        : `BinMusic Pro (${entitlement.plan})`
                      : isTrial
                        ? `Đang dùng thử Pro (còn ${trialDaysLeft} ngày)`
                        : 'Bản Miễn phí (Free)'}
                  </div>
                  <div className="row-sub-text truncate">
                    ID: {deviceId.slice(0, 18)}...
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="pill-secondary"
                style={{ padding: '6px 10px', fontSize: 11.5 }}
                onClick={() => {
                  navigator.clipboard?.writeText(deviceId).catch(() => {});
                  onShowToast('Đã sao chép Device ID');
                }}
              >
                <Copy size={12} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                Copy ID
              </button>
            </div>

            <button
              type="button"
              className="settings-btn-row"
              onClick={() => openUpgradeModal()}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <KeyRound size={15} className="accent-text" />
                <span>{isPro ? 'Quản lý gói / Nhập License Key mới' : 'Nâng cấp Pro / Nhập License Key'}</span>
              </span>
              <ChevronRight size={16} className="muted-icon" />
            </button>
          </div>
        </div>

        {/* Google / YouTube Account */}
        <div className="settings-group">
          <div className="settings-group-title">TÀI KHOẢN GOOGLE / YOUTUBE</div>
          <div className="card-block settings-card">
            {isYoutubeLoggedIn && !isYoutubeSessionExpired ? (
              <>
                <div className="settings-status-row" style={{ alignItems: 'center', gap: 12 }}>
                  {youtubeAccountAvatar ? (
                    <img
                      src={youtubeAccountAvatar}
                      alt={youtubeAccountName || 'Google'}
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: '50%',
                        objectFit: 'cover',
                        border: '1.5px solid rgba(0, 229, 163, 0.45)',
                        flexShrink: 0,
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: '50%',
                        background: 'rgba(0, 229, 163, 0.16)',
                        border: '1.5px solid rgba(0, 229, 163, 0.4)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: 'var(--accent)',
                        fontWeight: 700,
                        fontSize: 17,
                        flexShrink: 0,
                      }}
                    >
                      {(youtubeAccountName || youtubeAccountEmail || 'G').charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row-main-text">
                      {youtubeAccountName || 'Tài khoản Google'}
                    </div>
                    {youtubeAccountEmail && (
                      <div className="row-sub-text truncate">{youtubeAccountEmail}</div>
                    )}
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        marginTop: 4,
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: '#22c55e',
                      }}
                    >
                      <CheckCircle2 size={13} />
                      <span>Đã kết nối YouTube</span>
                    </div>
                  </div>
                </div>
                <div className="settings-divider" />
                <button type="button" className="settings-btn-row danger-text" onClick={handleLogout}>
                  <LogOut size={17} />
                  <span>Đăng xuất</span>
                </button>
              </>
            ) : (
              <>
                {isYoutubeSessionExpired && (
                  <p className="danger-text" style={{ fontSize: 12.5, padding: '10px 0 4px', margin: 0 }}>
                    Phiên đăng nhập Google đã hết hạn — vui lòng đăng nhập lại.
                  </p>
                )}
                <button
                  type="button"
                  className="settings-btn-row"
                  style={{ justifyContent: 'space-between' }}
                  onClick={handleOpenLoginModal}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                    <Youtube size={20} style={{ color: '#ef4444' }} />
                    <span style={{ fontWeight: 600 }}>Đăng nhập với Google</span>
                  </span>
                  <ChevronRight size={16} className="muted-icon" />
                </button>
                <p className="settings-footnote">
                  Đăng nhập tài khoản Google để đồng bộ bài hát đã thích, playlist YouTube và đề xuất
                  nhạc cá nhân hóa trên Trang chủ.
                </p>
              </>
            )}
          </div>
        </div>

        {/* Brand Card */}
        <div className="card-block brand-card">
          <img src="/icons/icon-192.png" alt="BinMusic" className="settings-logo" />
          <div>
            <div className="row-main-text">BinMusic</div>
            <div className="row-sub-text">Phiên bản {__APP_VERSION__}</div>
          </div>
        </div>

        {/* Backend URL */}
        <div className="settings-group">
          <div className="settings-group-title">BACKEND DỰ PHÒNG (YT-DLP API)</div>
          <div className="card-block settings-card">
            <div className="settings-input-row">
              <Server size={17} className="muted-icon" />
              <input
                type="url"
                className="text-input-inline"
                placeholder="Mặc định: cùng máy chủ (/api)"
                value={apiUrl}
                onChange={(e) => {
                  setApiUrl(e.target.value);
                  setApiBaseUrl(e.target.value);
                }}
              />
            </div>
            <div className="settings-divider" />
            <button
              type="button"
              className="settings-btn-row"
              onClick={handleTestBackend}
              disabled={testingConn}
            >
              {testingConn ? (
                <Loader2 size={17} className="spin accent-text" />
              ) : (
                <RefreshCw size={17} className="accent-text" />
              )}
              <span>Kiểm tra kết nối</span>
            </button>
            {connStatus && (
              <p
                className="settings-footnote"
                style={{ color: connStatus.ok ? '#22c55e' : '#f97316' }}
              >
                {connStatus.msg}
              </p>
            )}
          </div>
        </div>

        {/* Storage & Cache */}
        <div className="settings-group">
          <div className="settings-group-title">LƯU TRỮ & BỘ NHỚ ĐỆM</div>
          <div className="card-block settings-card">
            <div className="settings-toggle-row">
              <span style={{ fontSize: 14 }}>Nhạc tải Offline</span>
              <span className="row-sub-text" style={{ marginTop: 0 }}>
                {records.length} bài ({totalStorageFormatted})
              </span>
            </div>
            {records.length > 0 && (
              <>
                <div className="settings-divider" />
                <button
                  type="button"
                  className="settings-btn-row danger-text"
                  onClick={handleDeleteAllOffline}
                >
                  <Trash2 size={17} />
                  <span>Xóa toàn bộ nhạc tải Offline</span>
                </button>
              </>
            )}
            <div className="settings-divider" />
            <button type="button" className="settings-btn-row danger-text" onClick={handleClearCache}>
              <RefreshCw size={17} />
              <span>Xóa cache URL & lời bài hát</span>
            </button>
          </div>
        </div>

        {/* Song Transitions (Apple Music Style: Off / AutoMix / Crossfade 1-12s) */}
        <div className="settings-group">
          <div className="settings-group-title">CHUYỂN TIẾP BÀI HÁT</div>
          <div className="card-block settings-card">
            <div style={{ padding: '12px 0 8px' }}>
              <div className="segmented-control" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 10 }}>
                {(
                  [
                    { key: 'off', label: 'Tắt' },
                    { key: 'automix', label: 'AutoMix' },
                    { key: 'crossfade', label: 'Đan xen' },
                  ] as Array<{ key: TransitionMode; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    className={`segmented-btn ${transitionMode === opt.key ? 'is-active' : ''}`}
                    onClick={() => {
                      setTransitionMode(opt.key);
                      if (opt.key === 'automix') {
                        onShowToast('Đã bật AutoMix — Chuyển tiếp thông minh kiểu DJ');
                      } else if (opt.key === 'crossfade') {
                        onShowToast(`Đã bật Đan xen (${crossfadeSeconds} giây)`);
                      } else {
                        onShowToast('Đã tắt chuyển tiếp bài hát');
                      }
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <p className="settings-footnote" style={{ marginBottom: transitionMode === 'crossfade' ? 12 : 2 }}>
                {transitionMode === 'automix'
                  ? 'AutoMix: Chuyển tiếp thông minh kiểu DJ — tự nhận diện outro cuối bài và khớp nhẹ nhịp để nối bài liền mạch.'
                  : transitionMode === 'crossfade'
                    ? 'Đan xen (Crossfade): Giảm dần âm lượng bài đang phát và tăng dần âm lượng bài kế tiếp mượt mà.'
                    : 'Phát hết bài hiện tại rồi mới chuyển sang bài tiếp theo.'}
              </p>

              {transitionMode === 'crossfade' && (
                <div className="crossfade-slider-wrap">
                  <div className="crossfade-slider-head">
                    <span>Thời gian đan xen</span>
                    <strong className="accent-text">{crossfadeSeconds} giây</strong>
                  </div>
                  <input
                    type="range"
                    className="bin-range-slider"
                    min={MIN_CROSSFADE_SECONDS}
                    max={MAX_CROSSFADE_SECONDS}
                    step={1}
                    value={crossfadeSeconds}
                    onChange={(e) => setCrossfadeSeconds(Number(e.target.value))}
                    aria-label="Thời gian đan xen từ 1 đến 12 giây"
                  />
                  <div className="crossfade-slider-scale">
                    <span>{MIN_CROSSFADE_SECONDS}s</span>
                    <span>6s</span>
                    <span>{MAX_CROSSFADE_SECONDS}s</span>
                  </div>
                </div>
              )}
            </div>
            <div className="settings-divider" />
            <div className="settings-toggle-row">
              <div style={{ minWidth: 0, paddingRight: 10 }}>
                <div style={{ fontSize: 14, fontWeight: 500 }}>
                  Tự bỏ qua đoạn không có nhạc (SponsorBlock)
                </div>
                <div className="row-sub-text" style={{ marginTop: 2 }}>
                  Bỏ qua intro nói chuyện &amp; nối AutoMix ngay trước đoạn outro của MV
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={sponsorBlockEnabled}
                className={`bin-toggle-switch ${sponsorBlockEnabled ? 'is-on' : ''}`}
                onClick={() => {
                  const next = !sponsorBlockEnabled;
                  setSponsorBlockEnabled(next);
                  onShowToast(
                    next
                      ? 'Đã bật SponsorBlock (tự bỏ qua đoạn không có nhạc)'
                      : 'Đã tắt SponsorBlock'
                  );
                }}
              >
                <span className="bin-toggle-knob" />
              </button>
            </div>
            <div className="settings-divider" />
            <div className="settings-toggle-row">
              <span style={{ fontSize: 14 }}>CarPlay & Màn hình khóa</span>
              <span className="row-sub-text" style={{ marginTop: 0 }}>
                MediaSession chuẩn iOS
              </span>
            </div>
          </div>
        </div>

        {/* PWA iPhone Guide */}
        <div className="settings-group">
          <div className="settings-group-title">CÀI ĐẶT NHƯ APP TRÊN IPHONE</div>
          <div className="card-block settings-card">
            <div className="settings-status-row">
              <Smartphone size={20} className="accent-text shrink-0" />
              <div className="row-sub-text" style={{ lineHeight: 1.5 }}>
                Mở trang này bằng <strong>Safari</strong> trên iPhone → bấm nút{' '}
                <strong>Chia sẻ (Share)</strong> → chọn{' '}
                <strong>Thêm vào Màn hình chính (Add to Home Screen)</strong> để chạy toàn màn hình,
                nghe nhạc nền khi khóa máy và điều khiển qua <strong>CarPlay Now Playing</strong>.
              </div>
            </div>
          </div>
        </div>

        {/* Compact Tap-to-Copy Device ID Footer */}
        <div className="settings-device-footer">
          <button
            type="button"
            className={`settings-device-id-btn ${copiedDeviceId ? 'is-copied' : ''}`}
            onClick={() => void handleCopyDeviceId()}
            title="Chạm để sao chép đầy đủ Device ID"
          >
            {copiedDeviceId ? (
              <>
                <Check size={12} className="accent-text shrink-0" />
                <span className="accent-text">Đã sao chép</span>
              </>
            ) : (
              <>
                <span className="settings-device-id-text">Device ID: {deviceId}</span>
                <Copy size={11} className="shrink-0" />
              </>
            )}
          </button>
        </div>
      </div>

      {/* Google OAuth Login Modal */}
      {showLoginModal && (
        <div className="sheet-backdrop" onClick={() => setShowLoginModal(false)}>
          <div className="dialog-card" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <h3>Đăng nhập với Google</h3>

            <div>
              <p className="row-sub-text" style={{ lineHeight: 1.5, marginBottom: 12 }}>
                Bấm nút bên dưới để mở trang đăng nhập chính thức của Google và nhập mã này để kết
                nối tài khoản YouTube của bạn:
              </p>

              {deviceLoading ? (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '18px 0' }}>
                  <Loader2 size={24} className="spin accent-text" />
                </div>
              ) : deviceInfo ? (
                <div
                  style={{
                    background: 'var(--surface-elevated)',
                    borderRadius: 12,
                    padding: '14px 12px',
                    textAlign: 'center',
                    marginBottom: 12,
                    border: '1px solid var(--hairline)',
                  }}
                >
                  <div
                    style={{
                      fontSize: 24,
                      fontWeight: 800,
                      letterSpacing: 3,
                      color: 'var(--accent)',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {deviceInfo.user_code}
                  </div>
                  <div className="row-sub-text" style={{ marginTop: 6 }}>
                    Đang chờ bạn xác nhận trên Google...
                  </div>
                </div>
              ) : null}

              {deviceError && (
                <p className="danger-text" style={{ fontSize: 12, marginBottom: 10 }}>
                  {deviceError}
                </p>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {deviceInfo && (
                  <>
                    <button
                      type="button"
                      className="pill-accent"
                      style={{ width: '100%' }}
                      onClick={handleCopyAndOpenGoogle}
                    >
                      <Copy size={15} />
                      <span>Sao chép mã & Mở Google Đăng nhập</span>
                      <ExternalLink size={14} />
                    </button>

                    <button
                      type="button"
                      className="pill-secondary"
                      style={{ width: '100%' }}
                      onClick={() => pollDeviceOnce(deviceInfo.device_code, true)}
                      disabled={devicePollingNow}
                    >
                      {devicePollingNow ? 'Đang kiểm tra...' : 'Tôi đã xác nhận trên Google'}
                    </button>
                  </>
                )}

                <div className="dialog-actions">
                  <button
                    type="button"
                    className="pill-secondary"
                    onClick={beginDeviceFlow}
                    disabled={deviceLoading}
                  >
                    Lấy mã mới
                  </button>
                  <button
                    type="button"
                    className="pill-secondary"
                    onClick={() => setShowLoginModal(false)}
                  >
                    Đóng
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
