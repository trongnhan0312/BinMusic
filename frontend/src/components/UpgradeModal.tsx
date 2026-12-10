import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  KeyRound,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import { useEntitlement } from '../context/EntitlementContext';
import {
  activateLicenseKey,
  createBillingOrder,
  fetchBillingOrderStatus,
} from '../services/api';
import { BillingOrder } from '../types/music';

interface UpgradeModalProps {
  onShowToast: (msg: string) => void;
}

function formatVnd(amount: number, currency = 'VND'): string {
  if (currency.toUpperCase() === 'VND') {
    return `${amount.toLocaleString('vi-VN')}đ`;
  }
  return `${amount.toLocaleString()} ${currency}`;
}

export const UpgradeModal: React.FC<UpgradeModalProps> = ({ onShowToast }) => {
  const {
    deviceId,
    entitlement,
    isPro,
    isTrial,
    trialDaysLeft,
    upgradeModalOpen,
    upgradeReason,
    closeUpgradeModal,
    applyEntitlement,
  } = useEntitlement();

  const [selectedPlan, setSelectedPlan] = useState<'MONTHLY' | 'YEARLY'>('YEARLY');
  const [order, setOrder] = useState<BillingOrder | null>(null);
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [activatingKey, setActivatingKey] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!upgradeModalOpen) {
      setFeedback(null);
      setOrder(null);
    }
  }, [upgradeModalOpen]);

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

  const handleCreateOrder = async () => {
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

          {/* Device Status Summary */}
          <div className="upgrade-device-strip">
            <div>
              <div className="upgrade-status-title">
                {isPro
                  ? entitlement.isLifetime
                    ? 'Đang dùng VIP Vĩnh viễn'
                    : `Đang dùng gói ${entitlement.plan}`
                  : isTrial
                    ? `Đang dùng thử Pro (còn ${trialDaysLeft} ngày)`
                    : 'Đang ở gói Miễn phí (Free)'}
              </div>
              <div className="upgrade-device-id">
                Device ID: <code>{deviceId.slice(0, 18)}...</code>
              </div>
            </div>
            <button
              type="button"
              className="pill-secondary"
              style={{ padding: '6px 10px', fontSize: 11.5 }}
              onClick={() => copyText(deviceId, 'Device ID')}
            >
              <Copy size={12} style={{ marginRight: 4, verticalAlign: 'middle' }} />
              Copy ID
            </button>
          </div>

          {/* Pro Benefits */}
          <div className="upgrade-benefits">
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>AutoMix DJ</strong> &amp; <strong>Đan xen 1–12 giây</strong> (Free tối đa 3s)
              </span>
            </div>
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>Chất lượng âm thanh tối đa</strong> &amp; tự động thích ứng (Free giới hạn 128k)
              </span>
            </div>
            <div className="upgrade-benefit-item">
              <Check size={15} className="accent-text shrink-0" />
              <span>
                <strong>Hàng chờ không giới hạn</strong> (Free giới hạn 25 bài) &amp; quản lý thiết bị
              </span>
            </div>
          </div>

          {/* Plan Selection or Active Payment Order */}
          {!order ? (
            <>
              <div className="upgrade-plan-grid">
                <button
                  type="button"
                  className={`upgrade-plan-card ${selectedPlan === 'MONTHLY' ? 'is-selected' : ''}`}
                  onClick={() => setSelectedPlan('MONTHLY')}
                >
                  <div className="upgrade-plan-name">Gói Tháng</div>
                  <div className="upgrade-plan-price">{formatVnd(monthlyPrice, currency)}</div>
                  <div className="upgrade-plan-sub">30 ngày · 2 thiết bị</div>
                </button>

                <button
                  type="button"
                  className={`upgrade-plan-card ${selectedPlan === 'YEARLY' ? 'is-selected' : ''}`}
                  onClick={() => setSelectedPlan('YEARLY')}
                >
                  <span className="upgrade-plan-badge">Tiết kiệm</span>
                  <div className="upgrade-plan-name">Gói Năm</div>
                  <div className="upgrade-plan-price">{formatVnd(yearlyPrice, currency)}</div>
                  <div className="upgrade-plan-sub">365 ngày · 2 thiết bị</div>
                </button>
              </div>

              <button
                type="button"
                className="pill-accent"
                style={{ width: '100%', padding: '12px 16px', fontSize: 14 }}
                disabled={creatingOrder}
                onClick={handleCreateOrder}
              >
                {creatingOrder ? (
                  <>
                    <Loader2 size={16} className="spin" /> Đang tạo mã thanh toán...
                  </>
                ) : (
                  <>Thanh toán ngay — {selectedPlan === 'YEARLY' ? formatVnd(yearlyPrice, currency) : formatVnd(monthlyPrice, currency)}</>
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
