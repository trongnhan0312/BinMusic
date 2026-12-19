import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ListPlus,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  PlusCircle,
  Shuffle,
} from 'lucide-react';
import { TrackRow } from '../components/TrackRow';
import { useLibrary } from '../context/LibraryContext';
import { usePlayer } from '../context/PlayerContext';
import {
  fetchCollectionDetail,
  fetchRemotePlaylistTracks,
  prewarmNextTracks,
} from '../services/api';
import { RemotePlaylist, Track } from '../types/music';
import { getThumbnailFallback } from '../utils/time';

interface RemotePlaylistPageProps {
  playlist: RemotePlaylist;
  onBack: () => void;
  onOpenTrackActions: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

export const RemotePlaylistPage: React.FC<RemotePlaylistPageProps> = ({
  playlist,
  onBack,
  onOpenTrackActions,
  onShowToast,
}) => {
  const { currentTrack, isPlaying, isShuffle, playPlaylist, pause, appendToQueue } = usePlayer();
  const { createPlaylist } = useLibrary();

  const [tracks, setTracks] = useState<Track[]>([]);
  const [resolvedSubtitle, setResolvedSubtitle] = useState<string>(playlist.subtitle || '');
  const [resolvedCover, setResolvedCover] = useState<string>(
    playlist.thumbnailURL || playlist.thumbnail || ''
  );
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [showStickyTitle, setShowStickyTitle] = useState(false);
  const [showPlaylistMenu, setShowPlaylistMenu] = useState(false);

  const titleRef = useRef<HTMLHeadingElement | null>(null);

  const loadTracks = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    setResolvedSubtitle(playlist.subtitle || '');
    setResolvedCover(playlist.thumbnailURL || playlist.thumbnail || '');
    try {
      let list: Track[] = [];
      if (playlist.isCollection && (playlist.playlistId || playlist.id)) {
        const detail = await fetchCollectionDetail(playlist.playlistId || playlist.id);
        list = detail.tracks ?? [];
        if (detail.subtitle) setResolvedSubtitle(detail.subtitle);
        if (detail.thumbnailURL || detail.thumbnail) {
          setResolvedCover(detail.thumbnailURL || detail.thumbnail);
        }
      } else {
        list = await fetchRemotePlaylistTracks(playlist);
      }
      setTracks(list);
      if (list.length > 0) {
        const firstThree = list
          .slice(0, 3)
          .map((t) => t.videoID)
          .filter((id) => Boolean(id && !id.startsWith('dz_track_') && !id.startsWith('sp_')));
        if (firstThree.length > 0) {
          void prewarmNextTracks(firstThree);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Không tải được danh sách.');
    } finally {
      setIsLoading(false);
    }
  }, [playlist]);

  useEffect(() => {
    loadTracks();
  }, [loadTracks]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const scrollTop = e.currentTarget.scrollTop;
    setShowStickyTitle(scrollTop > 220);
  };

  const isPlayingThis =
    isPlaying &&
    currentTrack !== null &&
    tracks.some((t) => t.videoID === currentTrack.videoID);

  const hasTrackCountInSubtitle = /\b(bài\s*hát|songs?|tracks?)\b/i.test(resolvedSubtitle);
  const combinedSubtitle =
    tracks.length > 0
      ? resolvedSubtitle
        ? hasTrackCountInSubtitle
          ? resolvedSubtitle
          : `${resolvedSubtitle} • ${tracks.length} bài hát`
        : `${tracks.length} bài hát`
      : resolvedSubtitle || (playlist.isMix ? 'YouTube Mix' : 'Tuyển tập & Album');

  const handleSaveToLibrary = () => {
    if (!tracks.length || saved) return;
    createPlaylist(playlist.title, tracks);
    setSaved(true);
    onShowToast(`Đã lưu "${playlist.title}" vào Thư viện`);
  };

  const coverUrl = getThumbnailFallback(
    playlist.seedVideoId ?? tracks[0]?.videoID ?? '',
    resolvedCover || tracks[0]?.thumbnailURL
  );

  return (
    <div className="detail-scroll-view" onScroll={handleScroll}>
      {/* Sticky Top Bar (no blur bar slicing artwork) */}
      <div className={`sticky-top-bar ${showStickyTitle ? 'is-solid' : ''}`}>
        <button type="button" className="back-circle-btn" onClick={onBack} aria-label="Quay lại">
          <ChevronLeft size={22} />
        </button>
        <span className={`sticky-bar-title ${showStickyTitle ? 'is-visible' : ''}`}>
          {playlist.title}
        </span>
        <span style={{ width: 38 }} />
      </div>

      {/* Seamless Spotify Gradient Header */}
      <div className="spotify-detail-header">
        <div className="detail-artwork-wrap">
          <img src={coverUrl} alt={playlist.title} className="detail-artwork" />
        </div>

        <div className="detail-meta-left">
          <span className="detail-kicker">{playlist.isMix ? 'YouTube Mix' : 'Danh sách phát'}</span>
          <h1 ref={titleRef} className="detail-title">
            {playlist.title}
          </h1>
          <p className="detail-subtitle">{combinedSubtitle}</p>
        </div>

        <div className="spotify-action-bar">
          <div className="spotify-action-left">
            <button
              type="button"
              className={`icon-hit-btn ${saved ? 'accent-text' : ''}`}
              disabled={!tracks.length || saved}
              onClick={handleSaveToLibrary}
              aria-label="Lưu vào Thư viện"
            >
              {saved ? <CheckCircle2 size={24} /> : <PlusCircle size={24} />}
            </button>

            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="icon-hit-btn"
                disabled={!tracks.length}
                onClick={() => setShowPlaylistMenu((v) => !v)}
                aria-label="Tùy chọn Playlist"
              >
                <MoreHorizontal size={22} />
              </button>

              {showPlaylistMenu && (
                <div className="fp-popover" style={{ bottom: 'auto', top: 44, left: 0, transform: 'none', minWidth: 210 }}>
                  <button
                    type="button"
                    className="fp-popover-item"
                    style={{ textAlign: 'left', display: 'flex', alignItems: 'center', gap: 8 }}
                    onClick={() => {
                      tracks.forEach((tr) => appendToQueue(tr));
                      setShowPlaylistMenu(false);
                      onShowToast(`Đã thêm ${tracks.length} bài vào hàng chờ`);
                    }}
                  >
                    <ListPlus size={15} />
                    <span>Thêm tất cả vào hàng chờ</span>
                  </button>
                  {!saved && (
                    <button
                      type="button"
                      className="fp-popover-item"
                      style={{ textAlign: 'left', display: 'flex', alignItems: 'center', gap: 8 }}
                      onClick={() => {
                        setShowPlaylistMenu(false);
                        handleSaveToLibrary();
                      }}
                    >
                      <PlusCircle size={15} />
                      <span>Lưu vào Thư viện</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="spotify-action-right">
            <button
              type="button"
              className={`shuffle-dot-btn ${isShuffle ? 'is-active' : ''}`}
              disabled={!tracks.length}
              onClick={() => playPlaylist(tracks, 0, true)}
              aria-label="Trộn bài"
            >
              <Shuffle size={20} />
              <span className="dot" />
            </button>

            <button
              type="button"
              className="neon-play-circle"
              disabled={!tracks.length}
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
      </div>

      {/* Track List */}
      <div className="detail-track-list">
        {isLoading ? (
          <div className="center-state">
            <Loader2 size={28} className="spin accent-text" />
            <p>Đang tải danh sách bài hát...</p>
          </div>
        ) : errorMessage && !tracks.length ? (
          <div className="center-state">
            <p>{errorMessage}</p>
            <button type="button" className="pill-accent" onClick={loadTracks}>
              Thử lại
            </button>
          </div>
        ) : (
          tracks.map((track, idx) => (
            <TrackRow
              key={`${track.videoID}-${idx}`}
              track={track}
              isCurrentTrack={currentTrack?.videoID === track.videoID}
              isPlaying={isPlaying}
              onSelect={() => playPlaylist(tracks, idx, false)}
              onMoreClick={() => onOpenTrackActions(track)}
            />
          ))
        )}
      </div>
    </div>
  );
};
