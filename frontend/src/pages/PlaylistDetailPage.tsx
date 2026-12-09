import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  Heart,
  ListMusic,
  Pause,
  Play,
  Shuffle,
  Trash2,
} from 'lucide-react';
import { TrackRow } from '../components/TrackRow';
import { useLibrary } from '../context/LibraryContext';
import { usePlayer } from '../context/PlayerContext';
import { prefetchTrackStreams } from '../services/api';
import { DEFAULT_FAVORITES_NAME } from '../services/libraryStore';
import { getThumbnailFallback } from '../utils/time';

interface PlaylistDetailPageProps {
  playlistId: string;
  onBack: () => void;
}

export const PlaylistDetailPage: React.FC<PlaylistDetailPageProps> = ({ playlistId, onBack }) => {
  const { playlists, removeTrackFromPlaylist, moveTrackInPlaylist } = useLibrary();
  const { currentTrack, isPlaying, isShuffle, playPlaylist, pause } = usePlayer();
  const [editOrder, setEditOrder] = useState(false);

  const playlist = playlists.find((p) => p.id === playlistId);

  useEffect(() => {
    const list = playlist?.tracks ?? [];
    if (list.length > 0) {
      prefetchTrackStreams(list.slice(0, 3).map((t) => t.videoID)).catch(() => {});
    }
  }, [playlistId, playlist?.tracks.length]);

  if (!playlist) {
    return (
      <div className="page-container">
        <header className="page-top-header">
          <button type="button" className="back-circle-btn" onClick={onBack}>
            <ChevronLeft size={22} />
          </button>
          <h1>Không tìm thấy Playlist</h1>
        </header>
      </div>
    );
  }

  const tracks = playlist.tracks;
  const isFav = playlist.name === DEFAULT_FAVORITES_NAME;
  const cover = tracks[0] ? getThumbnailFallback(tracks[0].videoID, tracks[0].thumbnailURL) : null;
  const isPlayingThis =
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
        {tracks.length > 0 && (
          <button
            type="button"
            className={`edit-order-pill ${editOrder ? 'is-active' : ''}`}
            onClick={() => setEditOrder((v) => !v)}
          >
            {editOrder ? 'Xong' : 'Sắp xếp'}
          </button>
        )}
      </div>

      <div className="spotify-detail-header">
        <div className="detail-artwork-wrap">
          {cover ? (
            <img src={cover} alt={playlist.name} className="detail-artwork" />
          ) : (
            <div className="detail-artwork detail-artwork-empty">
              {isFav ? (
                <Heart size={54} className="accent-text" fill="currentColor" />
              ) : (
                <ListMusic size={54} className="accent-text" />
              )}
            </div>
          )}
        </div>

        <div className="detail-meta-left">
          <span className="detail-kicker">Thư viện của bạn</span>
          <h1 className="detail-title">{playlist.name}</h1>
          <p className="detail-subtitle">{tracks.length} bài hát</p>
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
                  if (isPlayingThis) {
                    pause();
                  } else {
                    playPlaylist(tracks, 0, false);
                  }
                }}
                aria-label="Phát tất cả"
              >
                {isPlayingThis ? (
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
            <ListMusic size={36} className="muted-icon" />
            <h3>Playlist trống</h3>
            <p>Tìm bài hát ở tab Tìm kiếm hoặc Trang chủ và chọn "Thêm vào Playlist".</p>
          </div>
        ) : (
          tracks.map((track, idx) => (
            <TrackRow
              key={track.uid ?? `${track.videoID}-${idx}`}
              track={track}
              isCurrentTrack={currentTrack?.videoID === track.videoID}
              isPlaying={isPlaying}
              onSelect={() => playPlaylist(tracks, idx, false)}
              trailing={
                editOrder ? (
                  <div className="queue-item-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="icon-hit-btn-sm"
                      disabled={idx === 0}
                      onClick={() => moveTrackInPlaylist(playlist.id, idx, idx - 1)}
                      aria-label="Lên"
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-hit-btn-sm"
                      disabled={idx === tracks.length - 1}
                      onClick={() => moveTrackInPlaylist(playlist.id, idx, idx + 1)}
                      aria-label="Xuống"
                    >
                      <ArrowDown size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-hit-btn-sm danger-text"
                      onClick={() => removeTrackFromPlaylist(playlist.id, idx)}
                      aria-label="Xóa bài"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="icon-hit-btn-sm danger-text"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeTrackFromPlaylist(playlist.id, idx);
                    }}
                    aria-label="Xóa khỏi Playlist"
                  >
                    <Trash2 size={15} />
                  </button>
                )
              }
            />
          ))
        )}
      </div>
    </div>
  );
};
