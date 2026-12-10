import React, { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Copy,
  Crown,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Users,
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
  { value: 'GIFT_FREE_30D', label: 'Tặng VIP 30 ngày (GIFT_FREE_30D)' },
  { value: 'GIFT_FREE_365D', label: 'Tặng VIP 1 năm (GIFT_FREE_365D)' },
  { value: 'GIFT_LIFETIME', label: 'VIP Vĩnh viễn (GIFT_LIFETIME)' },
  { value: 'MONTHLY_30D', label: 'Pro Tháng 30 ngày (MONTHLY_30D)' },
  { value: 'YEARLY_365D', label: 'Pro Năm 365 ngày (YEARLY_365D)' },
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

export const AdminPage: React.FC = () => {
  const [token, setToken] = useState<string>(
    () => sessionStorage.getItem(ADMIN_TOKEN_SESSION_KEY) ?? ''
  );
  const [tokenInput, setTokenInput] = useState('');
  const [authed, setAuthed] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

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
  const [planType, setPlanType] = useState<LicensePlanType>('GIFT_FREE_30D');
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
        const [st, devs, kList] = await Promise.all([
          adminFetchStats(activeToken),
          adminFetchDevices(activeToken, devQ),
          adminFetchKeys(activeToken, kQ, kSt),
        ]);
        setStats(st);
        setDevices(devs);
        setKeys(kList);
        setAuthed(true);
        sessionStorage.setItem(ADMIN_TOKEN_SESSION_KEY, activeToken.trim());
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

  // Auto-refresh Admin dashboard every 5 seconds while tab is open and Live mode is ON
  useEffect(() => {
    if (!authed || !livePolling || !token) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadAll(token, deviceQuery, keyQuery, keyStatusFilter, true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [authed, livePolling, token, deviceQuery, keyQuery, keyStatusFilter, loadAll]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tokenInput.trim();
    if (!cleaned) return;
    setToken(cleaned);
    await loadAll(cleaned, '', '', '');
  };

  const handleLogout = () => {
    sessionStorage.removeItem(ADMIN_TOKEN_SESSION_KEY);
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
      plan?: 'FREE' | 'PRO_MONTHLY' | 'PRO_YEARLY' | 'VIP_FREE';
      extend_days?: number;
      is_blocked?: boolean;
      set_lifetime?: boolean;
    },
    successMsg: string
  ) => {
    try {
      const updated = await adminUpdateDevice(token, deviceId, payload);
      setDevices((prev) => prev.map((d) => (d.deviceId === deviceId ? updated : d)));
      const st = await adminFetchStats(token);
      setStats(st);
      showToast(successMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Cập nhật thiết bị thất bại');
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

      {/* 1. Quick Stats */}
      {stats && (
        <section className="admin-stats-grid">
          <div className="admin-stat-card admin-stat-online">
            <div className="admin-stat-label">
              <span className="live-dot is-online live-dot-pulse" /> Đang Online
            </div>
            <div className="admin-stat-val accent-text">
              {stats.onlineNow ?? stats.online_now ?? 0}
            </div>
          </div>
          <div className="admin-stat-card">
            <div className="admin-stat-label"><Users size={14} /> Tổng thiết bị</div>
            <div className="admin-stat-val">{stats.totalDevices}</div>
          </div>
          <div className="admin-stat-card">
            <div className="admin-stat-label"><Smartphone size={14} /> Hoạt động 24h</div>
            <div className="admin-stat-val">{stats.activeDevices24h}</div>
          </div>
          <div className="admin-stat-card">
            <div className="admin-stat-label"><Crown size={14} /> Đang Pro / VIP</div>
            <div className="admin-stat-val accent-text">{stats.proDevices}</div>
          </div>
          <div className="admin-stat-card">
            <div className="admin-stat-label"><KeyRound size={14} /> License Key (Active / Tổng)</div>
            <div className="admin-stat-val">
              {stats.activeKeys} / {stats.totalKeys}
            </div>
          </div>
        </section>
      )}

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
                      {online && playing && playingTrack && (
                        <div className="admin-now-playing" title={playingTrack}>
                          ♫ Đang nghe: {playingTrack}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`admin-badge ${dev.isPro ? 'is-pro' : dev.isTrial ? 'is-trial' : ''}`}>
                        {dev.isBlocked
                          ? 'BỊ KHÓA'
                          : dev.isPro
                            ? dev.isLifetime
                              ? `${dev.plan} · Vĩnh viễn`
                              : dev.plan
                            : dev.isTrial
                              ? `TRIAL (${dev.trialDaysLeft}d)`
                              : 'FREE'}
                      </span>
                      <div className="admin-sub">
                        {dev.isPro && !dev.isLifetime ? `Hết hạn: ${formatDate(dev.expiresAt)}` : ''}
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
                              { extend_days: 30 },
                              'Đã cộng +30 ngày VIP'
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
                              { extend_days: 365 },
                              'Đã cộng +365 ngày VIP'
                            )
                          }
                        >
                          +1 năm
                        </button>
                        <button
                          type="button"
                          className="admin-mini-btn is-accent"
                          onClick={() =>
                            void handleUpdateDevice(
                              dev.deviceId,
                              { plan: 'VIP_FREE', set_lifetime: true },
                              'Đã bật VIP Vĩnh viễn'
                            )
                          }
                        >
                          Vĩnh viễn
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
                        {dev.isPro && (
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
                      <div className="admin-sub">
                        {k.durationDays === null
                          ? 'Vĩnh viễn'
                          : k.expiresAt
                            ? `Hết hạn: ${formatDate(k.expiresAt)}`
                            : `${k.durationDays} ngày từ lúc kích hoạt`}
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

      {toast && <div className="toast-pill">{toast}</div>}
    </div>
  );
};
