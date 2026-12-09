import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  Smartphone,
  Trash2,
  Youtube,
} from 'lucide-react';
import { useOffline } from '../context/OfflineContext';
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

  const [showLoginModal, setShowLoginModal] = useState(false);

  // Google Device Login state
  const [deviceLoading, setDeviceLoading] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<{
    device_code: string;
    user_code: string;
    verification_url: string;
    interval: number;
  } | null>(null);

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

  useEffect(() => {
    if (!showLoginModal || !deviceInfo?.device_code) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await pollYouTubeDeviceLogin(deviceInfo.device_code);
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
          onAuthChanged({
            loggedIn: true,
            connected: true,
            accountName: name,
            accountEmail: email,
            accountAvatar: avatar,
            expired: false,
          });
          onShowToast(name ? `Đã kết nối YouTube (${name})` : 'Đăng nhập Google thành công!');
        } else if (res.status === 'error') {
          setDeviceError(res.error || 'Mã hết hạn hoặc bị từ chối.');
        }
      } catch {
        // ignore transient poll errors
      }
    }, deviceInfo.interval * 1000);

    return () => window.clearInterval(timer);
  }, [showLoginModal, deviceInfo, onAuthChanged, onShowToast]);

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
                <button
                  type="button"
                  className="settings-btn-row"
                  onClick={() => {
                    onAuthChanged({
                      loggedIn: true,
                      connected: true,
                      accountName: youtubeAccountName,
                      accountEmail: youtubeAccountEmail,
                      accountAvatar: youtubeAccountAvatar,
                      expired: false,
                    });
                    onShowToast('Đang tải lại đề xuất cá nhân hóa cho Trang chủ...');
                  }}
                >
                  <RefreshCw size={17} className="accent-text" />
                  <span>Làm mới đề xuất Trang chủ</span>
                </button>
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
            <div className="row-sub-text">Phiên bản 2.2 • Cảm hứng từ ytm-rs</div>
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

        {/* Supported Devices */}
        <div className="settings-group">
          <div className="settings-group-title">HỖ TRỢ THIẾT BỊ</div>
          <div className="card-block settings-card">
            <div className="settings-toggle-row">
              <span style={{ fontSize: 14 }}>CarPlay & Màn hình khóa</span>
              <span className="row-sub-text" style={{ marginTop: 0 }}>
                MediaSession chuẩn iOS
              </span>
            </div>
            <div className="settings-divider" />
            <div className="settings-toggle-row">
              <span style={{ fontSize: 14 }}>Tải trước bài kế tiếp</span>
              <span className="row-sub-text" style={{ marginTop: 0 }}>
                Đang bật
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
