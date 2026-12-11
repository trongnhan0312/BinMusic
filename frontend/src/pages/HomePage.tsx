import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ListMusic,
  Loader2,
  MoreHorizontal,
  Play,
  Sparkles,
  UserPlus,
  WifiOff,
  X,
} from 'lucide-react';
import { usePlayer } from '../context/PlayerContext';
import {
  fetchCollectionDetail,
  fetchHomeFeed,
  fetchRemotePlaylistTracks,
  getCachedHomeFeed,
  getPickedSearchItems,
  invalidateClientHomeCache,
  prefetchBatchDirectStreams,
  prefetchTrackStreams,
} from '../services/api';
import {
  HomeFilterMode,
  HomeSection,
  RemotePlaylist,
  Track,
} from '../types/music';
import { getStoredRecentPlayedIds } from '../utils/listeningHistory';
import { formatTime, getThumbnailFallback } from '../utils/time';

interface HomePageProps {
  authRevision: number;
  homeRefreshRevision: number;
  isYoutubeLoggedIn: boolean;
  youtubeAccountName: string | null;
  isYoutubeSessionExpired: boolean;
  onSessionExpired: () => void;
  onOpenRemotePlaylist: (playlist: RemotePlaylist) => void;
  onOpenTrackActions: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

const FEATURED_SECTION_ID = 'binmusic-curated-collections';

const homeFilters: Array<{ id: HomeFilterMode; text: string }> = [
  { id: 'all', text: 'Tất cả' },
  { id: 'recommended', text: 'Đề xuất cho bạn' },
  { id: 'mix', text: 'Mix cá nhân' },
  { id: 'recent', text: 'Nghe gần đây' },
];

export const HomePage: React.FC<HomePageProps> = React.memo(({
  authRevision,
  homeRefreshRevision,
  isYoutubeLoggedIn,
  youtubeAccountName,
  isYoutubeSessionExpired,
  onSessionExpired,
  onOpenRemotePlaylist,
  onOpenTrackActions,
  onShowToast,
}) => {
  const { currentTrack, playSingleTrackWithRadio, playPlaylist } = usePlayer();

  const feedMode = 'music' as const;
  const [filterMode, setFilterMode] = useState<HomeFilterMode>('all');
  const [sections, setSections] = useState<HomeSection[]>(
    () => getCachedHomeFeed('music')?.sections ?? []
  );
  const [continuationToken, setContinuationToken] = useState<string | null>(
    () => getCachedHomeFeed('music')?.continuationToken ?? null
  );
  const [isPersonalized, setIsPersonalized] = useState<boolean>(
    () => Boolean(getCachedHomeFeed('music')?.personalized ?? isYoutubeLoggedIn)
  );
  const [isLoading, setIsLoading] = useState(() => !getCachedHomeFeed('music'));
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [quickPlayingId, setQuickPlayingId] = useState<string | null>(null);
  const collections = useMemo(() =>
    sections.find((section) => section.id === FEATURED_SECTION_ID)?.items.flatMap(
      (item) => item.kind === 'playlist' ? [item.playlist] : []
    ) ?? [], [sections]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const pageRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const feedRevision = useRef(0);
  const loadInitial = useCallback(
    async (showLoader = true, forceRefresh = false) => {
      const revision = ++feedRevision.current;
      if (showLoader) setIsLoading(true);
      setErrorMessage(null);
      setContinuationToken(null);
      try {
        const page = await fetchHomeFeed(feedMode, null, forceRefresh);
        if (revision !== feedRevision.current) return;
        if (page.fallback_reason) {
          console.warn('[BinMusic Home]', page.fallback_reason, {
            feed_source: page.feed_source,
          });
        }
        const finalSections = page.sections ?? [];
        setSections(finalSections);
        if (forceRefresh) {
          pageRef.current?.querySelectorAll('.shelf-scroll').forEach((element) => {
            element.scrollTo({ left: 0 });
          });
        }
        setContinuationToken(page.continuationToken ?? null);
        setIsPersonalized(Boolean(page.personalized));
        if (page.cookieExpired) {
          onSessionExpired();
        }
        const topTrackIDs = finalSections
          .flatMap((s) => s.items)
          .filter((i): i is { kind: 'track'; id: string; track: Track } => i.kind === 'track')
          .slice(0, 3)
          .map((i) => i.track.videoID);
        if (topTrackIDs.length) {
          prefetchTrackStreams(topTrackIDs).catch(() => {});
        }
      } catch (err) {
        if (revision === feedRevision.current) {
          setErrorMessage(err instanceof Error ? err.message : 'Không thể tải Trang chủ.');
        }
      } finally {
        if (revision === feedRevision.current) setIsLoading(false);
      }
    },
    [feedMode, onSessionExpired]
  );

  const prevAuthRevisionRef = useRef<number>(authRevision);

  useEffect(() => {
    feedRevision.current += 1;
    setErrorMessage(null);
    const authJustChanged = prevAuthRevisionRef.current !== authRevision;
    prevAuthRevisionRef.current = authRevision;

    if (authJustChanged) {
      // Immediately clear localStorage Home cache after Google login/logout and fetch fresh ?refresh=1
      invalidateClientHomeCache();
      loadInitial(true, true);
      return;
    }

    const cached = getCachedHomeFeed(feedMode);
    if (cached) {
      setSections(cached.sections ?? []);
      setContinuationToken(cached.continuationToken ?? null);
      setIsPersonalized(Boolean(cached.personalized));
      setIsLoading(false);
      return;
    }
    loadInitial(true, false);
  }, [feedMode, loadInitial, authRevision, homeRefreshRevision]);

  const loadMore = useCallback(async () => {
    if (isLoading || isLoadingMore || !continuationToken) return;
    setIsLoadingMore(true);
    const revision = feedRevision.current;
    try {
      const next = await fetchHomeFeed(feedMode, continuationToken);
      if (revision !== feedRevision.current) return;
      setSections((prev) => {
        const merged = prev.map((s) => ({ ...s, items: [...s.items] }));
        const byTitle = new Map<string, number>();
        merged.forEach((s, idx) => byTitle.set(s.title.toLowerCase(), idx));

        for (const incoming of next.sections ?? []) {
          if (!incoming.items.length) continue;
          const key = incoming.title.toLowerCase();
          const idx = byTitle.get(key);
          if (idx !== undefined) {
            const seenIds = new Set(merged[idx].items.map((x) => x.id));
            for (const item of incoming.items) {
              if (!seenIds.has(item.id)) {
                seenIds.add(item.id);
                merged[idx].items.push(item);
              }
            }
          } else {
            byTitle.set(key, merged.length);
            merged.push(incoming);
          }
        }
        return merged;
      });
      setContinuationToken(next.continuationToken ?? null);
    } catch {
      if (revision === feedRevision.current) setContinuationToken(null);
    } finally {
      setIsLoadingMore(false);
    }
  }, [continuationToken, feedMode, isLoading, isLoadingMore]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMore();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore]);

  const displayedSections = useMemo(() => {
    if (filterMode === 'recent') {
      const history = new Map<string, Track>(getPickedSearchItems().map((item) => [item.videoId, {
        videoID: item.videoId, title: item.title, channelName: item.artist,
        thumbnailURL: item.thumbnail, duration: item.duration,
      }]));
      for (const section of sections) {
        for (const item of section.items) {
          if (item.kind === 'track') history.set(item.track.videoID, item.track);
        }
      }
      if (currentTrack) history.set(currentTrack.videoID, currentTrack);
      const items = getStoredRecentPlayedIds().flatMap((id) => {
        const track = history.get(id);
        return track ? [{ kind: 'track' as const, id, track }] : [];
      });
      return items.length ? [{ id: 'recently-played', title: 'Nghe gần đây', items }] : [];
    }
    const chartRe =
      /(?:\btop\s*(?:10|20|25|40|50|100)\b|\bglobal\s*charts?\b|\bbảng\s*xếp\s*hạng\b|\bvideo\s*nhạc\s*hàng\s*đầu\b|\btop\s*music\s*videos?\b)/i;

    const colIds = new Set<string>();
    const colTitles = new Set<string>();
    for (const c of collections) {
      for (const raw of [c.id, c.playlistId, c.browseId]) {
        if (!raw) continue;
        const s = raw.trim();
        colIds.add(s);
        if (s.startsWith('VL')) colIds.add(s.slice(2));
      }
      const normTitle = c.title.trim().toLowerCase();
      if (normTitle) colTitles.add(normTitle);
    }

    const seenVideoIds = new Set<string>();
    const seenTitles = new Set<string>();
    const deduped = sections
      .filter((section) => section.id !== FEATURED_SECTION_ID && (filterMode !== 'recommended' ||
        /personalized|recommend|oauth-liked/.test(section.id) || /đề xuất|gợi ý/i.test(section.title)))
      .map((sec) => {
        const title = sec.title.trim().toLocaleLowerCase('vi');
        if (seenTitles.has(title)) return { ...sec, items: [] };
        seenTitles.add(title);
        const filteredItems = sec.items.filter((it) => {
          if (filterMode === 'mix' && (it.kind !== 'playlist' || !it.playlist.isMix)) return false;
          if (it.kind === 'track') {
            if (seenVideoIds.has(it.track.videoID)) return false;
            seenVideoIds.add(it.track.videoID);
            return true;
          }
          const pl = it.playlist;
          const ids = [pl.id, pl.playlistId, pl.browseId].filter(Boolean) as string[];
          for (const raw of ids) {
            const s = raw.trim();
            if (colIds.has(s) || (s.startsWith('VL') && colIds.has(s.slice(2)))) {
              return false;
            }
            if (s.replace(/^VL/, '').startsWith('PL4fGSI1pDJn')) {
              return false;
            }
          }
          const normTitle = (pl.title || '').trim().toLowerCase();
          if (normTitle && colTitles.has(normTitle)) return false;
          if (chartRe.test(`${pl.title || ''} ${pl.subtitle || ''}`)) return false;
          return true;
        });
        return { ...sec, items: filteredItems };
      })
      .filter((sec) => sec.items.length > 0);

    return deduped;
  }, [filterMode, sections, collections, currentTrack]);

  const spotlight = filterMode === 'all' && !isLoading
    ? (displayedSections.find((section) => section.id === 'personalized-music-primary') ?? displayedSections[0])
      ?.items.find((item) => item.kind === 'track') : undefined;
  const spotlightTrack = spotlight?.kind === 'track' ? spotlight.track : null;
  const shelfSections = spotlightTrack ? displayedSections.map((section) => ({
    ...section,
    items: section.items.filter((item) => item.kind !== 'track' || item.track.videoID !== spotlightTrack.videoID),
  })).filter((section) => section.items.length) : displayedSections;
  const showCollections = filterMode === 'all' && collections.length > 0;

  const handleQuickPlayPlaylist = async (e: React.MouseEvent, playlist: RemotePlaylist) => {
    e.stopPropagation();
    if (quickPlayingId) return;
    setQuickPlayingId(playlist.id);
    try {
      const tracks =
        playlist.isCollection && (playlist.playlistId || playlist.id)
          ? (await fetchCollectionDetail(playlist.playlistId || playlist.id)).tracks
          : await fetchRemotePlaylistTracks(playlist);
      if (tracks.length > 0) {
        playPlaylist(tracks, 0, false);
        prefetchBatchDirectStreams(tracks.slice(1, 4).map((t) => t.videoID)).catch(() => {});
      } else {
        onShowToast('Không tìm thấy bài hát trong danh sách này');
      }
    } catch {
      onShowToast('Không thể phát danh sách này');
    } finally {
      setQuickPlayingId(null);
    }
  };

  return (
    <div ref={pageRef} className="page-container">
      <header className="page-top-header home-glass-header lg-surface-floating">
        <div className="home-heading">
          <img src="/icons/icon-192.png" width="32" height="32" alt="BinMusic" />
          <h1>Trang chủ</h1>
        </div>
        {isYoutubeLoggedIn && !isYoutubeSessionExpired && (
          <CheckCircle2
            size={19}
            className="accent-text"
            aria-label={youtubeAccountName ? `Đã kết nối YouTube: ${youtubeAccountName}` : 'Đã kết nối YouTube'}
          />
        )}
        <div className="home-filter-rail" role="group" aria-label="Lọc Trang chủ">
          {homeFilters.map(({ id, text }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filterMode === id}
              className={`filter-chip${filterMode === id ? ' lg-pill-active' : ''}`}
              onClick={() => setFilterMode(id)}
            >
              {text}
            </button>
          ))}
        </div>
      </header>

      {spotlightTrack && (
        <section className="home-spotlight">
          <div className="home-spotlight-copy">
            <span className="home-spotlight-kicker"><Sparkles size={13} aria-hidden="true" /> Gợi ý hôm nay</span>
            <h2>{spotlightTrack.title}</h2>
            <p>{spotlightTrack.channelName}</p>
            <button
              type="button"
              className="pill-accent home-spotlight-play"
              onClick={() => playSingleTrackWithRadio(spotlightTrack)}
            >
              <Play size={16} fill="currentColor" aria-hidden="true" /> Phát ngay
            </button>
          </div>
          <img
            className="home-spotlight-art"
            src={getThumbnailFallback(spotlightTrack.videoID, spotlightTrack.thumbnailURL, 'high')}
            alt=""
            fetchPriority="high"
          />
        </section>
      )}

      {isYoutubeSessionExpired && (
        <div
          className="guest-banner"
          style={{
            borderColor: 'rgba(248, 113, 113, 0.38)',
            background: 'rgba(248, 113, 113, 0.12)',
          }}
        >
          <AlertTriangle size={17} className="danger-text shrink-0" />
          <span style={{ color: '#fecaca' }}>
            Phiên đăng nhập Google đã hết hạn, vui lòng đăng nhập lại trong Cài đặt
          </span>
        </div>
      )}

      {!isPersonalized && !isYoutubeLoggedIn && !isYoutubeSessionExpired && !bannerDismissed && (
        <div className="guest-banner">
          <UserPlus size={18} className="accent-text shrink-0" />
          <span>Đăng nhập Google trong Cài đặt để nhận đề xuất nhạc đúng gu của bạn</span>
          <button
            type="button"
            className="icon-hit-btn-sm"
            onClick={() => setBannerDismissed(true)}
            aria-label="Ẩn thông báo"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {isLoading && sections.length === 0 ? (
        <div className="center-state">
          <Loader2 size={32} className="spin accent-text" />
          <p>Đang tải đề xuất...</p>
        </div>
      ) : errorMessage && sections.length === 0 ? (
        <div className="center-state">
          <WifiOff size={36} className="muted-icon" />
          <h3>Không thể tải Trang chủ</h3>
          <p>{errorMessage}</p>
          <button type="button" className="pill-accent" onClick={() => loadInitial(true, true)}>
            Thử lại
          </button>
        </div>
      ) : displayedSections.length === 0 && !showCollections ? (
        <div className="center-state">
          <ListMusic size={36} className="muted-icon" />
          <h3>
            {filterMode === 'recent' ? 'Chưa có bài nghe gần đây'
              : filterMode === 'mix' ? 'Chưa có Mix cá nhân'
              : 'Chưa có nội dung đề xuất'}
          </h3>
          {filterMode !== 'all' && (
            <button type="button" className="pill-accent" onClick={() => setFilterMode('all')}>
              Xem tất cả
            </button>
          )}
        </div>
      ) : (
        <div className="home-sections">
          {(() => {
            const quickPickSectionId =
              shelfSections.find((sec) => {
                if (sec.id.startsWith('video-')) return false;
                const trackCount = sec.items.filter((i) => i.kind === 'track').length;
                return trackCount >= 4 && trackCount >= Math.ceil(sec.items.length * 0.7);
              })?.id ?? null;

            const collectionsShelf = showCollections && (
              <section key="binmusic-curated-collections" className="home-shelf">
                <div className="shelf-header">
                  <h2>Tuyển tập &amp; Album nổi bật</h2>
                </div>
                <div className="collections-scroll-row">
                  {collections.map((col) => (
                        <div
                          key={col.id}
                          className="collection-card lg-card-scroll"
                          role="button"
                          tabIndex={0}
                          onClick={() => onOpenRemotePlaylist(col)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') onOpenRemotePlaylist(col);
                          }}
                        >
                          <div className="collection-cover-wrap">
                            <img
                              src={getThumbnailFallback('', col.thumbnailURL || col.thumbnail, 'medium')}
                              alt={col.title}
                              className="collection-cover-img"
                              loading="lazy"
                              decoding="async"
                            />
                            <button
                              type="button"
                              className="collection-play-fab"
                              aria-label={`Phát ${col.title}`}
                              onClick={(e) => void handleQuickPlayPlaylist(e, col)}
                            >
                              {quickPlayingId === col.id ? (
                                <Loader2 size={16} className="spin" />
                              ) : (
                                <Play size={16} fill="currentColor" style={{ marginLeft: 1 }} />
                              )}
                            </button>
                          </div>
                          <div className="collection-title">{col.title}</div>
                          <div className="collection-subtitle">{col.subtitle}</div>
                        </div>
                      ))}
                </div>
              </section>
            );

            if (!shelfSections.length) return collectionsShelf;
            return shelfSections.map((section, sectionIdx) => {
              const sectionTracks = section.items
                .filter((i): i is { kind: 'track'; id: string; track: Track } => i.kind === 'track')
                .map((i) => i.track);
              const isQuickPicksGrid = section.id === quickPickSectionId && sectionTracks.length >= 4;

              return (
                <React.Fragment key={section.id}>
                <section className="home-shelf">
                  <div className="shelf-header">
                    <h2>{section.title}</h2>
                    {sectionTracks.length > 0 && (
                      <button
                        type="button"
                        className="text-btn accent-text"
                        onClick={() => playPlaylist(sectionTracks, 0, false)}
                      >
                        Phát tất cả
                      </button>
                    )}
                  </div>

                  {isQuickPicksGrid ? (
                    <div className="quick-picks-grid">
                      {sectionTracks.map((tr, trackIdx) => {
                        const isCurrent = currentTrack?.videoID === tr.videoID;
                        return (
                          <div
                            key={`${section.id}-${tr.videoID}-${trackIdx}`}
                            className={`quick-pick-item lg-card-scroll ${isCurrent ? 'is-current' : ''}`}
                            role="button"
                            tabIndex={0}
                            onPointerDown={() => {
                              prefetchTrackStreams([tr.videoID], true).catch(() => {});
                            }}
                            onClick={() => playSingleTrackWithRadio(tr)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') playSingleTrackWithRadio(tr);
                            }}
                          >
                            <img
                              src={getThumbnailFallback(tr.videoID, tr.thumbnailURL, 'small')}
                              alt={tr.title}
                              className="quick-pick-thumb"
                              loading="lazy"
                              decoding="async"
                            />
                            <div className="quick-pick-meta">
                              <div className={`quick-pick-title ${isCurrent ? 'accent-text' : ''}`}>
                                {tr.title}
                              </div>
                              <div className="quick-pick-sub">
                                {tr.channelName}
                                {tr.duration > 0 ? ` • ${formatTime(tr.duration)}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="icon-hit-btn-sm"
                              aria-label="Tùy chọn"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenTrackActions(tr);
                              }}
                            >
                              <MoreHorizontal size={16} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="shelf-scroll">
                  {section.items.map((item) => {
                    const useWideCard =
                      section.id.startsWith('video-') ||
                      (item.kind === 'playlist' && item.playlist.isMix);

                    if (item.kind === 'playlist') {
                      const pl = item.playlist;
                      const isQuick = quickPlayingId === pl.id;
                      return (
                        <div
                          key={item.id}
                          className={`home-card lg-card-scroll ${useWideCard ? 'is-wide' : ''}`}
                          onClick={() => onOpenRemotePlaylist(pl)}
                          role="button"
                          tabIndex={0}
                        >
                          <div className="home-card-art-wrap is-playlist">
                            <img
                              src={getThumbnailFallback(pl.seedVideoId ?? '', pl.thumbnailURL, 'medium')}
                              alt={pl.title}
                              className="home-card-img"
                              loading="lazy"
                              decoding="async"
                            />
                            <span className={`card-badge ${pl.isMix ? 'is-mix' : ''}`}>
                              <ListMusic size={10} />
                              {pl.isMix ? 'Mix' : 'Playlist'}
                            </span>
                            <button
                              type="button"
                              className="card-quick-play"
                              aria-label="Phát ngay"
                              onClick={(e) => handleQuickPlayPlaylist(e, pl)}
                            >
                              {isQuick ? (
                                <Loader2 size={14} className="spin" />
                              ) : (
                                <Play size={14} fill="currentColor" style={{ marginLeft: 1 }} />
                              )}
                            </button>
                          </div>
                          <div className="home-card-title">{pl.title}</div>
                          <div className="home-card-sub">{pl.subtitle}</div>
                        </div>
                      );
                    }

                    const tr = item.track;
                    const isCurrent = currentTrack?.videoID === tr.videoID;
                    return (
                      <div
                        key={item.id}
                        className={`home-card lg-card-scroll ${useWideCard ? 'is-wide' : ''}`}
                        onPointerDown={() => {
                          prefetchTrackStreams([tr.videoID], true).catch(() => {});
                        }}
                        onClick={() => {
                          playSingleTrackWithRadio(tr);
                        }}
                        role="button"
                        tabIndex={0}
                      >
                        <div className={`home-card-art-wrap ${isCurrent ? 'is-current' : ''}`}>
                          <img
                            src={getThumbnailFallback(tr.videoID, tr.thumbnailURL, 'medium')}
                            alt={tr.title}
                            className="home-card-img"
                            loading="lazy"
                            decoding="async"
                          />
                          {tr.duration > 0 && (
                            <span className="card-duration-pill">{formatTime(tr.duration)}</span>
                          )}
                        </div>
                        <div className="home-card-foot">
                          <div className="home-card-text">
                            <div className={`home-card-title ${isCurrent ? 'accent-text' : ''}`}>
                              {tr.title}
                            </div>
                            <div className="home-card-sub">
                              {tr.channelName}
                              {tr.viewCountText ? ` • ${tr.viewCountText}` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="icon-hit-btn-sm"
                            aria-label="Tùy chọn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenTrackActions(tr);
                            }}
                          >
                            <MoreHorizontal size={16} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                  )}
              </section>
              {sectionIdx === 0 && collectionsShelf}
              </React.Fragment>
              );
            });
          })()}

          <div ref={sentinelRef} className="load-more-sentinel">
            {isLoadingMore && (
              <div className="inline-status">
                <Loader2 size={16} className="spin accent-text" />
                <span>Đang tải thêm đề xuất...</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
