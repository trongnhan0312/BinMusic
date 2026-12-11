import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Car,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Crown,
  ExternalLink,
  HardDrive,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Server,
  SkipForward,
  Sliders,
  Smartphone,
  Trash2,
  User,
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
  renameDevice,
  pollYouTubeDeviceLogin,
  saveYouTubeOAuth,
  setApiBaseUrl,
  startGoogleWebLogin,
  startYouTubeDeviceLogin,
  testBackendHealth,
} from '../services/api';
import { YouTubeAuthStatus } from '../types/music';
import { applyAppUpdateNow, fetchPublishedVersion, isNewerVersion } from '../utils/autoUpdate';
import { getCachedDeviceModelSync } from '../utils/deviceInfo';
import { APP_VERSION } from '../version';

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
    qualityMode,
    setQualityMode,
    transitionMode,
    crossfadeSeconds,
    sponsorBlockEnabled,
    setTransitionMode,
    setCrossfadeSeconds,
    setSponsorBlockEnabled,
  } = usePlayer();
  const { deviceId, entitlement, isPro, openUpgradeModal, resetToFree, applyEntitlement } = useEntitlement();

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [showAccountSheet, setShowAccountSheet] = useState(false);
  const [avatarLoadFailed, setAvatarLoadFailed] = useState(false);
  const [copiedDeviceId, setCopiedDeviceId] = useState(false);
  const [serverVersion, setServerVersion] = useState(APP_VERSION);
  const [checkingVersion, setCheckingVersion] = useState(false);

  const checkVersion = async () => {
    setCheckingVersion(true);
    try {
      const version = await fetchPublishedVersion();
      if (!version) {
        onShowToast('Không kiểm tra được phiên bản');
        return;
      }
      setServerVersion(version);
      if (isNewerVersion(version, APP_VERSION)) {
        await applyAppUpdateNow(version);
      } else {
        onShowToast('Đang dùng phiên bản hiện tại');
      }
    } finally {
      setCheckingVersion(false);
    }
  };
  const copyTimerRef = useRef<number | null>(null);

  const isSignedIn = isYoutubeLoggedIn && !isYoutubeSessionExpired;

  useEffect(() => {
    setAvatarLoadFailed(false);
  }, [youtubeAccountAvatar]);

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

  const handleGoogleWebLogin = async () => {
    try {
      await startGoogleWebLogin();
    } catch (error) {
      onShowToast(error instanceof Error ? error.message : 'Không thể mở đăng nhập Google.');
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
    let updated;
    try {
      updated = await logoutYouTubeServer();
    } catch (error) {
      onShowToast(error instanceof Error ? error.message : 'Không thể đăng xuất. Vui lòng thử lại.');
      return;
    }
    setShowAccountSheet(false);
    if (updated) applyEntitlement(updated);
    else resetToFree();
    onAuthChanged({
      loggedIn: false,
      connected: false,
      accountName: null,
      accountEmail: null,
      accountAvatar: null,
      expired: false,
    });
    onShowToast('Đã đăng xuất');
  };

  const handleRenameDevice = async () => {
    const name = window.prompt('Tên thiết bị (để trống để dùng tên tự động)', entitlement.customDeviceName ?? '');
    if (name === null) return;
    try {
      applyEntitlement(await renameDevice(name.trim().slice(0, 120)));
      onShowToast('Đã lưu tên thiết bị');
    } catch (error) {
      onShowToast(error instanceof Error ? error.message : 'Không thể đổi tên thiết bị.');
    }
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

  const formattedExpiry =
    isPro && entitlement.expiresAt
      ? new Date(entitlement.expiresAt * 1000).toLocaleDateString('vi-VN', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
      : null;

  const accountInitial = (youtubeAccountName || youtubeAccountEmail || 'B')
    .trim()
    .charAt(0)
    .toUpperCase();

  return (
    <div className="settings-page-root">
      {/* 1. Sticky Account Header (stays pinned at top on scroll) */}
      <header className="settings-sticky-header lg-surface-floating">
        <h1 className="settings-page-title">Cài đặt</h1>
        <button
          type="button"
          className="settings-profile-row"
          onClick={() => {
            if (isSignedIn) {
              setShowAccountSheet(true);
            } else {
              handleOpenLoginModal();
            }
          }}
        >
          {isSignedIn ? (
            youtubeAccountAvatar && !avatarLoadFailed ? (
              <img
                src={youtubeAccountAvatar}
                alt={youtubeAccountName || 'Avatar'}
                referrerPolicy="no-referrer"
                onError={() => setAvatarLoadFailed(true)}
                className="settings-avatar-img"
              />
            ) : (
              <div className="settings-avatar-fallback">{accountInitial}</div>
            )
          ) : (
            <div className="settings-avatar-fallback is-guest">
              <User size={24} />
            </div>
          )}

          <div className="settings-profile-meta">
            <div className="settings-profile-name">
              {isSignedIn ? youtubeAccountName || 'Tài khoản Google' : 'Đăng nhập BinMusic'}
            </div>
            <div
              className={`settings-profile-email ${isYoutubeSessionExpired ? 'is-expired' : ''}`}
            >
              {isSignedIn
                ? youtubeAccountEmail || 'Đã kết nối tài khoản YouTube'
                : isYoutubeSessionExpired
                  ? 'Phiên đăng nhập đã hết hạn — chạm để đăng nhập lại'
                  : 'Đồng bộ tài khoản & bảo vệ gói Pro'}
            </div>
          </div>

          <ChevronRight size={20} className="settings-profile-chevron" />
        </button>
      </header>

      {/* Scrollable Settings Body */}
      <div className="settings-body">
        {/* 2. Prominent Membership Banner Card */}
        <button
          type="button"
          className={`settings-membership-card ${isPro ? 'is-pro' : 'is-free'}`}
          onClick={() => openUpgradeModal()}
        >
          <div className="settings-membership-sheen" aria-hidden="true" />
          <div className="settings-membership-top">
            <span className="settings-membership-pill">
              <Crown size={12} />
              <span>
                {isPro
                  ? entitlement.plan === 'PRO_YEARLY'
                    ? 'PRO 1 NĂM'
                    : 'PRO 1 THÁNG'
                  : 'BINMUSIC FREE'}
              </span>
            </span>
            <h2 className="settings-membership-title">
              {isPro ? 'Thành viên BinMusic Pro' : 'Thành viên Miễn Phí'}
            </h2>
          </div>

          <div className="settings-membership-bottom">
            <span className="settings-membership-sub">
              {isPro
                ? formattedExpiry
                  ? `Hạn dùng: ${formattedExpiry}`
                  : 'Đang mở khóa toàn bộ tính năng Pro'
                : 'Có quảng cáo · Giới hạn tính năng'}
            </span>
            <span className="settings-membership-arrow" aria-hidden="true">
              <ChevronRight size={18} />
            </span>
          </div>
        </button>

        {/* 3. Grouped Settings Cards */}
        <div className="settings-stack">
          {/* Group 1: Phát nhạc & Âm thanh */}
          <section className="settings-group">
            <h3 className="settings-section-heading">Phát nhạc &amp; Âm thanh</h3>
            <div className="settings-modern-card">
              <div className="settings-card-pad">
                <div className="settings-inline-head">Chất lượng phát</div>
                <div className="segmented-control settings-quality-control" role="group" aria-label="Chất lượng phát">
                  {([{ value: 'auto', title: 'Tự động' }, { value: 'saver', title: 'Saver' }, { value: 'high', title: 'High' }] as const)
                    .map(({ value, title }) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={qualityMode === value}
                        className={`segmented-btn${qualityMode === value ? ' is-active lg-pill-active' : ''}`}
                        onClick={() => setQualityMode(value)}
                      >{title}</button>
                    ))}
                </div>
              </div>
              <div className="settings-row-divider" />
              <div className="settings-card-pad">
                <div className="settings-inline-head">
                  <Sliders size={16} className="accent-text shrink-0" />
                  <span>Chuyển tiếp bài hát</span>
                </div>
                <div
                  className="segmented-control"
                  style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 10 }}
                >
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
                          if (isPro) {
                            onShowToast('Đã bật AutoMix — Chuyển tiếp thông minh kiểu DJ');
                          }
                        } else if (opt.key === 'crossfade') {
                          onShowToast(`Đã bật Đan xen (${crossfadeSeconds} giây)`);
                        } else {
                          onShowToast('Đã tắt chuyển tiếp bài hát');
                        }
                      }}
                    >
                      {opt.key === 'automix' && !isPro ? 'AutoMix (Pro)' : opt.label}
                    </button>
                  ))}
                </div>

                <p
                  className="settings-footnote"
                  style={{ marginBottom: transitionMode === 'crossfade' ? 12 : 0 }}
                >
                  {transitionMode === 'automix'
                    ? 'AutoMix: Chuyển tiếp thông minh kiểu DJ — tự nhận diện outro cuối bài và khớp nhẹ nhịp.'
                    : transitionMode === 'crossfade'
                      ? 'Đan xen (Crossfade): Giảm dần âm lượng bài đang phát và tăng dần bài kế tiếp mượt mà.'
                      : 'Phát hết bài hiện tại rồi mới chuyển sang bài tiếp theo.'}
                </p>

                {transitionMode === 'crossfade' && (
                  <div className="crossfade-slider-wrap">
                    <div className="crossfade-slider-head">
                      <span>Thời gian đan xen {!isPro ? '(Free tối đa 3s)' : ''}</span>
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

              <div className="settings-row-divider" />

              <div className="settings-modern-row">
                <SkipForward size={17} className="accent-text shrink-0" />
                <div className="settings-modern-row-body">
                  <div
                    className="settings-modern-row-title"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <span>Bỏ qua đoạn không có nhạc</span>
                    {!isPro && (
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          padding: '1px 6px',
                          borderRadius: 9999,
                          background: 'rgba(0, 229, 163, 0.16)',
                          color: 'var(--accent)',
                          border: '1px solid rgba(0, 229, 163, 0.35)',
                        }}
                      >
                        PRO
                      </span>
                    )}
                  </div>
                  <div className="settings-modern-row-sub">
                    SponsorBlock · cắt intro nói chuyện &amp; nối trước outro
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isPro && sponsorBlockEnabled}
                  className={`bin-toggle-switch ${isPro && sponsorBlockEnabled ? 'is-on' : ''}`}
                  onClick={() => {
                    if (!isPro) {
                      setSponsorBlockEnabled(true);
                      return;
                    }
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

              <div className="settings-row-divider" />

              <div className="settings-modern-row">
                <Car size={17} className="muted-icon shrink-0" />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">CarPlay &amp; Màn hình khóa</div>
                </div>
                <span className="settings-modern-row-val">MediaSession iOS</span>
              </div>
            </div>
          </section>

          {/* Group 2: Giao diện & Ứng dụng */}
          <section className="settings-group">
            <h3 className="settings-section-heading">Giao diện &amp; Ứng dụng</h3>
            <div className="settings-modern-card">
              <div className="settings-modern-row">
                <HardDrive size={17} className="accent-text shrink-0" />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">Nhạc tải Offline</div>
                </div>
                <span className="settings-modern-row-val">
                  {records.length} bài ({totalStorageFormatted})
                </span>
              </div>

              {records.length > 0 && (
                <>
                  <div className="settings-row-divider" />
                  <button
                    type="button"
                    className="settings-modern-row is-clickable danger-text"
                    onClick={handleDeleteAllOffline}
                  >
                    <Trash2 size={17} className="shrink-0" />
                    <div className="settings-modern-row-body">
                      <div className="settings-modern-row-title">Xóa toàn bộ nhạc tải Offline</div>
                    </div>
                    <ChevronRight size={16} className="muted-icon" />
                  </button>
                </>
              )}

              <div className="settings-row-divider" />

              <button
                type="button"
                className="settings-modern-row is-clickable"
                onClick={handleClearCache}
              >
                <RefreshCw size={17} className="accent-text shrink-0" />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">Xóa cache URL &amp; lời bài hát</div>
                </div>
                <ChevronRight size={16} className="muted-icon" />
              </button>

              <div className="settings-row-divider" />

              <div className="settings-modern-row">
                <Server size={17} className="muted-icon shrink-0" />
                <input
                  type="url"
                  className="text-input-inline"
                  placeholder="Backend dự phòng: mặc định (/api)"
                  value={apiUrl}
                  onChange={(e) => {
                    setApiUrl(e.target.value);
                    setApiBaseUrl(e.target.value);
                  }}
                />
              </div>

              <div className="settings-row-divider" />

              <button
                type="button"
                className="settings-modern-row is-clickable"
                onClick={handleTestBackend}
                disabled={testingConn}
              >
                {testingConn ? (
                  <Loader2 size={17} className="spin accent-text shrink-0" />
                ) : (
                  <RefreshCw size={17} className="accent-text shrink-0" />
                )}
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">Kiểm tra kết nối máy chủ</div>
                  {connStatus && (
                    <div
                      className="settings-modern-row-sub"
                      style={{ color: connStatus.ok ? '#22c55e' : '#f97316' }}
                    >
                      {connStatus.msg}
                    </div>
                  )}
                </div>
                <ChevronRight size={16} className="muted-icon" />
              </button>
            </div>
          </section>

          {/* Group 3: Hỗ trợ & Thông tin */}
          <section className="settings-group">
            <h3 className="settings-section-heading">Hỗ trợ &amp; Thông tin</h3>
            <div className="settings-modern-card">
              <button
                type="button"
                className="settings-modern-row is-clickable"
                onClick={() => openUpgradeModal()}
              >
                <KeyRound size={17} className="accent-text shrink-0" />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">
                    {isPro ? 'Quản lý gói / Nhập License Key' : 'Nhập mã kích hoạt (License Key)'}
                  </div>
                </div>
                <ChevronRight size={16} className="muted-icon" />
              </button>

              <div className="settings-row-divider" />

              <div className="settings-modern-row" style={{ alignItems: 'flex-start' }}>
                <Smartphone size={18} className="accent-text shrink-0" style={{ marginTop: 2 }} />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">Cài đặt như App trên iPhone</div>
                  <div className="settings-modern-row-sub" style={{ lineHeight: 1.5, marginTop: 4 }}>
                    Mở bằng <strong>Safari</strong> → bấm <strong>Chia sẻ (Share)</strong> → chọn{' '}
                    <strong>Thêm vào Màn hình chính</strong> để chạy toàn màn hình, nghe nhạc nền và
                    dùng <strong>CarPlay</strong>.
                  </div>
                </div>
              </div>

              <div className="settings-row-divider" />

              <div className="settings-modern-row">
                <img
                  src="/icons/icon-192.png"
                  alt="BinMusic"
                  style={{ width: 32, height: 32, borderRadius: 8, flexShrink: 0 }}
                />
                <div className="settings-modern-row-body">
                  <div className="settings-modern-row-title">BinMusic</div>
                  <div className="settings-modern-row-sub">Phiên bản v{serverVersion}</div>
                </div>
                <button
                  type="button"
                  className="pill-accent"
                  style={{ padding: '6px 12px', fontSize: 12, flexShrink: 0 }}
                  disabled={checkingVersion}
                  onClick={() => void checkVersion()}
                >
                  {checkingVersion ? 'Đang kiểm tra…' : 'Kiểm tra phiên bản'}
                </button>
              </div>
            </div>
          </section>

          <section className="settings-group">
            <h3 className="settings-section-heading">Thông tin thiết bị</h3>
            <div className="settings-modern-card">
              <div className="settings-modern-row">
                <Smartphone size={17} className="accent-text shrink-0" />
                <div className="settings-modern-row-body min-w-0">
                  <div className="settings-modern-row-title truncate">{entitlement.deviceName || getCachedDeviceModelSync()}</div>
                </div>
                <button type="button" className="icon-hit-btn" aria-label="Đổi tên thiết bị" onClick={() => void handleRenameDevice()}>
                  <Pencil size={16} />
                </button>
              </div>
            </div>
          </section>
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
      </div>

      {/* Account Management Sheet (portaled to document.body at z-index 9999 so it sits above MiniPlayer & BottomNav) */}
      {typeof document !== 'undefined' &&
        showAccountSheet &&
        isSignedIn &&
        createPortal(
          <div
            className="sheet-backdrop"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              background: 'rgba(0, 0, 0, 0.72)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
            }}
            onClick={() => setShowAccountSheet(false)}
          >
            <div
              className="sheet-panel"
              style={{
                paddingBottom: 'max(28px, env(safe-area-inset-bottom, 0px))',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sheet-handle" />
              <div className="sheet-header">
                <h3>Tài khoản của bạn</h3>
                <button
                  type="button"
                  className="pill-secondary"
                  style={{ padding: '6px 12px', fontSize: 12 }}
                  onClick={() => setShowAccountSheet(false)}
                >
                  Đóng
                </button>
              </div>
              <div
                className="sheet-body"
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '4px 0 10px' }}>
                  {youtubeAccountAvatar && !avatarLoadFailed ? (
                    <img
                      src={youtubeAccountAvatar}
                      alt={youtubeAccountName || 'Avatar'}
                      referrerPolicy="no-referrer"
                      onError={() => setAvatarLoadFailed(true)}
                      className="settings-avatar-img"
                    />
                  ) : (
                    <div className="settings-avatar-fallback">{accountInitial}</div>
                  )}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="row-main-text" style={{ fontSize: 17, fontWeight: 700 }}>
                      {youtubeAccountName || 'Tài khoản Google'}
                    </div>
                    {youtubeAccountEmail && (
                      <div className="row-sub-text truncate" style={{ fontSize: 13 }}>
                        {youtubeAccountEmail}
                      </div>
                    )}
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        marginTop: 5,
                        fontSize: 12,
                        fontWeight: 600,
                        color: '#22c55e',
                      }}
                    >
                      <CheckCircle2 size={13} />
                      <span>Đã kết nối YouTube</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="pill-secondary"
                  style={{
                    width: '100%',
                    height: 46,
                    borderRadius: 12,
                    justifyContent: 'center',
                    gap: 8,
                    fontWeight: 600,
                  }}
                  onClick={() => {
                    setShowAccountSheet(false);
                    openUpgradeModal();
                  }}
                >
                  <Crown size={16} className="accent-text" />
                  <span>{isPro ? 'Quản lý gói BinMusic Pro' : 'Nâng cấp BinMusic Pro'}</span>
                </button>

                <button
                  type="button"
                  style={{
                    width: '100%',
                    height: 48,
                    borderRadius: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    fontSize: 15,
                    fontWeight: 700,
                    background: 'rgba(244, 63, 94, 0.15)',
                    color: '#fb7185',
                    border: '1px solid rgba(244, 63, 94, 0.35)',
                  }}
                  onClick={handleLogout}
                >
                  <LogOut size={17} />
                  <span>Đăng xuất</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Google OAuth Login Modal (portaled to document.body at z-index 9999) */}
      {typeof document !== 'undefined' &&
        showLoginModal &&
        createPortal(
          <div
            className="sheet-backdrop"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              background: 'rgba(0, 0, 0, 0.72)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
            }}
            onClick={() => setShowLoginModal(false)}
          >
            <div className="dialog-card" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
              <h3>Đăng nhập với Google</h3>
              <button type="button" className="pill-accent w-full" onClick={() => void handleGoogleWebLogin()}>
                Đăng nhập bằng email Google
              </button>

              <div>
                <p className="row-sub-text" style={{ lineHeight: 1.5, marginBottom: 12 }}>
                  Bạn cũng có thể nhập mã bên dưới để kết nối tài khoản YouTube.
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
                        <span>Sao chép mã &amp; Mở Google Đăng nhập</span>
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
          </div>,
          document.body
        )}
    </div>
  );
};
