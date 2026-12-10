import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ListFilter,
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
  fetchHomeCollections,
  fetchHomeFeed,
  fetchRemotePlaylistTracks,
  getCachedHomeCollections,
  getCachedHomeFeed,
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
import { formatTime, getThumbnailFallback } from '../utils/time';

interface HomePageProps {
  authRevision: number;
  isYoutubeLoggedIn: boolean;
  youtubeAccountName: string | null;
  isYoutubeSessionExpired: boolean;
  onSessionExpired: () => void;
  onOpenRemotePlaylist: (playlist: RemotePlaylist) => void;
  onOpenTrackActions: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

function rotateSectionsByStep(
  incoming: HomeSection[],
  stepOffset: number
): HomeSection[] {
  if (stepOffset <= 0) return incoming;
  return incoming.map((sec) => {
    const len = sec.items.length;
    if (len <= 1) return sec;
    const shift = stepOffset % len;
    if (shift === 0) return sec;
    return {
      ...sec,
      items: [...sec.items.slice(shift), ...sec.items.slice(0, shift)],
    };
  });
}

export const HomePage: React.FC<HomePageProps> = React.memo(({
  authRevision,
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
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [quickPlayingId, setQuickPlayingId] = useState<string | null>(null);
  const [collections, setCollections] = useState<RemotePlaylist[]>(
    () => getCachedHomeCollections() ?? []
  );
  const [collectionsLoading, setCollectionsLoading] = useState<boolean>(
    () => !getCachedHomeCollections()
  );

  useEffect(() => {
    let active = true;
    const cached = getCachedHomeCollections();
    if (cached) {
      setCollections(cached);
      setCollectionsLoading(false);
      return;
    }
    setCollectionsLoading(true);
    fetchHomeCollections(12)
      .then((list) => {
        if (active) setCollections(list);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setCollectionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [authRevision]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const pageRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const pullDistanceRef = useRef(0);
  const refreshOffsetRef = useRef(0);
  const isRefreshingRef = useRef(false);
  isRefreshingRef.current = isRefreshing;

  const loadInitial = useCallback(
    async (showLoader = true, forceRefresh = false) => {
      if (showLoader) setIsLoading(true);
      setErrorMessage(null);
      setContinuationToken(null);
      try {
        const page = await fetchHomeFeed(feedMode, null, forceRefresh);
        if (page.fallback_reason) {
          console.warn('[BinMusic Home]', page.fallback_reason, {
            feed_source: page.feed_source,
          });
        }
        const rawIncomingSections = page.sections ?? [];
        const incomingSections =
          page.feed_source === 'youtube_account_personalized'
            ? rawIncomingSections.map((sec, idx) =>
                idx === 0 || sec.title.toLowerCase() === 'thịnh hành'
                  ? { ...sec, title: 'Đề xuất cho bạn' }
                  : sec
              )
            : rawIncomingSections;
        let finalSections = incomingSections;
        if (forceRefresh) {
          refreshOffsetRef.current += 3;
          finalSections = rotateSectionsByStep(incomingSections, refreshOffsetRef.current);
          setSections(finalSections);
          // Reset horizontal scroll of each shelf to the front so the next 3 items are immediately visible
          pageRef.current?.querySelectorAll('.shelf-scroll').forEach((el) => {
            el.scrollTo({ left: 0, behavior: 'smooth' });
          });
        } else {
          setSections(incomingSections);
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
        setErrorMessage(err instanceof Error ? err.message : 'Không thể tải Trang chủ.');
      } finally {
        setIsLoading(false);
      }
    },
    [feedMode, onSessionExpired]
  );

  const triggerPullRefresh = useCallback(async () => {
    if (isRefreshingRef.current) return;
    setIsRefreshing(true);
    invalidateClientHomeCache();
    try {
      await loadInitial(false, true);
    } finally {
      setIsRefreshing(false);
      setPullDistance(0);
      pullDistanceRef.current = 0;
    }
  }, [loadInitial]);

  // Global PullToRefresh wrapper in App.tsx handles pull-to-refresh for Home & all tabs
  void triggerPullRefresh;
  void pullStartYRef;
  void pullDistanceRef;
  void setPullDistance;

  const prevAuthRevisionRef = useRef<number>(authRevision);

  useEffect(() => {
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
  }, [feedMode, loadInitial, authRevision]);

  const loadMore = useCallback(async () => {
    if (isLoading || isLoadingMore || !continuationToken) return;
    setIsLoadingMore(true);
    try {
      const next = await fetchHomeFeed(feedMode, continuationToken);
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
      setContinuationToken(null);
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

    const deduped = sections
      .map((sec) => {
        const filteredItems = sec.items.filter((it) => {
          if (filterMode === 'playlistsOnly' && it.kind !== 'playlist') return false;
          if (it.kind !== 'playlist') return true;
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
  }, [filterMode, sections, collections]);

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
      {/* Native Pull-to-Refresh Indicator */}
      <div
        className={`ptr-indicator ${isRefreshing ? 'is-refreshing' : ''}`}
        style={{
          height: isRefreshing ? 46 : pullDistance > 0 ? Math.round(pullDistance) : 0,
          opacity: isRefreshing ? 1 : Math.min(1, pullDistance / 40),
        }}
        aria-live="polite"
      >
        <div className="ptr-pill">
          {isRefreshing ? (
            <>
              <Loader2 size={15} className="spin accent-text" />
              <span>Đang làm mới đề xuất...</span>
            </>
          ) : (
            <>
              <ArrowDown
                size={15}
                className="accent-text"
                style={{
                  transform: pullDistance >= 52 ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 0.18s ease',
                }}
              />
              <span>{pullDistance >= 52 ? 'Thả tay để làm mới' : 'Kéo xuống để làm mới'}</span>
            </>
          )}
        </div>
      </div>

      <header className="page-top-header">
        <h1>Trang chủ</h1>
        <div className="header-actions">
          <button
            type="button"
            className={`filter-chip ${filterMode === 'playlistsOnly' ? 'is-active' : ''}`}
            onClick={() =>
              setFilterMode((prev) => (prev === 'all' ? 'playlistsOnly' : 'all'))
            }
          >
            <ListFilter size={15} />
            <span>{filterMode === 'playlistsOnly' ? 'Playlist & Mix' : 'Tất cả'}</span>
          </button>

          {isYoutubeLoggedIn && (
            <span
              title={youtubeAccountName ? `Đề xuất riêng: ${youtubeAccountName}` : 'Đã kết nối YouTube'}
              className="accent-text"
              style={{ display: 'flex' }}
            >
              <CheckCircle2 size={18} />
            </span>
          )}
        </div>
      </header>

      {(isPersonalized || isYoutubeLoggedIn) && !isYoutubeSessionExpired && (
        <div
          className="guest-banner lg-surface"
          style={{
            borderColor: 'rgba(0, 229, 163, 0.3)',
            background:
              'linear-gradient(145deg, rgba(0, 229, 163, 0.14) 0%, rgba(255, 255, 255, 0.04) 100%), rgba(16, 18, 26, 0.48)',
            padding: '8px 12px',
          }}
        >
          <Sparkles size={15} className="accent-text shrink-0" />
          <span style={{ flex: 1, color: 'rgba(255,255,255,0.92)', fontWeight: 500 }}>
            Đề xuất cá nhân hóa từ YouTube{youtubeAccountName ? ` • ${youtubeAccountName}` : ''}
          </span>
        </div>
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
      ) : displayedSections.length === 0 ? (
        <div className="center-state">
          <ListMusic size={36} className="muted-icon" />
          <h3>
            {filterMode === 'playlistsOnly'
              ? 'Chưa có Playlist & Mix ở mục này'
              : 'Chưa có nội dung đề xuất'}
          </h3>
          {filterMode === 'playlistsOnly' && (
            <button type="button" className="pill-accent" onClick={() => setFilterMode('all')}>
              Xem tất cả
            </button>
          )}
        </div>
      ) : (
        <div className="home-sections">
          {(() => {
            const quickPickSectionId =
              displayedSections.find((sec) => {
                if (sec.id.startsWith('video-')) return false;
                const trackCount = sec.items.filter((i) => i.kind === 'track').length;
                return trackCount >= 4 && trackCount >= Math.ceil(sec.items.length * 0.7);
              })?.id ?? null;

            const collectionsShelf = (collectionsLoading || collections.length > 0) && (
              <section key="binmusic-curated-collections" className="home-shelf">
                <div className="shelf-header">
                  <h2>Tuyển tập &amp; Album nổi bật</h2>
                </div>
                <div className="collections-scroll-row">
                  {collectionsLoading && collections.length === 0
                    ? Array.from({ length: 5 }).map((_, i) => (
                        <div key={`col-skel-${i}`} className="collection-card">
                          <div className="collection-cover-skeleton" />
                          <div className="collection-line-skeleton" style={{ width: '82%' }} />
                          <div className="collection-line-skeleton" style={{ width: '64%' }} />
                        </div>
                      ))
                    : collections.map((col) => (
                        <div
                          key={col.id}
                          className="collection-card"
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

            return displayedSections.map((section, sectionIdx) => {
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
                            className={`quick-pick-item ${isCurrent ? 'is-current' : ''}`}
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
                          className={`home-card ${useWideCard ? 'is-wide' : ''}`}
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
                        className={`home-card ${useWideCard ? 'is-wide' : ''}`}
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
