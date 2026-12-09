import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  FastForward,
  Infinity as InfinityIcon,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  Smartphone,
  Trash2,
  Youtube,
} from 'lucide-react';
import { useOffline } from '../context/OfflineContext';
import { usePlayer } from '../context/PlayerContext';
import {
  clearBackendCache,
  getApiBaseUrl,
  logoutYouTubeServer,
  pollYouTubeDeviceLogin,
  saveAndVerifyYouTubeCookie,
  saveYouTubeOAuth,
  setApiBaseUrl,
  startYouTubeDeviceLogin,
  testBackendHealth,
} from '../services/api';
import { YouTubeAuthStatus } from '../types/music';

interface SettingsPageProps {
  isYoutubeLoggedIn: boolean;
  youtubeAccountName: string | null;
  isYoutubeCookieExpired: boolean;
  onAuthChanged: (override?: YouTubeAuthStatus) => void;
  onShowToast: (msg: string) => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  isYoutubeLoggedIn,
  youtubeAccountName,
  isYoutubeCookieExpired,
  onAuthChanged,
  onShowToast,
}) => {
  const {
    isAutoplayEnabled,
    isSponsorBlockEnabled,
    setAutoplayEnabled,
    setSponsorBlockEnabled,
  } = usePlayer();
  const { records, totalStorageFormatted, removeAllDownloads } = useOffline();

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginTab, setLoginTab] = useState<'google' | 'cookie'>('cookie');

  // Google Device Login state
  const [deviceLoading, setDeviceLoading] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<{
    device_code: string;
    user_code: string;
    verification_url: string;
    interval: number;
  } | null>(null);

  // Manual Cookie state
  const [cookieInput, setCookieInput] = useState('');
  const [cookieError, setCookieError] = useState<string | null>(null);
  const [savingCookie, setSavingCookie] = useState(false);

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
    if (!showLoginModal || loginTab !== 'google' || !deviceInfo?.device_code) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await pollYouTubeDeviceLogin(deviceInfo.device_code);
        if (res.status === 'authorized' && res.access_token) {
          saveYouTubeOAuth({
            access_token: res.access_token,
            refresh_token: res.refresh_token,
            expires_in: res.expires_in,
          });
          setShowLoginModal(false);
          setDeviceInfo(null);
          onAuthChanged({ loggedIn: true, accountName: null, expired: false });
          onShowToast('Đăng nhập YouTube thành công!');
        } else if (res.status === 'error') {
          setDeviceError(res.error || 'Mã hết hạn hoặc bị từ chối.');
        }
      } catch {
        // ignore transient poll errors
      }
    }, deviceInfo.interval * 1000);

    return () => window.clearInterval(timer);
  }, [showLoginModal, loginTab, deviceInfo, onAuthChanged, onShowToast]);

  const handleOpenLoginModal = () => {
    setCookieError(null);
    setLoginTab('cookie');
    setShowLoginModal(true);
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

  const handleSaveCookie = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCookie(true);
    setCookieError(null);
    try {
      const res = await saveAndVerifyYouTubeCookie(cookieInput);
      if (res.ok && res.loggedIn) {
        setShowLoginModal(false);
        setCookieInput('');
        setCookieError(null);
        onAuthChanged({
          loggedIn: true,
          accountName: res.accountName ?? null,
          expired: false,
        });
        onShowToast(
          res.accountName
            ? `Đã kết nối YouTube (${res.accountName})`
            : 'Đã kết nối tài khoản YouTube'
        );
      } else {
        setCookieError(
          'Cookie YouTube đã hết hạn hoặc không hợp lệ. Vui lòng đăng nhập music.youtube.com và copy lại Cookie mới.'
        );
      }
    } catch (err) {
      setCookieError(
        err instanceof Error
          ? err.message
          : 'Không tìm thấy SAPISID hoặc __Secure-3PAPISID trong chuỗi Cookie.'
      );
    } finally {
      setSavingCookie(false);
    }
  };

  const handleLogout = async () => {
    await logoutYouTubeServer();
    onAuthChanged({ loggedIn: false, accountName: null, expired: false });
    onShowToast('Đã đăng xuất tài khoản YouTube');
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
        {/* YouTube Account */}
        <div className="settings-group">
          <div className="settings-group-title">TÀI KHOẢN YOUTUBE</div>
          <div className="card-block settings-card">
            {isYoutubeLoggedIn && !isYoutubeCookieExpired ? (
              <>
                <div className="settings-status-row">
                  <CheckCircle2 size={20} style={{ color: '#22c55e' }} />
                  <div>
                    <div className="row-main-text" style={{ color: '#22c55e' }}>
                      Đã kết nối YouTube{youtubeAccountName ? ` (${youtubeAccountName})` : ''}
                    </div>
                    <div className="row-sub-text">
                      Trang chủ đang đồng bộ playlist, bài thích và đề xuất riêng của bạn.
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
                      accountName: youtubeAccountName,
                      expired: false,
                    });
                    onShowToast('Đang tải lại đề xuất cá nhân hóa cho Trang chủ...');
                  }}
                >
                  <RefreshCw size={17} className="accent-text" />
                  <span>Làm mới Trang chủ</span>
                </button>
                <div className="settings-divider" />
                <button type="button" className="settings-btn-row danger-text" onClick={handleLogout}>
                  <LogOut size={17} />
                  <span>Đăng xuất</span>
                </button>
              </>
            ) : (
              <>
                {isYoutubeCookieExpired && (
                  <p className="danger-text" style={{ fontSize: 12.5, padding: '10px 0 4px', margin: 0 }}>
                    Cookie YouTube đã hết hạn — vui lòng cập nhật lại Cookie mới.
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
                    <span style={{ fontWeight: 600 }}>
                      {isYoutubeCookieExpired ? 'Cập nhật Cookie YouTube' : 'Login by YouTube'}
                    </span>
                  </span>
                  <ChevronRight size={16} className="muted-icon" />
                </button>
                <p className="settings-footnote">
                  Tùy chọn — dán Cookie từ music.youtube.com (hỗ trợ chuỗi thô, Netscape cookies.txt
                  hoặc JSON) để đồng bộ playlist và đề xuất riêng của bạn.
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

        {/* Smart Playback */}
        <div className="settings-group">
          <div className="settings-group-title">PHÁT NHẠC THÔNG MINH</div>
          <div className="card-block settings-card">
            <div className="settings-toggle-row">
              <div className="settings-toggle-left">
                <InfinityIcon size={18} className="accent-text" />
                <span>Tự động phát tiếp (Autoplay)</span>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={isAutoplayEnabled}
                  onChange={(e) => setAutoplayEnabled(e.target.checked)}
                />
                <span className="switch-slider" />
              </label>
            </div>
            <div className="settings-divider" />
            <div className="settings-toggle-row">
              <div className="settings-toggle-left">
                <FastForward size={18} className="accent-text" />
                <span>SponsorBlock (Bỏ qua đoạn không phải nhạc)</span>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={isSponsorBlockEnabled}
                  onChange={(e) => setSponsorBlockEnabled(e.target.checked)}
                />
                <span className="switch-slider" />
              </label>
            </div>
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

      {/* 2-Tab YouTube Login Modal (Direct Google Login OR Manual Cookie) */}
      {showLoginModal && (
        <div className="sheet-backdrop" onClick={() => setShowLoginModal(false)}>
          <div className="dialog-card" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <h3>Đăng nhập YouTube</h3>

            <div className="segmented-control" style={{ marginBottom: 14 }}>
              <button
                type="button"
                className={`segmented-btn ${loginTab === 'google' ? 'is-active' : ''}`}
                onClick={() => {
                  setLoginTab('google');
                  if (!deviceInfo && !deviceLoading) beginDeviceFlow();
                }}
              >
                Tài khoản Google
              </button>
              <button
                type="button"
                className={`segmented-btn ${loginTab === 'cookie' ? 'is-active' : ''}`}
                onClick={() => setLoginTab('cookie')}
              >
                Cookie thủ công
              </button>
            </div>

            {loginTab === 'google' ? (
              <div>
                <p className="row-sub-text" style={{ lineHeight: 1.5, marginBottom: 12 }}>
                  Bấm nút bên dưới để mở trang đăng nhập chính thức của Google, nhập Gmail/Mật khẩu
                  của bạn rồi điền mã này để liên kết ngay:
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
            ) : (
              <div>
                <p className="row-sub-text" style={{ marginBottom: 10, lineHeight: 1.45 }}>
                  Dán chuỗi Cookie từ trình duyệt (chứa <code>SAPISID</code> hoặc{' '}
                  <code>__Secure-3PAPISID</code>) nếu muốn đồng bộ toàn bộ feed YouTube Music.
                </p>
                <form onSubmit={handleSaveCookie}>
                  <textarea
                    className="text-area"
                    rows={4}
                    placeholder="SAPISID=...; LOGIN_INFO=..."
                    value={cookieInput}
                    onChange={(e) => setCookieInput(e.target.value)}
                    autoFocus
                  />
                  {cookieError && (
                    <p className="danger-text" style={{ fontSize: 12, marginTop: 6 }}>
                      {cookieError}
                    </p>
                  )}
                  <div className="dialog-actions">
                    <button
                      type="button"
                      className="pill-secondary"
                      onClick={() => setShowLoginModal(false)}
                    >
                      Hủy
                    </button>
                    <button
                      type="submit"
                      className="pill-accent"
                      disabled={!cookieInput.trim() || savingCookie}
                    >
                      {savingCookie ? 'Đang xác thực...' : 'Lưu Cookie'}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
