import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useEntitlement } from '../context/EntitlementContext';
import {
  activateLicenseKey,
  createBillingOrder,
  fetchBillingOrderStatus,
  pollYouTubeDeviceLogin,
  saveYouTubeOAuth,
  startYouTubeDeviceLogin,
} from '../services/api';
import { BillingOrder, YouTubeAuthStatus } from '../types/music';

interface UpgradeModalProps {
  isYoutubeLoggedIn: boolean;
  youtubeAccountEmail: string | null;
  youtubeAccountName: string | null;
  onAuthChanged: (override?: YouTubeAuthStatus) => void;
  onShowToast: (msg: string) => void;
}

function formatVnd(amount: number, currency = 'VND'): string {
  if (currency.toUpperCase() === 'VND') {
    return `${amount.toLocaleString('vi-VN')}đ`;
  }
  return `${amount.toLocaleString()} ${currency}`;
}

export const UpgradeModal: React.FC<UpgradeModalProps> = ({
  isYoutubeLoggedIn,
  youtubeAccountEmail,
  youtubeAccountName,
  onAuthChanged,
  onShowToast,
}) => {
  const {
    entitlement,
    isPro,
    upgradeModalOpen,
    upgradeReason,
    closeUpgradeModal,
    applyEntitlement,
    refreshEntitlement,
  } = useEntitlement();

  const [selectedPlan, setSelectedPlan] = useState<'MONTHLY' | 'YEARLY'>('YEARLY');
  const [order, setOrder] = useState<BillingOrder | null>(null);
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [activatingKey, setActivatingKey] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Embedded Google/YouTube login flow for users who haven't signed in before purchasing
  const [showInlineLogin, setShowInlineLogin] = useState(false);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginPolling, setLoginPolling] = useState(false);
  const [loginInfo, setLoginInfo] = useState<{
    device_code: string;
    user_code: string;
    verification_url: string;
    interval: number;
    expires_at: number;
  } | null>(null);
  const loginPollLockRef = useRef(false);

  useEffect(() => {
    if (!upgradeModalOpen) {
      setFeedback(null);
      setOrder(null);
      setShowInlineLogin(false);
      setLoginInfo(null);
    }
  }, [upgradeModalOpen]);

  const startInlineLogin = useCallback(async () => {
    setShowInlineLogin(true);
    setLoginLoading(true);
    setFeedback(null);
    try {
      const res = await startYouTubeDeviceLogin();
      const expiresInSec = Math.max(60, Number(res.expires_in) || 1800);
      setLoginInfo({
        device_code: res.device_code,
        user_code: res.user_code,
        verification_url: res.verification_url || 'https://www.google.com/device',
        interval: Math.max(5, res.interval || 5),
        expires_at: Date.now() + expiresInSec * 1000,
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Không thể tạo mã đăng nhập Google.',
      });
    } finally {
      setLoginLoading(false);
    }
  }, []);

  const pollInlineLoginOnce = useCallback(
    async (deviceCode: string, manual = false) => {
      if (!deviceCode || loginPollLockRef.current) return;
      loginPollLockRef.current = true;
      if (manual) setLoginPolling(true);
      try {
        const res = await pollYouTubeDeviceLogin(deviceCode);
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
          setShowInlineLogin(false);
          setLoginInfo(null);
          onAuthChanged({
            loggedIn: true,
            connected: true,
            accountName: name,
            accountEmail: email,
            accountAvatar: avatar,
            expired: false,
          });
          const refreshed = await refreshEntitlement(true);
          if (refreshed?.isPro) {
            setFeedback({
              ok: true,
              text: 'Tài khoản này đã có gói Pro — đã tự động khôi phục quyền Pro trên thiết bị của bạn!',
            });
            onShowToast('Đã khôi phục gói BinMusic Pro!');
          } else {
            setFeedback({
              ok: true,
              text: 'Đăng nhập thành công! Bạn có thể bấm Thanh toán ngay.',
            });
            onShowToast('Đăng nhập thành công!');
          }
        } else if (res.status === 'error') {
          setLoginInfo(null);
          setFeedback({
            ok: false,
            text: res.error || 'Mã đăng nhập đã hết hạn hoặc bị từ chối. Vui lòng lấy mã mới.',
          });
        } else if (manual) {
          onShowToast('Google chưa xác nhận xong, vui lòng hoàn tất nhập mã.');
        }
      } catch {
        // ignore transient errors
      } finally {
        loginPollLockRef.current = false;
        if (manual) setLoginPolling(false);
      }
    },
    [onAuthChanged, onShowToast, refreshEntitlement]
  );

  useEffect(() => {
    if (!upgradeModalOpen || !showInlineLogin || !loginInfo?.device_code) return;
    const code = loginInfo.device_code;
    const expiresAt = loginInfo.expires_at;
    const checkAndPoll = () => {
      if (expiresAt > 0 && Date.now() >= expiresAt) {
        setLoginInfo(null);
        setFeedback({
          ok: false,
          text: 'Mã đăng nhập đã hết hạn. Vui lòng bấm lấy mã mới.',
        });
        return;
      }
      void pollInlineLoginOnce(code, false);
    };
    const timer = window.setInterval(checkAndPoll, loginInfo.interval * 1000);
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        checkAndPoll();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [upgradeModalOpen, showInlineLogin, loginInfo, pollInlineLoginOnce]);

  // Poll pending order every 3s until PAID or EXPIRED
  useEffect(() => {
    if (!upgradeModalOpen || !order || order.status !== 'PENDING') return;
    let active = true;
    const timer = window.setInterval(() => {
      fetchBillingOrderStatus(order.orderCode)
        .then((updated) => {
          if (!active) return;
          setOrder(updated);
          if (updated.status === 'PAID') {
            if (updated.entitlement) {
              applyEntitlement(updated.entitlement);
            }
            setFeedback({
              ok: true,
              text: `Thanh toán thành công! Key đã kích hoạt: ${updated.issuedKey ?? ''}`,
            });
            onShowToast('Đã nâng cấp BinMusic Pro thành công!');
          }
        })
        .catch(() => {});
    }, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [upgradeModalOpen, order, applyEntitlement, onShowToast]);

  if (!upgradeModalOpen) return null;

  const monthlyPrice = entitlement.pricing?.monthly?.amount ?? 29000;
  const yearlyPrice = entitlement.pricing?.yearly?.amount ?? 249000;
  const currency = entitlement.pricing?.monthly?.currency ?? 'VND';
  const accountDisplay = youtubeAccountEmail || youtubeAccountName || entitlement.userEmail || null;

  const handleCreateOrder = async () => {
    if (!isYoutubeLoggedIn) {
      await startInlineLogin();
      return;
    }
    setCreatingOrder(true);
    setFeedback(null);
    try {
      const created = await createBillingOrder(selectedPlan);
      setOrder(created);
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Không thể tạo đơn thanh toán.',
      });
    } finally {
      setCreatingOrder(false);
    }
  };

  const handleActivateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = keyInput.trim().toUpperCase();
    if (!trimmed) return;
    setActivatingKey(true);
    setFeedback(null);
    try {
      const res = await activateLicenseKey(trimmed);
      applyEntitlement(res.entitlement);
      setKeyInput('');
      setFeedback({
        ok: true,
        text: `Kích hoạt thành công mã ${res.code}!`,
      });
      onShowToast('Đã kích hoạt BinMusic Pro!');
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Mã License Key không hợp lệ.',
      });
    } finally {
      setActivatingKey(false);
    }
  };

  const copyText = (value: string, label: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    onShowToast(`Đã sao chép ${label}`);
  };

  return (
    <div className="sheet-backdrop" onClick={closeUpgradeModal}>
      <div className="sheet-panel sheet-tall upgrade-modal" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />
        <div className="sheet-header">
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Crown size={18} className="accent-text" />
            <h3>BinMusic Pro</h3>
          </div>
          <button type="button" className="icon-hit-btn-sm" onClick={closeUpgradeModal} aria-label="Đóng">
            <X size={18} />
          </button>
        </div>

        <div className="sheet-body">
          {upgradeReason && (
            <div className="upgrade-reason-banner">
              <Sparkles size={15} className="accent-text shrink-0" />
              <span>{upgradeReason}</span>
            </div>
          )}

          {/* Plan Status Summary */}
          <div className="upgrade-device-strip">
            <div>
              <div className="upgrade-status-title">
                {isPro
                  ? entitlement.plan === 'PRO_YEARLY'
                    ? 'BinMusic Pro (Gói Năm)'
                    : 'BinMusic Pro (Gói Tháng)'
                  : 'BinMusic Free'}
              </div>
              {isPro ? (
                entitlement.expiresAt && (
                  <div className="upgrade-device-id">
                    Hạn sử dụng:{' '}
                    {new Date(entitlement.expiresAt * 1000).toLocaleDateString('vi-VN')}
                  </div>
                )
              ) : (
                <div className="upgrade-device-id">
                  Miễn phí lâu dài · Có quảng cáo âm thanh
                </div>
              )}
            </div>
          </div>

          {/* Pro Benefits */}
          <div className="upgrade-benefits">
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>Nghe nhạc không quảng cáo</strong> — liền mạch không gián đoạn
              </span>
            </div>
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>AutoMix</strong> · Thời lượng chuyển bài 4–25 giây
              </span>
            </div>
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>Chất lượng âm thanh tối đa</strong> &amp; <strong>hàng chờ không giới hạn</strong> (Free 128k · 25 bài)
              </span>
            </div>
          </div>

          {/* Inline Google Login Step (when user taps Login to purchase) */}
          {showInlineLogin && !isYoutubeLoggedIn ? (
            <div className="upgrade-order-box">
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                Đăng nhập Google để tiếp tục thanh toán
              </div>
              <div className="row-sub-text" style={{ lineHeight: 1.45 }}>
                Sao chép mã bên dưới và xác nhận tại trang đăng nhập chính thức của Google:
              </div>
              {loginLoading ? (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '14px 0' }}>
                  <Loader2 size={22} className="spin accent-text" />
                </div>
              ) : loginInfo ? (
                <>
                  <div
                    style={{
                      textAlign: 'center',
                      padding: '12px 10px',
                      borderRadius: 12,
                      background: 'rgba(255,255,255,0.06)',
                      border: '1px solid var(--hairline)',
                    }}
                  >
                    <div
                      style={{
                        fontSize: 22,
                        fontWeight: 800,
                        letterSpacing: 3,
                        color: 'var(--accent)',
                      }}
                    >
                      {loginInfo.user_code}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pill-accent"
                    style={{ width: '100%' }}
                    onClick={() => {
                      copyText(loginInfo.user_code, 'mã đăng nhập');
                      window.open(loginInfo.verification_url, '_blank', 'noopener,noreferrer');
                    }}
                  >
                    <Copy size={14} />
                    <span>Sao chép mã &amp; Mở Google Đăng nhập</span>
                    <ExternalLink size={14} />
                  </button>
                  <button
                    type="button"
                    className="pill-secondary"
                    style={{ width: '100%' }}
                    disabled={loginPolling}
                    onClick={() => void pollInlineLoginOnce(loginInfo.device_code, true)}
                  >
                    {loginPolling ? 'Đang kiểm tra...' : 'Tôi đã xác nhận trên Google'}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="text-btn"
                style={{ color: 'var(--text-secondary)', alignSelf: 'center' }}
                onClick={() => setShowInlineLogin(false)}
              >
                Quay lại
              </button>
            </div>
          ) : !order ? (
            <>
              <div className="upgrade-plan-grid">
                <button
                  type="button"
                  className={`upgrade-plan-card ${selectedPlan === 'MONTHLY' ? 'is-selected' : ''}`}
                  onClick={() => setSelectedPlan('MONTHLY')}
                >
                  <div className="upgrade-plan-name">Gói Tháng</div>
                  <div className="upgrade-plan-price">{formatVnd(monthlyPrice, currency)}</div>
                  <div className="upgrade-plan-sub">30 ngày · 1 thiết bị</div>
                </button>

                <button
                  type="button"
                  className={`upgrade-plan-card ${selectedPlan === 'YEARLY' ? 'is-selected' : ''}`}
                  onClick={() => setSelectedPlan('YEARLY')}
                >
                  <span className="upgrade-plan-badge">Tiết kiệm</span>
                  <div className="upgrade-plan-name">Gói Năm</div>
                  <div className="upgrade-plan-price">{formatVnd(yearlyPrice, currency)}</div>
                  <div className="upgrade-plan-sub">365 ngày · 1 thiết bị</div>
                </button>
              </div>

              {isYoutubeLoggedIn ? (
                <div className="upgrade-account-note">
                  <ShieldCheck size={14} className="accent-text shrink-0" />
                  <span>
                    Tài khoản nhận gói: <strong>{accountDisplay || 'Google Account'}</strong>
                  </span>
                </div>
              ) : (
                <div className="upgrade-login-notice">
                  Vui lòng đăng nhập để bảo vệ gói Pro và dễ dàng khôi phục khi đổi thiết bị.
                </div>
              )}

              <button
                type="button"
                className="pill-accent"
                style={{ width: '100%', padding: '12px 16px', fontSize: 14 }}
                disabled={creatingOrder}
                onClick={handleCreateOrder}
              >
                {!isYoutubeLoggedIn ? (
                  <>
                    <LogIn size={16} /> Đăng nhập để tiếp tục thanh toán
                  </>
                ) : creatingOrder ? (
                  <>
                    <Loader2 size={16} className="spin" /> Đang tạo mã thanh toán...
                  </>
                ) : (
                  <>
                    Thanh toán ngay —{' '}
                    {selectedPlan === 'YEARLY'
                      ? formatVnd(yearlyPrice, currency)
                      : formatVnd(monthlyPrice, currency)}
                  </>
                )}
              </button>
            </>
          ) : (
            <div className="upgrade-order-box">
              {order.status === 'PAID' ? (
                <div className="upgrade-paid-box">
                  <CheckCircle2 size={28} className="accent-text" />
                  <div style={{ fontWeight: 700, fontSize: 15 }}>Đã kích hoạt Pro thành công!</div>
                  {order.issuedKey && (
                    <button
                      type="button"
                      className="upgrade-key-chip"
                      onClick={() => copyText(order.issuedKey!, 'License Key')}
                    >
                      <code>{order.issuedKey}</code>
                      <Copy size={14} />
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="upgrade-order-head">
                    <span>Mã đơn: <strong>{order.orderCode}</strong></span>
                    <span className="inline-status">
                      <Loader2 size={13} className="spin accent-text" /> Chờ xác nhận...
                    </span>
                  </div>

                  {order.payment.qrUrl && (
                    <div className="upgrade-qr-wrap">
                      <img src={order.payment.qrUrl} alt="QR Thanh toán" className="upgrade-qr-img" />
                    </div>
                  )}

                  <div className="upgrade-bank-rows">
                    <div>Ngân hàng: <strong>{order.payment.bankCode}</strong></div>
                    <div>Số TK: <strong>{order.payment.accountNo}</strong> ({order.payment.accountName})</div>
                    <div>Số tiền: <strong>{formatVnd(order.amount, order.currency)}</strong></div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span>Nội dung CK: <strong className="accent-text">{order.payment.transferContent}</strong></span>
                      <button
                        type="button"
                        className="pill-secondary"
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        onClick={() => copyText(order.payment.transferContent, 'nội dung chuyển khoản')}
                      >
                        Copy
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="text-btn"
                    style={{ color: 'var(--text-secondary)', alignSelf: 'center' }}
                    onClick={() => setOrder(null)}
                  >
                    Chọn gói khác
                  </button>
                </>
              )}
            </div>
          )}

          {/* Manual License Key Activation */}
          <form className="upgrade-key-form" onSubmit={handleActivateKey}>
            <div className="upgrade-key-label">
              <KeyRound size={14} className="accent-text" />
              <span>Đã có License Key? Nhập để kích hoạt ngay</span>
            </div>
            <div className="upgrade-key-row">
              <input
                type="text"
                className="text-input"
                placeholder="BINM-XXXX-XXXX-XXXX"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value.toUpperCase())}
                autoCapitalize="characters"
                spellCheck={false}
              />
              <button
                type="submit"
                className="pill-accent"
                disabled={activatingKey || !keyInput.trim()}
              >
                {activatingKey ? <Loader2 size={15} className="spin" /> : 'Kích hoạt'}
              </button>
            </div>
          </form>

          {feedback && (
            <div className={`upgrade-feedback ${feedback.ok ? 'is-ok' : 'is-err'}`}>
              {feedback.text}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
