import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import {
  adminCreateKeys,
  adminFetchDevices,
  adminFetchKeys,
  adminFetchStats,
  adminRevokeKey,
  adminUpdateDevice,
} from '../services/api';
import {
  AdminDeviceRecord,
  AdminLicenseKey,
  AdminStats,
  LicensePlanType,
} from '../types/music';

const ADMIN_TOKEN_SESSION_KEY = 'binmusic_admin_token_v1';

const PLAN_OPTIONS: Array<{ value: LicensePlanType; label: string }> = [
  { value: 'MONTHLY_30D', label: 'Pro 1 tháng (30 ngày)' },
  { value: 'YEARLY_365D', label: 'Pro 1 năm (365 ngày)' },
];

function formatDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  try {
    return new Date(ts * 1000).toLocaleString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function formatVnd(amount: number): string {
  return `${Math.max(0, Math.round(amount || 0)).toLocaleString('vi-VN')}đ`;
}

export const AdminPage: React.FC = () => {
  const [token, setToken] = useState<string>(() => {
    try {
      return sessionStorage.getItem(ADMIN_TOKEN_SESSION_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [tokenInput, setTokenInput] = useState('');
  const [authed, setAuthed] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [apiLatencyMs, setApiLatencyMs] = useState<number>(0);
  const [clockText, setClockText] = useState<string>(() =>
    new Date().toLocaleTimeString('vi-VN', { hour12: false })
  );

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [devices, setDevices] = useState<AdminDeviceRecord[]>([]);
  const [keys, setKeys] = useState<AdminLicenseKey[]>([]);

  const [deviceQuery, setDeviceQuery] = useState('');
  const [deviceOnlineFilter, setDeviceOnlineFilter] = useState<'all' | 'online'>('all');
  const [livePolling, setLivePolling] = useState(true);
  const [keyQuery, setKeyQuery] = useState('');
  const [keyStatusFilter, setKeyStatusFilter] = useState('');
  const [activeTab, setActiveTab] = useState<'devices' | 'keys'>('devices');

  // Create key form state
  const [planType, setPlanType] = useState<LicensePlanType>('MONTHLY_30D');
  const [quantity, setQuantity] = useState(1);
  const [maxDevices, setMaxDevices] = useState(1);
  const [note, setNote] = useState('');
  const [assignedDeviceId, setAssignedDeviceId] = useState('');
  const [autoActivate, setAutoActivate] = useState(true);
  const [creatingKeys, setCreatingKeys] = useState(false);
  const [justCreatedKeys, setJustCreatedKeys] = useState<AdminLicenseKey[]>([]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2400);
  }, []);

  const loadAll = useCallback(
    async (
      activeToken: string,
      devQ = deviceQuery,
      kQ = keyQuery,
      kSt = keyStatusFilter,
      silent = false
    ) => {
      if (!activeToken.trim()) return;
      if (!silent) {
        setLoading(true);
        setAuthError(null);
      }
      try {
        const t0 = performance.now();
        const [st, devs, kList] = await Promise.all([
          adminFetchStats(activeToken),
          adminFetchDevices(activeToken, devQ),
          adminFetchKeys(activeToken, kQ, kSt),
        ]);
        setApiLatencyMs(Math.max(1, Math.round(performance.now() - t0)));
        setStats(st);
        setDevices(devs);
        setKeys(kList);
        setAuthed(true);
        try {
          sessionStorage.setItem(ADMIN_TOKEN_SESSION_KEY, activeToken.trim());
        } catch {
          // ignore storage errors in Private Mode
        }
      } catch (err) {
        if (!silent) {
          setAuthed(false);
          setAuthError(err instanceof Error ? err.message : 'Xác thực Admin thất bại.');
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [deviceQuery, keyQuery, keyStatusFilter]
  );

  useEffect(() => {
    if (token) {
      void loadAll(token, '', '', '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-refresh Admin dashboard every 5 seconds while tab is visible and Live mode is ON
  useEffect(() => {
    if (!authed || !livePolling || !token) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadAll(token, deviceQuery, keyQuery, keyStatusFilter, true);
    }, 5000);
    const onVisible = () => {
      if (!document.hidden) {
        void loadAll(token, deviceQuery, keyQuery, keyStatusFilter, true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authed, livePolling, token, deviceQuery, keyQuery, keyStatusFilter, loadAll]);

  // Real-time footer clock (HH:mm:ss), paused when tab hidden
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setClockText(new Date().toLocaleTimeString('vi-VN', { hour12: false }));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tokenInput.trim();
    if (!cleaned) return;
    setToken(cleaned);
    await loadAll(cleaned, '', '', '');
  };

  const handleLogout = () => {
    try {
      sessionStorage.removeItem(ADMIN_TOKEN_SESSION_KEY);
    } catch {
      // ignore storage errors in Private Mode
    }
    setToken('');
    setTokenInput('');
    setAuthed(false);
    setStats(null);
    setDevices([]);
    setKeys([]);
  };

  const handleUpdateDevice = async (
    deviceId: string,
    payload: {
      plan?: 'FREE' | 'PRO_MONTHLY' | 'PRO_YEARLY';
      extend_days?: number;
      is_blocked?: boolean;
      device_name?: string;
    },
    successMsg: string
  ) => {
    try {
      const updated = await adminUpdateDevice(token, deviceId, payload);
      setDevices((prev) => prev.map((d) => (d.deviceId === deviceId ? updated : d)));
      const [st, refreshedDevices] = await Promise.all([
        adminFetchStats(token),
        adminFetchDevices(token, deviceQuery),
      ]);
      setStats(st);
      setDevices(refreshedDevices);
      showToast(successMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Cập nhật thiết bị thất bại');
    }
  };

  const handleRenameDevice = (device: AdminDeviceRecord) => {
    const name = window.prompt('Tên thiết bị (để trống để dùng tên tự động)', device.customDeviceName ?? '');
    if (name !== null) {
      void handleUpdateDevice(device.deviceId, { device_name: name.trim().slice(0, 120) }, 'Đã lưu tên thiết bị');
    }
  };

  const handleCreateKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingKeys(true);
    try {
      const created = await adminCreateKeys(token, {
        plan_type: planType,
        quantity: assignedDeviceId.trim() ? 1 : quantity,
        max_devices: maxDevices,
        note: note.trim(),
        assigned_device_id: assignedDeviceId.trim() || null,
        auto_activate: Boolean(assignedDeviceId.trim() && autoActivate),
      });
      setJustCreatedKeys(created);
      setNote('');
      setAssignedDeviceId('');
      await loadAll(token);
      showToast(`Đã tạo thành công ${created.length} License Key!`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Tạo License Key thất bại');
    } finally {
      setCreatingKeys(false);
    }
  };

  const handleRevokeKey = async (code: string) => {
    try {
      const updated = await adminRevokeKey(token, code);
      setKeys((prev) => prev.map((k) => (k.code === code ? updated : k)));
      await loadAll(token);
      showToast(`Đã thu hồi key ${code}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Thu hồi key thất bại');
    }
  };

  const copyText = (val: string, label = 'mã') => {
    navigator.clipboard?.writeText(val).catch(() => {});
    showToast(`Đã sao chép ${label}`);
  };

  if (!authed) {
    return (
      <div className="admin-login-shell">
        <div className="admin-login-card">
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <ShieldCheck size={24} className="accent-text" />
            <h1 style={{ margin: 0, fontSize: 22 }}>BinMusic Admin</h1>
          </div>
          <p className="row-sub-text" style={{ marginBottom: 16 }}>
            Nhập <code>ADMIN_ACCESS_TOKEN</code> cấu hình trên máy chủ Mac mini để quản lý thiết bị và License Key.
          </p>
          <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <input
              type="password"
              className="text-input"
              placeholder="Nhập ADMIN_ACCESS_TOKEN..."
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              autoFocus
            />
            {authError && <div className="danger-text" style={{ fontSize: 12.5 }}>{authError}</div>}
            <button type="submit" className="pill-accent" disabled={loading || !tokenInput.trim()}>
              {loading ? <Loader2 size={16} className="spin" /> : <Lock size={15} />}
              <span>{loading ? 'Đang xác thực...' : 'Đăng nhập Admin'}</span>
            </button>
            <a href="/" className="text-btn" style={{ textAlign: 'center', color: 'var(--text-secondary)' }}>
              ← Quay lại BinMusic
            </a>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-page">
      <header className="admin-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ShieldCheck size={22} className="accent-text" />
          <div>
            <h1 style={{ margin: 0, fontSize: 19 }}>BinMusic Admin</h1>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              Quản lý thiết bị theo Device ID &amp; cấp License Key
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`pill-secondary admin-live-toggle ${livePolling ? 'is-on' : ''}`}
            onClick={() => setLivePolling((v) => !v)}
            title="Tự động cập nhật mỗi 5 giây"
          >
            <span className={`live-dot ${livePolling ? 'is-online live-dot-pulse' : ''}`} />
            <span>Live: {livePolling ? 'Bật' : 'Tắt'}</span>
          </button>
          <button
            type="button"
            className="pill-secondary"
            onClick={() => void loadAll(token)}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} style={{ marginRight: 5, verticalAlign: 'middle' }} />
            Làm mới
          </button>
          <a href="/" className="pill-secondary" style={{ textDecoration: 'none' }}>
            Mở App
          </a>
          <button type="button" className="icon-hit-btn danger-text" onClick={handleLogout} title="Đăng xuất Admin">
            <LogOut size={18} />
          </button>
        </div>
      </header>

      {/* 1. Bento Operations Dashboard Grid (Geckoboard Dark Theme) */}
      {stats && (() => {
        const onlineNow = stats.onlineNow ?? stats.online_now ?? 0;
        const playingNow = stats.playingNow ?? stats.playing_now ?? 0;
        const playingList = stats.playingDevices ?? [];
        const totalDevices = stats.totalDevices || 0;
        const totalPlays = stats.totalPlays ?? stats.total_plays ?? 0;
        const retentionPct =
          stats.retentionPct ??
          (totalDevices > 0 ? Math.min(100, Math.round((stats.activeDevices24h / totalDevices) * 100)) : 0);
        const breakdown = stats.planBreakdown;
        const breakdownSnake = stats.plan_breakdown;
        const freeCount =
          breakdown?.free ?? breakdownSnake?.free ?? Math.max(0, totalDevices - stats.proDevices);
        const proMonthlyCount =
          breakdown?.proMonthly ?? breakdownSnake?.pro_monthly ?? 0;
        const proYearlyCount =
          breakdown?.proYearly ?? breakdownSnake?.pro_yearly ?? 0;
        const breakdownRows = [
          { label: 'Free', count: freeCount },
          { label: 'Pro 1 tháng', count: proMonthlyCount },
          { label: 'Pro 1 năm', count: proYearlyCount },
        ];
        const maxBreakdown = Math.max(1, ...breakdownRows.map((r) => r.count));
        const alertCount =
          (stats.blocked_count ?? stats.blockedDevices ?? 0) +
          (stats.expiringSoonCount ?? stats.expiring_soon_count ?? 0);
        const totalRevenue = stats.totalRevenue ?? stats.total_revenue_vnd ?? 0;
        const series = stats.dailySeries ?? stats.daily_series ?? [];
        const hasRevenueData = series.some((pt) => pt.revenue > 0);
        const maxSeriesVal = Math.max(
          1,
          ...series.map((pt) => (hasRevenueData ? pt.revenue : pt.devices))
        );
        const uptimeSec = stats.serverUptimeSeconds ?? stats.server_uptime_seconds ?? 0;

        return (
          <section className="bento-grid">
            {/* Col 1 Top: Đang Online + Coral Alert Sub-tile */}
            <div className="bento-card bento-col1-top">
              <div className="bento-head">
                <span className="bento-title">Đang Online</span>
                <span className="live-dot is-online live-dot-pulse" />
              </div>
              <div className="bento-hero-num">{onlineNow}</div>
              <div className="bento-alert-sub">
                <div>
                  <div className="bento-alert-num">{alertCount}</div>
                  <div className="bento-sub-label">Bị khóa / Sắp hết hạn (7d)</div>
                </div>
                <AlertCircle size={18} className="bento-alert-icon" />
              </div>
            </div>

            {/* Col 2 Top: Đang nghe Live */}
            <div className="bento-card bento-col2-top">
              <div className="bento-head">
                <span className="bento-title">Đang nghe Live</span>
                <span className="bento-cyan-pill">{playingNow} luồng</span>
              </div>
              <div className="bento-hero-num" style={{ color: '#00c2f3' }}>
                {playingNow}
              </div>
              <div className="bento-live-list">
                {playingList.length > 0 ? (
                  playingList.slice(0, 4).map((item) => (
                    <div key={item.deviceId} className="bento-live-row" title={`${item.deviceModel}: ${item.currentTrack}`}>
                      <span className="bento-live-dev">{item.deviceModel}:</span>{' '}
                      <span className="bento-live-track">{item.currentTrack}</span>
                    </div>
                  ))
                ) : (
                  <div className="bento-sub-label">Chưa có thiết bị nào đang phát nhạc</div>
                )}
              </div>
            </div>

            {/* Col 3 Top: Phân bổ Thiết bị / Gói */}
            <div className="bento-card bento-col3-top">
              <div className="bento-head">
                <span className="bento-title">Phân bổ Thiết bị / Gói</span>
              </div>
              <div className="bento-hero-num">{totalDevices}</div>
              <div className="bento-bars-list">
                {breakdownRows.map((row) => {
                  const pct = Math.max(row.count > 0 ? 8 : 0, Math.round((row.count / maxBreakdown) * 100));
                  return (
                    <div key={row.label} className="bento-bar-row">
                      <div className="bento-bar-meta">
                        <span>{row.label}</span>
                        <strong>{row.count}</strong>
                      </div>
                      <div className="bento-bar-track">
                        <div className="bento-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Col 4 Top: Trạng thái Hệ thống */}
            <div className="bento-card bento-col4-top">
              <div className="bento-head">
                <span className="bento-title">Trạng thái Hệ thống</span>
              </div>
              <div className="bento-health-body">
                <div className="bento-health-left">
                  <div className="bento-up-badge">▲ Up</div>
                  <div className="bento-kv">
                    <span>Uptime</span>
                    <strong>{formatUptime(uptimeSec)}</strong>
                  </div>
                  <div className="bento-kv">
                    <span>Response time</span>
                    <strong>{apiLatencyMs > 0 ? `${apiLatencyMs} ms` : '—'}</strong>
                  </div>
                </div>
                <div className="bento-health-right">
                  <div className="bento-service-pill">
                    <span className="bento-service-bar" />
                    <span>API</span>
                  </div>
                  <div className="bento-service-pill">
                    <span className="bento-service-bar" />
                    <span>SQLite</span>
                  </div>
                  <div className="bento-service-pill">
                    <span className="bento-service-bar" />
                    <span>Audio Cache</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Col 1 Bottom: Hoạt động 24h */}
            <div className="bento-card bento-col1-bot">
              <div className="bento-head">
                <span className="bento-title">Hoạt động 24h</span>
              </div>
              <div className="bento-dual-metrics">
                <div>
                  <div className="bento-hero-num">{totalPlays.toLocaleString('vi-VN')}</div>
                  <div className="bento-sub-label">Tổng lượt phát</div>
                </div>
                <div>
                  <div className="bento-hero-num" style={{ color: '#00c2f3' }}>
                    {retentionPct}%
                  </div>
                  <div className="bento-sub-label">Hoạt động / 24h</div>
                </div>
              </div>
            </div>

            {/* Col 2 Bottom: Đang dùng Pro (Emerald Border + Check) */}
            <div className="bento-card bento-col2-bot bento-pro-card">
              <div className="bento-head">
                <span className="bento-title">Đang dùng Pro</span>
              </div>
              <div className="bento-hero-num" style={{ color: '#22c55e' }}>
                {stats.proDevices}
              </div>
              <div className="bento-sub-label">
                Key hoạt động: {stats.activeKeys} / {stats.totalKeys}
              </div>
              <CheckCircle2 size={22} className="bento-pro-check" />
            </div>

            {/* Col 3 + Col 4 Bottom (span 2): Doanh thu & Biểu đồ 12 ngày */}
            <div className="bento-card bento-wide-card">
              <div className="bento-wide-left">
                <div className="bento-title">Doanh thu &amp; Lượt hoạt động</div>
                <div className="bento-hero-num" style={{ fontSize: 28, marginTop: 6 }}>
                  {formatVnd(totalRevenue)}
                </div>
                <div className="bento-sub-label" style={{ marginBottom: 10 }}>
                  {stats.paidOrders} đơn đã thanh toán · {hasRevenueData ? 'Biểu đồ doanh thu 12 ngày' : 'Biểu đồ thiết bị 12 ngày'}
                </div>
                <div className="bento-bar-track" style={{ height: 6 }}>
                  <div
                    className="bento-bar-fill"
                    style={{
                      width: `${Math.min(100, Math.max(12, totalDevices > 0 ? Math.round((stats.proDevices / totalDevices) * 100) : 12))}%`,
                    }}
                  />
                </div>
              </div>

              <div className="bento-chart-wrap">
                {series.map((pt) => {
                  const val = hasRevenueData ? pt.revenue : pt.devices;
                  const hPct = Math.max(val > 0 ? 12 : 4, Math.round((val / maxSeriesVal) * 100));
                  return (
                    <div
                      key={pt.date}
                      className="bento-chart-col"
                      title={`${pt.date}: ${hasRevenueData ? formatVnd(pt.revenue) : `${pt.devices} thiết bị`}`}
                    >
                      <div className="bento-chart-bar-area">
                        <div
                          className={`bento-chart-bar ${val > 0 ? 'has-val' : ''}`}
                          style={{ height: `${hPct}%` }}
                        />
                      </div>
                      <span className="bento-chart-label">{pt.date.slice(0, 5)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        );
      })()}

      {/* 2. Manual Key Creation Form */}
      <section className="admin-panel">
        <h2 className="admin-section-title">
          <Plus size={16} className="accent-text" /> Tạo &amp; Cấp License Key thủ công (Tặng người thân / bạn bè / khách)
        </h2>
        <form className="admin-key-form" onSubmit={handleCreateKeys}>
          <div className="admin-form-grid">
            <label className="admin-field">
              <span>Loại gói</span>
              <select
                className="text-input"
                value={planType}
                onChange={(e) => setPlanType(e.target.value as LicensePlanType)}
              >
                {PLAN_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="admin-field">
              <span>Số lượng key</span>
              <input
                type="number"
                min={1}
                max={50}
                className="text-input"
                value={assignedDeviceId.trim() ? 1 : quantity}
                disabled={Boolean(assignedDeviceId.trim())}
                onChange={(e) => setQuantity(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
              />
            </label>

            <label className="admin-field">
              <span>Số máy tối đa (max_devices)</span>
              <input
                type="number"
                min={1}
                max={20}
                className="text-input"
                value={maxDevices}
                onChange={(e) => setMaxDevices(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
              />
            </label>

            <label className="admin-field">
              <span>Ghi chú người nhận</span>
              <input
                type="text"
                className="text-input"
                placeholder="VD: Tặng anh Minh / Bạn bè"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>

            <label className="admin-field" style={{ gridColumn: 'span 2' }}>
              <span>Gán riêng cho Device ID (tùy chọn — để trống để tạo key rời gửi copy)</span>
              <input
                type="text"
                className="text-input"
                placeholder="Dán device_id vào đây nếu muốn gán thẳng..."
                value={assignedDeviceId}
                onChange={(e) => setAssignedDeviceId(e.target.value)}
              />
            </label>
          </div>

          <div className="admin-form-footer">
            {assignedDeviceId.trim() ? (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={autoActivate}
                  onChange={(e) => setAutoActivate(e.target.checked)}
                />
                <span>Kích hoạt ngay gói này cho thiết bị đích</span>
              </label>
            ) : (
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Key rời có thể copy gửi bạn bè tự nhập ở mục Nâng cấp Pro.
              </span>
            )}

            <button type="submit" className="pill-accent" disabled={creatingKeys}>
              {creatingKeys ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
              <span>{creatingKeys ? 'Đang tạo...' : 'Tạo License Key'}</span>
            </button>
          </div>
        </form>

        {justCreatedKeys.length > 0 && (
          <div className="admin-created-keys">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <strong className="accent-text">Key vừa tạo ({justCreatedKeys.length}):</strong>
              <button
                type="button"
                className="pill-secondary"
                style={{ padding: '5px 10px', fontSize: 12 }}
                onClick={() =>
                  copyText(
                    justCreatedKeys.map((k) => k.code).join('\n'),
                    `${justCreatedKeys.length} License Key`
                  )
                }
              >
                <Copy size={12} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                Copy tất cả
              </button>
            </div>
            <div className="admin-created-list">
              {justCreatedKeys.map((k) => (
                <button
                  key={k.code}
                  type="button"
                  className="upgrade-key-chip"
                  onClick={() => copyText(k.code, k.code)}
                >
                  <code>{k.code}</code>
                  <Copy size={13} />
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Tab Switcher: Devices vs Keys */}
      <div className="segmented-control" style={{ maxWidth: 380 }}>
        <button
          type="button"
          className={`segmented-btn ${activeTab === 'devices' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('devices')}
        >
          Thiết bị ({devices.length})
        </button>
        <button
          type="button"
          className={`segmented-btn ${activeTab === 'keys' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('keys')}
        >
          License Keys ({keys.length})
        </button>
      </div>

      {/* 3. Devices Management Table */}
      {activeTab === 'devices' && (
        <section className="admin-panel">
          <form
            className="admin-search-row"
            onSubmit={(e) => {
              e.preventDefault();
              void loadAll(token, deviceQuery, keyQuery, keyStatusFilter);
            }}
          >
            <div className="search-input-wrap">
              <Search size={16} className="muted-icon" />
              <input
                type="text"
                className="search-input"
                placeholder="Tìm theo dòng máy, device_id, key, hoặc ghi chú..."
                value={deviceQuery}
                onChange={(e) => setDeviceQuery(e.target.value)}
              />
            </div>
            <div className="admin-filter-pills">
              <button
                type="button"
                className={`admin-mini-btn ${deviceOnlineFilter === 'all' ? 'is-accent' : ''}`}
                onClick={() => setDeviceOnlineFilter('all')}
              >
                Tất cả
              </button>
              <button
                type="button"
                className={`admin-mini-btn ${deviceOnlineFilter === 'online' ? 'is-accent' : ''}`}
                onClick={() => setDeviceOnlineFilter('online')}
              >
                <span className="live-dot is-online" /> Đang Online
              </button>
            </div>
            <button type="submit" className="pill-accent">
              Tìm
            </button>
          </form>

          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Thiết bị / Device ID</th>
                  <th>Gói / Hạn dùng</th>
                  <th>Lần cuối / Lượt phát</th>
                  <th>Key đang dùng</th>
                  <th>Thao tác nhanh</th>
                </tr>
              </thead>
              <tbody>
                {devices
                  .filter((d) =>
                    deviceOnlineFilter === 'online' ? Boolean(d.isOnline ?? d.is_online) : true
                  )
                  .map((dev) => {
                    const online = Boolean(dev.isOnline ?? dev.is_online);
                    const playing = Boolean(dev.isPlaying ?? dev.is_playing);
                    const playingTrack = dev.currentTrack ?? dev.current_track ?? null;
                    const modelLabel = dev.deviceModel || dev.device_model || dev.platform;

                    return (
                  <tr key={dev.deviceId} className={dev.isBlocked ? 'is-blocked-row' : ''}>
                    <td>
                      <div className="admin-device-model-row">
                        <span
                          className={`live-dot ${online ? 'is-online live-dot-pulse' : ''}`}
                          title={online ? 'Đang Online' : 'Offline'}
                        />
                        <strong className="admin-device-model-name">{modelLabel}</strong>
                        <button type="button" className="icon-hit-btn-sm" aria-label={`Đổi tên ${modelLabel}`}
                          onClick={() => handleRenameDevice(dev)}>
                          <Pencil size={14} />
                        </button>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                        <code className="admin-mono admin-sub">{dev.deviceId.slice(0, 14)}...</code>
                        <button
                          type="button"
                          className="icon-hit-btn-sm"
                          style={{ width: 22, height: 22 }}
                          onClick={() => copyText(dev.deviceId, 'Device ID')}
                          title="Copy Device ID"
                        >
                          <Copy size={12} />
                        </button>
                      </div>
                      {(dev.userEmail || dev.user_email) && (
                        <div className="admin-sub" style={{ color: '#00c2f3' }}>
                          {dev.userEmail || dev.user_email}
                        </div>
                      )}
                      {online && playing && playingTrack && (
                        <div className="admin-now-playing" title={playingTrack}>
                          ♫ Đang nghe: {playingTrack}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`admin-badge ${dev.isPro ? 'is-pro' : dev.isBlocked ? 'is-danger' : ''}`}>
                        {dev.isBlocked
                          ? 'BỊ KHÓA'
                          : dev.isPro
                            ? dev.plan === 'PRO_YEARLY'
                              ? 'Pro 1 năm'
                              : 'Pro 1 tháng'
                            : 'FREE'}
                      </span>
                      <div className="admin-sub">
                        {dev.isPro && dev.expiresAt ? `Hết hạn: ${formatDate(dev.expiresAt)}` : ''}
                      </div>
                    </td>
                    <td>
                      <div>{formatDate(dev.lastSeenAt)}</div>
                      <div className="admin-sub">{dev.totalPlays} lượt phát</div>
                    </td>
                    <td>
                      {dev.activeLicenseKey ? (
                        <code className="admin-mono">{dev.activeLicenseKey}</code>
                      ) : (
                        <span className="admin-sub">—</span>
                      )}
                    </td>
                    <td>
                      <div className="admin-action-group">
                        <button
                          type="button"
                          className="admin-mini-btn"
                          onClick={() =>
                            void handleUpdateDevice(
                              dev.deviceId,
                              { plan: 'PRO_MONTHLY', extend_days: 30 },
                              'Đã cộng +30 ngày (Pro 1 tháng)'
                            )
                          }
                        >
                          +30d
                        </button>
                        <button
                          type="button"
                          className="admin-mini-btn"
                          onClick={() =>
                            void handleUpdateDevice(
                              dev.deviceId,
                              { plan: 'PRO_YEARLY', extend_days: 365 },
                              'Đã cộng +365 ngày (Pro 1 năm)'
                            )
                          }
                        >
                          +1 năm
                        </button>
                        <button
                          type="button"
                          className="admin-mini-btn"
                          onClick={() => {
                            setAssignedDeviceId(dev.deviceId);
                            setAutoActivate(true);
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                            showToast('Đã điền Device ID vào form cấp Key ở trên');
                          }}
                        >
                          Gán Key
                        </button>
                        {(dev.isPro || dev.userEmail || dev.user_email) && (
                          <button
                            type="button"
                            className="admin-mini-btn"
                            onClick={() =>
                              void handleUpdateDevice(
                                dev.deviceId,
                                { plan: 'FREE' },
                                'Đã chuyển về gói FREE'
                              )
                            }
                          >
                            Về Free
                          </button>
                        )}
                        <button
                          type="button"
                          className={`admin-mini-btn ${dev.isBlocked ? 'is-accent' : 'is-danger'}`}
                          onClick={() =>
                            void handleUpdateDevice(
                              dev.deviceId,
                              { is_blocked: !dev.isBlocked },
                              dev.isBlocked ? 'Đã mở khóa thiết bị' : 'Đã khóa thiết bị'
                            )
                          }
                        >
                          {dev.isBlocked ? <CheckCircle2 size={12} /> : <Ban size={12} />}
                          <span>{dev.isBlocked ? 'Mở' : 'Khóa'}</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                    );
                  })}
                {devices.filter((d) =>
                  deviceOnlineFilter === 'online' ? Boolean(d.isOnline ?? d.is_online) : true
                ).length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: 'var(--text-secondary)' }}>
                      Chưa có thiết bị nào khớp bộ lọc.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 4. License Keys Table */}
      {activeTab === 'keys' && (
        <section className="admin-panel">
          <form
            className="admin-search-row"
            onSubmit={(e) => {
              e.preventDefault();
              void loadAll(token, deviceQuery, keyQuery, keyStatusFilter);
            }}
          >
            <div className="search-input-wrap">
              <Search size={16} className="muted-icon" />
              <input
                type="text"
                className="search-input"
                placeholder="Tìm theo mã key, ghi chú, hoặc device_id..."
                value={keyQuery}
                onChange={(e) => setKeyQuery(e.target.value)}
              />
            </div>
            <select
              className="text-input"
              style={{ width: 130 }}
              value={keyStatusFilter}
              onChange={(e) => {
                const next = e.target.value;
                setKeyStatusFilter(next);
                void loadAll(token, deviceQuery, keyQuery, next);
              }}
            >
              <option value="">Tất cả</option>
              <option value="ACTIVE">ACTIVE</option>
              <option value="REVOKED">REVOKED</option>
              <option value="EXPIRED">EXPIRED</option>
            </select>
            <button type="submit" className="pill-accent">
              Lọc
            </button>
          </form>

          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Mã Key</th>
                  <th>Gói / Nguồn</th>
                  <th>Thiết bị kích hoạt</th>
                  <th>Ghi chú / Hạn</th>
                  <th>Trạng thái / Thu hồi</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.code}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <code className="admin-mono">{k.code}</code>
                        <button
                          type="button"
                          className="icon-hit-btn-sm"
                          onClick={() => copyText(k.code, k.code)}
                          title="Copy Key"
                        >
                          <Copy size={13} />
                        </button>
                      </div>
                    </td>
                    <td>
                      <div>{k.planType}</div>
                      <div className="admin-sub">{k.createdBy}</div>
                    </td>
                    <td>
                      <div>
                        <strong>{k.activatedCount}</strong> / {k.maxDevices} máy
                      </div>
                      {k.assignedDeviceId && (
                        <div className="admin-sub">Gán: {k.assignedDeviceId.slice(0, 12)}...</div>
                      )}
                    </td>
                    <td>
                      <div>{k.note || '—'}</div>
                      {(k.userEmail || k.user_email) && (
                        <div className="admin-sub" style={{ color: '#00c2f3' }}>
                          {k.userEmail || k.user_email}
                        </div>
                      )}
                      <div className="admin-sub">
                        {k.expiresAt
                          ? `Hết hạn: ${formatDate(k.expiresAt)}`
                          : `${k.durationDays ?? 30} ngày từ lúc kích hoạt`}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`admin-badge ${
                            k.status === 'ACTIVE'
                              ? 'is-pro'
                              : k.status === 'REVOKED'
                                ? 'is-danger'
                                : ''
                          }`}
                        >
                          {k.status}
                        </span>
                        {k.status === 'ACTIVE' && (
                          <button
                            type="button"
                            className="admin-mini-btn is-danger"
                            onClick={() => void handleRevokeKey(k.code)}
                          >
                            Thu hồi
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {keys.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: 'var(--text-secondary)' }}>
                      Chưa có License Key nào.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <footer className="admin-footer-bar">
        <span>BinMusic Admin Dashboard</span>
        <span className="admin-footer-clock">{clockText}</span>
      </footer>

      {toast && <div className="toast-pill">{toast}</div>}
    </div>
  );
};
