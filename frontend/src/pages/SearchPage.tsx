import React, { useState } from 'react';
import { Loader2, Search, WifiOff, X } from 'lucide-react';
import { TrackRow } from '../components/TrackRow';
import { usePlayer } from '../context/PlayerContext';
import { prefetchTrackStreams, searchYouTube } from '../services/api';
import { Track } from '../types/music';

interface SearchPageProps {
  onOpenTrackActions: (track: Track) => void;
}

export const SearchPage: React.FC<SearchPageProps> = ({ onOpenTrackActions }) => {
  const { currentTrack, isPlaying, playSingleTrackWithRadio } = usePlayer();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const performSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setIsSearching(true);
    setErrorMessage(null);
    setHasSearched(true);
    try {
      const tracks = await searchYouTube(trimmed);
      setResults(tracks);
      if (tracks.length > 0) {
        prefetchTrackStreams(tracks.slice(0, 3).map((t) => t.videoID)).catch(() => {});
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi tìm kiếm YouTube.');
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <div className="page-container">
      <header className="page-top-header">
        <h1>BinMusic</h1>
      </header>

      <form className="search-bar-form" onSubmit={performSearch}>
        <div className="search-input-wrap">
          <Search size={17} className="muted-icon shrink-0" />
          <input
            type="search"
            className="search-input"
            placeholder="Tìm bài hát hoặc dán link YouTube..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value.trim()) setErrorMessage(null);
            }}
            enterKeyHint="search"
          />
          {query && (
            <button
              type="button"
              className="icon-hit-btn-sm"
              onClick={() => setQuery('')}
              aria-label="Xóa từ khóa"
            >
              <X size={16} />
            </button>
          )}
        </div>
        {query.trim().length > 0 && (
          <button type="submit" className="pill-accent" disabled={isSearching}>
            Tìm
          </button>
        )}
      </form>

      {isSearching ? (
        <div className="center-state">
          <Loader2 size={32} className="spin accent-text" />
          <p>Đang tìm trên YouTube...</p>
        </div>
      ) : errorMessage ? (
        <div className="center-state">
          <WifiOff size={34} className="muted-icon" />
          <h3>Không thể tìm kiếm</h3>
          <p>{errorMessage}</p>
          <button type="button" className="pill-accent" onClick={() => performSearch()}>
            Thử lại
          </button>
        </div>
      ) : results.length === 0 ? (
        <div className="center-state">
          {hasSearched ? (
            <>
              <Search size={36} className="muted-icon" />
              <h3>Không có kết quả cho "{query}"</h3>
            </>
          ) : (
            <>
              <img src="/icons/icon-192.png" alt="BinMusic" className="brand-hero-logo" />
              <h3>BinMusic</h3>
              <p>
                Nghe nhạc YouTube không quảng cáo, lời bài hát đồng bộ, bỏ qua intro MV và nghe
                offline.
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="track-list-wrap">
          {results.map((track) => (
            <TrackRow
              key={track.videoID}
              track={track}
              isCurrentTrack={currentTrack?.videoID === track.videoID}
              isPlaying={isPlaying}
              onSelect={() => playSingleTrackWithRadio(track)}
              onMoreClick={() => onOpenTrackActions(track)}
            />
          ))}
        </div>
      )}
    </div>
  );
};
