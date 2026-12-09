import React, { useEffect, useRef, useState } from 'react';
import {
  Airplay,
  ArrowDownCircle,
  CheckCircle2,
  ChevronDown,
  Gauge,
  ListMusic,
  Loader2,
  Moon,
  Pause,
  Play,
  PlusCircle,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { useOffline } from '../context/OfflineContext';
import { usePlayer } from '../context/PlayerContext';
import { Track } from '../types/music';
import { formatTime, getThumbnailFallback } from '../utils/time';
import { LyricsPanel } from './LyricsPanel';

interface FullPlayerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenQueue: () => void;
  onAddToPlaylist: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

const SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0];

export const FullPlayerModal: React.FC<FullPlayerModalProps> = ({
  isOpen,
  onClose,
  onOpenQueue,
  onAddToPlaylist,
  onShowToast,
}) => {
  const {
    currentTrack,
    isPlaying,
    isLoading,
    isBuffering,
    currentTime,
    duration,
    isShuffle,
    repeatMode,
    playbackRate,
    audioQuality,
    sleepTimerRemaining,
    stopAfterCurrentTrack,
    sponsorBlockNotice,
    togglePlayPause,
    seek,
    nextTrack,
    previousTrack,
    toggleShuffle,
    cycleRepeatMode,
    setPlaybackRate,
    toggleAudioQuality,
    setSleepTimer,
    setSleepTimerEndOfTrack,
    cancelSleepTimer,
    showAirPlayPicker,
  } = usePlayer();

  const { isDownloaded, isDownloading, downloadTrack, removeDownload } = useOffline();

  const [centerPage, setCenterPage] = useState<0 | 1>(0);
  const [isDragging, setIsDragging] = useState(false);
  const [dragTime, setDragTime] = useState(0);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showSleepMenu, setShowSleepMenu] = useState(false);
  const [sheetDragY, setSheetDragY] = useState(0);
  const sheetTouchStartY = useRef<number | null>(null);

  const pagerRef = useRef<HTMLDivElement | null>(null);
  const seekTrackRef = useRef<HTMLDivElement | null>(null);

  const effDuration = duration > 0 ? duration : currentTrack?.duration ?? 0;
  const displayedTime = isDragging ? dragTime : currentTime;
  const progressPct =
    effDuration > 0 ? Math.min(100, Math.max(0, (displayedTime / effDuration) * 100)) : 0;

  useEffect(() => {
    if (!isDragging) {
      setDragTime(currentTime);
    }
  }, [currentTime, isDragging]);

  useEffect(() => {
    if (!isOpen) {
      setShowSpeedMenu(false);
      setShowSleepMenu(false);
      setSheetDragY(0);
    }
  }, [isOpen]);

  if (!isOpen || !currentTrack) return null;

  const handleHeaderTouchStart = (e: React.TouchEvent) => {
    sheetTouchStartY.current = e.touches[0].clientY;
  };

  const handleHeaderTouchMove = (e: React.TouchEvent) => {
    if (sheetTouchStartY.current === null) return;
    const dy = e.touches[0].clientY - sheetTouchStartY.current;
    if (dy > 0) {
      setSheetDragY(dy);
    }
  };

  const handleHeaderTouchEnd = () => {
    if (sheetDragY > 100) {
      setSheetDragY(0);
      onClose();
    } else {
      setSheetDragY(0);
    }
    sheetTouchStartY.current = null;
  };

  const goToPage = (page: 0 | 1) => {
    setCenterPage(page);
    if (pagerRef.current) {
      pagerRef.current.scrollTo({
        left: page * pagerRef.current.clientWidth,
        behavior: 'smooth',
      });
    }
  };

  const handlePagerScroll = () => {
    const el = pagerRef.current;
    if (!el || el.clientWidth === 0) return;
    const page = el.scrollLeft >= el.clientWidth * 0.5 ? 1 : 0;
    if (page !== centerPage) {
      setCenterPage(page);
    }
  };

  const computeSeekTime = (clientX: number) => {
    const el = seekTrackRef.current;
    if (!el || effDuration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(rect.width, 1)));
    return ratio * effDuration;
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (effDuration <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDragging(true);
    setDragTime(computeSeekTime(e.clientX));
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging || effDuration <= 0) return;
    setDragTime(computeSeekTime(e.clientX));
  };

  const handleSeekPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    const target = computeSeekTime(e.clientX);
    setDragTime(target);
    seek(target);
    setIsDragging(false);
  };

  const handleDownloadToggle = async () => {
    if (isDownloading(currentTrack.videoID)) return;
    if (isDownloaded(currentTrack.videoID)) {
      await removeDownload(currentTrack.videoID);
      onShowToast('Đã xóa bản tải Offline');
    } else {
      onShowToast('Đang tải về nghe Offline...');
      try {
        await downloadTrack(currentTrack);
        onShowToast('Đã lưu để nghe Offline');
      } catch {
        onShowToast('Tải Offline thất bại');
      }
    }
  };

  const handleAirPlayClick = async () => {
    const opened = await showAirPlayPicker();
    if (!opened) {
      onShowToast('Chọn loa AirPlay / Bluetooth từ Trung tâm điều khiển iPhone');
    }
  };

  const thumbUrl = getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL);
  const hasSleepTimer = sleepTimerRemaining !== null || stopAfterCurrentTrack;
  const downloadingNow = isDownloading(currentTrack.videoID);
  const downloadedNow = isDownloaded(currentTrack.videoID);

  const repeatLabel =
    repeatMode === 'off' ? 'Tắt lặp lại' : repeatMode === 'all' ? 'Lặp toàn bộ' : 'Lặp 1 bài';

  const formatSpeed = (rate: number) => `${Number.isInteger(rate) ? rate.toFixed(0) : rate}x`;

  return (
    <div
      className="full-player-overlay"
      role="dialog"
      aria-modal="true"
      style={{
        transform: sheetDragY > 0 ? `translateY(${sheetDragY}px)` : undefined,
        transition: sheetDragY > 0 ? 'none' : 'transform 0.25s cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      {/* Animated Ambient Blurred Background */}
      <div className="full-player-bg" aria-hidden="true">
        <img src={thumbUrl} alt="" className="full-player-bg-img" />
        <div className="full-player-bg-scrim" />
      </div>

      <div className="full-player-shell">
        {/* Top Header (3-column grid so title is dead-center + swipe-down to dismiss) */}
        <header
          className="fp-header"
          onTouchStart={handleHeaderTouchStart}
          onTouchMove={handleHeaderTouchMove}
          onTouchEnd={handleHeaderTouchEnd}
        >
          <div className="fp-header-left">
            <button type="button" className="icon-hit-btn" onClick={onClose} aria-label="Thu gọn">
              <ChevronDown size={24} />
            </button>
          </div>

          <div className="fp-header-center">
            <span className="fp-header-kicker">
              {centerPage === 1 ? 'LỜI BÀI HÁT' : 'ĐANG PHÁT'}
            </span>
            {isBuffering && <span className="fp-status-pill">Đang đệm mạng...</span>}
            {!isBuffering && sponsorBlockNotice && (
              <span className="fp-status-pill">{sponsorBlockNotice}</span>
            )}
            {!isBuffering && !sponsorBlockNotice && sleepTimerRemaining !== null && (
              <span className="fp-status-pill">Tắt sau {formatTime(sleepTimerRemaining)}</span>
            )}
            {!isBuffering && !sponsorBlockNotice && sleepTimerRemaining === null && stopAfterCurrentTrack && (
              <span className="fp-status-pill">Dừng khi hết bài</span>
            )}
          </div>

          <div className="fp-header-right">
            <button
              type="button"
              className={`icon-hit-btn ${downloadedNow ? 'accent-text' : ''}`}
              onClick={handleDownloadToggle}
              aria-label={downloadedNow ? 'Đã tải Offline' : 'Tải về nghe Offline'}
            >
              {downloadingNow ? (
                <Loader2 size={21} className="spin accent-text" />
              ) : downloadedNow ? (
                <CheckCircle2 size={21} />
              ) : (
                <ArrowDownCircle size={21} />
              )}
            </button>

            <button
              type="button"
              className="icon-hit-btn"
              onClick={() => onAddToPlaylist(currentTrack)}
              aria-label="Thêm vào Playlist"
            >
              <PlusCircle size={21} />
            </button>
          </div>
        </header>

        {/* Swipeable Center Area: Artwork <-> Word-by-Word Lyrics */}
        <div className="fp-center-wrap">
          <div ref={pagerRef} className="fp-pager" onScroll={handlePagerScroll}>
            <div className="fp-page fp-page-art">
              <img
                src={thumbUrl}
                alt={currentTrack.title}
                className={`fp-artwork ${isPlaying ? 'is-playing' : ''}`}
              />
            </div>

            <div className="fp-page fp-page-lyrics">
              <LyricsPanel
                track={currentTrack}
                currentTime={currentTime}
                isPlaying={isPlaying}
                isAudioLoading={isLoading || isBuffering}
                audioDuration={duration}
                playbackRate={playbackRate}
                onSeek={seek}
              />
            </div>
          </div>

          {/* 2-dot page indicator (Artwork • Lyrics) */}
          <div className="fp-dots">
            <button
              type="button"
              aria-label="Ảnh bìa"
              className={`fp-dot ${centerPage === 0 ? 'is-active' : ''}`}
              onClick={() => goToPage(0)}
            />
            <button
              type="button"
              aria-label="Lời bài hát"
              className={`fp-dot ${centerPage === 1 ? 'is-active' : ''}`}
              onClick={() => goToPage(1)}
            />
          </div>
        </div>

        {/* Track Title & Channel */}
        <div className="fp-track-info">
          <h2 className={`fp-track-title ${centerPage === 1 ? 'is-compact' : ''}`}>
            {currentTrack.title}
          </h2>
          <p className="fp-track-artist">{currentTrack.channelName}</p>
        </div>

        {/* Spotify Interactive Seek Bar */}
        <div className="fp-seek-section">
          <div
            ref={seekTrackRef}
            className={`fp-seek-hit ${isDragging ? 'is-dragging' : ''}`}
            onPointerDown={handleSeekPointerDown}
            onPointerMove={handleSeekPointerMove}
            onPointerUp={handleSeekPointerUp}
            onPointerCancel={handleSeekPointerUp}
          >
            <div className="fp-seek-rail">
              <div className="fp-seek-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <div className="fp-seek-thumb" style={{ left: `${progressPct}%` }} />
          </div>

          <div className="fp-time-row">
            <span>{formatTime(displayedTime)}</span>
            <span>{effDuration > 0 ? formatTime(effDuration) : '--:--'}</span>
          </div>
        </div>

        {/* Transport Controls: Prev / -15s / Play-Pause / +15s / Next */}
        <div className="fp-transport">
          <button
            type="button"
            className="fp-transport-btn"
            onClick={previousTrack}
            aria-label="Bài trước"
          >
            <SkipBack size={26} fill="currentColor" />
          </button>

          <button
            type="button"
            className="fp-transport-btn fp-skip15-btn"
            onClick={() => seek(currentTime - 15)}
            disabled={effDuration <= 0}
            aria-label="Lùi 15 giây"
          >
            <RotateCcw size={22} />
            <span className="fp-skip15-num">15</span>
          </button>

          <button
            type="button"
            className="fp-play-circle"
            onClick={togglePlayPause}
            aria-label={isPlaying ? 'Tạm dừng' : 'Phát'}
          >
            {isLoading || isBuffering ? (
              <Loader2 size={28} className="spin" />
            ) : isPlaying ? (
              <Pause size={28} fill="currentColor" />
            ) : (
              <Play size={28} fill="currentColor" style={{ marginLeft: 3 }} />
            )}
          </button>

          <button
            type="button"
            className="fp-transport-btn fp-skip15-btn"
            onClick={() => seek(currentTime + 15)}
            disabled={effDuration <= 0}
            aria-label="Tua tới 15 giây"
          >
            <RotateCw size={22} />
            <span className="fp-skip15-num">15</span>
          </button>

          <button
            type="button"
            className="fp-transport-btn"
            onClick={() => nextTrack(true)}
            aria-label="Bài tiếp theo"
          >
            <SkipForward size={26} fill="currentColor" />
          </button>
        </div>

        {/* Secondary Single-Line Pills: Shuffle, Repeat & Quality */}
        <div className="fp-secondary-row">
          <button
            type="button"
            className={`fp-pill-btn ${isShuffle ? 'is-active' : ''}`}
            onClick={toggleShuffle}
          >
            <Shuffle size={14} />
            <span>Trộn bài</span>
          </button>

          <button
            type="button"
            className={`fp-pill-btn ${repeatMode !== 'off' ? 'is-active' : ''}`}
            onClick={cycleRepeatMode}
          >
            {repeatMode === 'one' ? <Repeat1 size={14} /> : <Repeat size={14} />}
            <span>{repeatLabel}</span>
          </button>

          <button
            type="button"
            className={`fp-pill-btn ${audioQuality === 'saver' ? 'is-active' : ''}`}
            onClick={() => {
              const nextQuality = audioQuality === 'high' ? 'saver' : 'high';
              toggleAudioQuality();
              onShowToast(
                nextQuality === 'saver'
                  ? 'Chế độ 4G (48k) — Tải siêu nhanh'
                  : 'Chế độ HQ (128k) — Âm thanh chuẩn'
              );
            }}
            aria-label="Chuyển chất lượng âm thanh HQ 128k / 4G 48k"
          >
            <Gauge size={14} />
            <span>{audioQuality === 'high' ? 'HQ 128k' : '4G 48k'}</span>
          </button>
        </div>

        {/* Bottom Utility Row (4 items matching iOS): Speed, AirPlay, Sleep Timer, Queue */}
        <div className="fp-utility-row fp-utility-row-4">
          <div className="fp-util-anchor">
            <button
              type="button"
              className={`fp-util-btn ${playbackRate !== 1 ? 'is-active' : ''}`}
              onClick={() => {
                setShowSleepMenu(false);
                setShowSpeedMenu((v) => !v);
              }}
            >
              <span className="fp-speed-badge">{formatSpeed(playbackRate)}</span>
              <span>Tốc độ</span>
            </button>

            {showSpeedMenu && (
              <div className="fp-popover">
                {SPEEDS.map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    className={`fp-popover-item ${playbackRate === spd ? 'is-active' : ''}`}
                    onClick={() => {
                      setPlaybackRate(spd);
                      setShowSpeedMenu(false);
                    }}
                  >
                    {formatSpeed(spd)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className="fp-util-btn accent-text"
            onClick={handleAirPlayClick}
            aria-label="Chọn loa AirPlay / Bluetooth"
          >
            <Airplay size={20} />
            <span>Loa</span>
          </button>

          <div className="fp-util-anchor">
            <button
              type="button"
              className={`fp-util-btn ${hasSleepTimer ? 'is-active' : ''}`}
              onClick={() => {
                setShowSpeedMenu(false);
                setShowSleepMenu((v) => !v);
              }}
            >
              <Moon size={18} />
              <span>Hẹn giờ</span>
            </button>

            {showSleepMenu && (
              <div className="fp-popover">
                {[15, 30, 45, 60].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    className="fp-popover-item"
                    onClick={() => {
                      setSleepTimer(mins);
                      setShowSleepMenu(false);
                    }}
                  >
                    {mins} phút
                  </button>
                ))}
                <button
                  type="button"
                  className="fp-popover-item"
                  onClick={() => {
                    setSleepTimerEndOfTrack();
                    setShowSleepMenu(false);
                  }}
                >
                  Hết bài này
                </button>
                {hasSleepTimer && (
                  <button
                    type="button"
                    className="fp-popover-item is-danger"
                    onClick={() => {
                      cancelSleepTimer();
                      setShowSleepMenu(false);
                    }}
                  >
                    Tắt hẹn giờ
                  </button>
                )}
              </div>
            )}
          </div>

          <button type="button" className="fp-util-btn" onClick={onOpenQueue}>
            <ListMusic size={18} />
            <span>Hàng chờ</span>
          </button>
        </div>
      </div>
    </div>
  );
};
