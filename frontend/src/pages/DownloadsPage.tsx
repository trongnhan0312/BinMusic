import React from 'react';
import { ArrowDownCircle, ChevronLeft, Pause, Play, Shuffle, Trash2 } from 'lucide-react';
import { TrackRow } from '../components/TrackRow';
import { useOffline } from '../context/OfflineContext';
import { usePlayer } from '../context/PlayerContext';
import { Track } from '../types/music';

interface DownloadsPageProps {
  onBack: () => void;
}

export const DownloadsPage: React.FC<DownloadsPageProps> = ({ onBack }) => {
  const { records, totalStorageFormatted, removeDownload } = useOffline();
  const { currentTrack, isPlaying, isShuffle, playPlaylist, pause } = usePlayer();

  const tracks: Track[] = records.map((r) => ({
    videoID: r.videoID,
    title: r.title,
    channelName: r.channelName,
    duration: r.duration,
    thumbnailURL: r.thumbnailURL,
  }));

  const isPlayingDownloads =
    isPlaying &&
    currentTrack !== null &&
    tracks.some((t) => t.videoID === currentTrack.videoID);

  return (
    <div className="detail-scroll-view">
      <div className="sticky-top-bar">
        <button type="button" className="back-circle-btn" onClick={onBack} aria-label="Quay lại">
          <ChevronLeft size={22} />
        </button>
        <span style={{ flex: 1 }} />
      </div>

      <div className="spotify-detail-header">
        <div className="detail-meta-left" style={{ marginTop: 8 }}>
          <span className="detail-kicker">Nghe không cần mạng</span>
          <h1 className="detail-title" style={{ fontSize: 28 }}>
            Đã tải xuống
          </h1>
          <p className="detail-subtitle">
            {records.length} bài hát • {totalStorageFormatted}
          </p>
        </div>

        {tracks.length > 0 && (
          <div className="spotify-action-bar">
            <div className="spotify-action-left" />
            <div className="spotify-action-right">
              <button
                type="button"
                className={`shuffle-dot-btn ${isShuffle ? 'is-active' : ''}`}
                onClick={() => playPlaylist(tracks, 0, true)}
                aria-label="Trộn bài"
              >
                <Shuffle size={20} />
                <span className="dot" />
              </button>

              <button
                type="button"
                className="neon-play-circle"
                onClick={() => {
                  if (isPlayingDownloads) {
                    pause();
                  } else {
                    playPlaylist(tracks, 0, false);
                  }
                }}
                aria-label="Phát tất cả"
              >
                {isPlayingDownloads ? (
                  <Pause size={24} fill="currentColor" />
                ) : (
                  <Play size={24} fill="currentColor" style={{ marginLeft: 2 }} />
                )}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="detail-track-list">
        {tracks.length === 0 ? (
          <div className="center-state">
            <ArrowDownCircle size={40} className="muted-icon" />
            <h3>Chưa có bài hát tải xuống</h3>
            <p>
              Bấm nút tải xuống ở màn hình phát hoặc menu ••• và chọn "Tải về nghe Offline" để lưu
              nhạc nghe không cần mạng.
            </p>
          </div>
        ) : (
          tracks.map((track, idx) => (
            <TrackRow
              key={track.videoID}
              track={track}
              isCurrentTrack={currentTrack?.videoID === track.videoID}
              isPlaying={isPlaying}
              onSelect={() => playPlaylist(tracks, idx, false)}
              trailing={
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ArrowDownCircle size={15} className="accent-text" />
                  <button
                    type="button"
                    className="icon-hit-btn-sm danger-text"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeDownload(track.videoID);
                    }}
                    aria-label="Xóa bản tải Offline"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              }
            />
          ))
        )}
      </div>
    </div>
  );
};
