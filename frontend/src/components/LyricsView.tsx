import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownCircle, Loader2, Music2, Quote } from 'lucide-react';
import { fetchTrackLyrics } from '../services/api';
import { LyricLine, LyricWord, Track, TrackLyrics } from '../types/music';

interface LyricsViewProps {
  track: Track;
  currentTime: number;
  isPlaying: boolean;
  isActivePage: boolean;
  isAudioLoading?: boolean;
  audioDuration?: number;
  getExactCurrentTime: () => number;
  onSeek: (time: number) => void;
}

const USER_SCROLL_PAUSE_MS = 4000;
const LYRICS_OFFSET_STORAGE_KEY = 'binmusic_lyrics_offset_v1';
const LYRICS_OFFSET_MIN = -10;
const LYRICS_OFFSET_MAX = 10;
const LYRICS_OFFSET_STEP = 0.5;
const ENHANCED_WORD_RE = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>/g;

function readSavedLyricsOffset(videoID: string): number {
  try {
    const raw = localStorage.getItem(LYRICS_OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const map = JSON.parse(raw) as Record<string, number>;
    const val = Number(map[videoID]);
    return Number.isFinite(val) ? Math.max(LYRICS_OFFSET_MIN, Math.min(LYRICS_OFFSET_MAX, val)) : 0;
  } catch {
    return 0;
  }
}

function saveLyricsOffset(videoID: string, offset: number): void {
  try {
    const raw = localStorage.getItem(LYRICS_OFFSET_STORAGE_KEY);
    const map: Record<string, number> = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    if (Math.abs(offset) < 0.01) {
      delete map[videoID];
    } else {
      map[videoID] = Number(offset.toFixed(1));
    }
    const keys = Object.keys(map);
    if (keys.length > 100) {
      for (const k of keys.slice(0, keys.length - 100)) {
        delete map[k];
      }
    }
    localStorage.setItem(LYRICS_OFFSET_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function formatOffsetLabel(offset: number): string {
  const rounded = Math.round(offset * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0.0s';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}s`;
}

function parseWordTs(minStr: string, secStr: string, fracStr?: string): number {
  const mins = Number(minStr) || 0;
  const secs = Number(secStr) || 0;
  let frac = 0;
  if (fracStr) {
    if (fracStr.length === 1) frac = Number(fracStr) / 10;
    else if (fracStr.length === 2) frac = Number(fracStr) / 100;
    else frac = Number(fracStr) / 1000;
  }
  return mins * 60 + secs + frac;
}

/**
 * Ensures Enhanced LRC tags (`<mm:ss.xx> word`) are parsed into word-level timings even if raw text arrives.
 */
function normalizeLyricLine(line: LyricLine): LyricLine {
  if (line.words && line.words.length > 0) return line;
  if (!line.text || !line.text.includes('<')) return line;
  const matches = Array.from(line.text.matchAll(ENHANCED_WORD_RE));
  if (!matches.length) return line;

  const words: LyricWord[] = [];
  const cleanTokens: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const startTime = parseWordTs(m[1], m[2], m[3]);
    const cStart = (m.index ?? 0) + m[0].length;
    const cEnd = i + 1 < matches.length ? (matches[i + 1].index ?? line.text.length) : line.text.length;
    const seg = line.text.slice(cStart, cEnd).trim();
    if (!seg) continue;
    const endTime =
      i + 1 < matches.length
        ? parseWordTs(matches[i + 1][1], matches[i + 1][2], matches[i + 1][3])
        : Math.max(startTime + 0.4, line.endTime ?? startTime + 0.6);
    words.push({ id: words.length, text: seg, startTime, endTime });
    cleanTokens.push(seg);
  }
  if (!words.length) return line;
  return { ...line, text: cleanTokens.join(' '), words };
}

export const LyricsView: React.FC<LyricsViewProps> = React.memo(
  ({
    track,
    currentTime,
    isPlaying,
    isActivePage,
    isAudioLoading = false,
    audioDuration = 0,
    getExactCurrentTime,
    onSeek,
  }) => {
    const [lyrics, setLyrics] = useState<TrackLyrics | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [smoothTime, setSmoothTime] = useState(currentTime);
    const [lyricsOffset, setLyricsOffset] = useState<number>(() =>
      readSavedLyricsOffset(track.videoID)
    );
    const [isUserScrolling, setIsUserScrolling] = useState(false);

    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});
    const userScrollPauseUntilRef = useRef<number>(0);
    const userScrollTimerRef = useRef<number | null>(null);
    const getExactTimeRef = useRef(getExactCurrentTime);
    getExactTimeRef.current = getExactCurrentTime;

    // Reload saved per-track sync offset whenever track changes
    useEffect(() => {
      setLyricsOffset(readSavedLyricsOffset(track.videoID));
      setIsUserScrolling(false);
      userScrollPauseUntilRef.current = 0;
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
        userScrollTimerRef.current = null;
      }
    }, [track.videoID]);

    useEffect(() => {
      return () => {
        if (userScrollTimerRef.current !== null) {
          window.clearTimeout(userScrollTimerRef.current);
        }
      };
    }, []);

    const adjustOffset = useCallback(
      (delta: number) => {
        setLyricsOffset((prev) => {
          const next = Math.max(
            LYRICS_OFFSET_MIN,
            Math.min(LYRICS_OFFSET_MAX, Math.round((prev + delta) * 10) / 10)
          );
          saveLyricsOffset(track.videoID, next);
          return next;
        });
      },
      [track.videoID]
    );

    const resetOffset = useCallback(() => {
      setLyricsOffset(0);
      saveLyricsOffset(track.videoID, 0);
    }, [track.videoID]);

    const normalizedLines = useMemo(() => {
      if (!lyrics?.lines) return [];
      return lyrics.lines.map(normalizeLyricLine);
    }, [lyrics]);

    const resolvedMode: 'synced' | 'plain' | 'none' = useMemo(() => {
      if (!lyrics || normalizedLines.length === 0) return 'none';
      if (lyrics.type === 'none') return 'none';
      const isSyncedFlag = lyrics.synced ?? lyrics.isSynced;
      if (lyrics.type === 'plain' || !isSyncedFlag) return 'plain';
      return 'synced';
    }, [lyrics, normalizedLines.length]);

    // Keep synced immediately on seek / pause / track change
    useEffect(() => {
      setSmoothTime(getExactTimeRef.current());
    }, [currentTime, isPlaying, isAudioLoading, track.videoID]);

    // 60fps word-level progress ticker (active ONLY when Lyrics tab is visible, playing, and tab not hidden)
    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || !isPlaying || isAudioLoading) return;
      let rafId: number | null = null;
      const tick = () => {
        if (document.hidden) {
          rafId = null;
          return;
        }
        const exact = getExactTimeRef.current();
        setSmoothTime((prev) => (Math.abs(prev - exact) >= 0.016 ? exact : prev));
        rafId = window.requestAnimationFrame(tick);
      };
      const startLoop = () => {
        if (rafId !== null || document.hidden) return;
        rafId = window.requestAnimationFrame(tick);
      };
      const stopLoop = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
      };
      const onVisChange = () => {
        if (document.hidden) stopLoop();
        else startLoop();
      };
      document.addEventListener('visibilitychange', onVisChange);
      startLoop();
      return () => {
        stopLoop();
        document.removeEventListener('visibilitychange', onVisChange);
      };
    }, [isActivePage, resolvedMode, isPlaying, isAudioLoading]);

    const queryDuration = track.duration > 0 ? track.duration : Math.round(audioDuration);

    useEffect(() => {
      let active = true;
      const controller = new AbortController();
      userScrollPauseUntilRef.current = 0;
      setIsLoading(true);
      setLyrics(null);
      const timerId = window.setTimeout(() => {
        fetchTrackLyrics({ ...track, duration: queryDuration }, controller.signal)
          .then((res) => {
            if (active && !controller.signal.aborted) setLyrics(res);
          })
          .catch(() => {
            if (active && !controller.signal.aborted) setLyrics(null);
          })
          .finally(() => {
            if (active && !controller.signal.aborted) setIsLoading(false);
          });
      }, 280);
      return () => {
        active = false;
        window.clearTimeout(timerId);
        controller.abort();
      };
    }, [track.videoID, track.title, track.channelName, queryDuration]);

    const effectiveTime = smoothTime + lyricsOffset;

    const activeIndex = useMemo(() => {
      if (resolvedMode !== 'synced') return -1;
      let matched = -1;
      for (let i = 0; i < normalizedLines.length; i++) {
        const lineTime = normalizedLines[i].time;
        if (lineTime !== null && lineTime <= effectiveTime) {
          matched = i;
        } else {
          break;
        }
      }
      return matched;
    }, [resolvedMode, normalizedLines, effectiveTime]);

    const scrollToLineIndex = useCallback((idx: number) => {
      if (idx < 0) return;
      const container = scrollContainerRef.current;
      const el = lineRefs.current[idx];
      if (!container || !el) return;

      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const elTopInScroll = elRect.top - containerRect.top + container.scrollTop;
      const targetTop = Math.max(
        0,
        elTopInScroll - container.clientHeight * 0.46 + elRect.height * 0.5
      );
      container.scrollTo({
        top: targetTop,
        behavior: 'smooth',
      });
    }, []);

    const pauseAutoScrollForUser = useCallback(() => {
      userScrollPauseUntilRef.current = Date.now() + USER_SCROLL_PAUSE_MS;
      setIsUserScrolling(true);
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
      }
      userScrollTimerRef.current = window.setTimeout(() => {
        userScrollTimerRef.current = null;
        setIsUserScrolling(false);
      }, USER_SCROLL_PAUSE_MS);
    }, []);

    const resumeAutoScrollNow = useCallback(() => {
      userScrollPauseUntilRef.current = 0;
      setIsUserScrolling(false);
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
        userScrollTimerRef.current = null;
      }
      scrollToLineIndex(activeIndex);
    }, [activeIndex, scrollToLineIndex]);

    // Smooth vertical auto-scroll centered inside .lyrics-scroll (paused 4s when user manually scrolls)
    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || activeIndex < 0) return;
      if (Date.now() < userScrollPauseUntilRef.current) return;
      scrollToLineIndex(activeIndex);
    }, [isActivePage, resolvedMode, activeIndex, scrollToLineIndex]);

    if (isLoading) {
      return (
        <div className="lyrics-empty">
          <Loader2 size={28} className="spin accent-text" />
          <p>Đang tìm lời bài hát...</p>
        </div>
      );
    }

    if (resolvedMode === 'none' || !lyrics) {
      return (
        <div className="lyrics-empty">
          <Quote size={34} className="muted-icon" />
          <p>{lyrics?.reason || 'Chưa có lời cho bài hát này'}</p>
        </div>
      );
    }

    if (resolvedMode === 'plain') {
      const plainNote =
        lyrics.note || 'Lời bài hát này chưa hỗ trợ chạy theo nhịp';

      return (
        <div className="lyrics-scroll">
          <div className="lyrics-list" style={{ gap: 14, paddingTop: 18 }}>
            <div className="lyrics-note-pill">
              <Music2 size={12} className="accent-text" />
              <span>{plainNote}</span>
            </div>

            {normalizedLines.map((line) => (
              <p
                key={line.id}
                className="lyric-line is-plain"
                style={{ margin: 0, fontSize: 17.5, lineHeight: 1.55 }}
              >
                {line.text}
              </p>
            ))}

            <div className="lyrics-footer">
              <div className="lyrics-source">Nguồn: {lyrics.source}</div>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="lyrics-stage-wrap">
        <div
          ref={scrollContainerRef}
          className="lyrics-scroll apple-lyrics-scroll"
          onTouchStart={pauseAutoScrollForUser}
          onWheel={pauseAutoScrollForUser}
        >
          <div className="lyrics-list apple-lyrics-list">
            {normalizedLines.map((line, index) => {
              const isActive = index === activeIndex;
              const isPast = activeIndex >= 0 && index < activeIndex;
              const isUpcoming = activeIndex < 0 || index > activeIndex;

              return (
                <button
                  key={line.id}
                  type="button"
                  ref={(el) => {
                    lineRefs.current[index] = el;
                  }}
                  className={`apple-lyric-line ${isActive ? 'is-active' : ''} ${isPast ? 'is-past' : ''} ${isUpcoming ? 'is-upcoming' : ''}`}
                  onClick={() => {
                    if (line.time !== null) {
                      userScrollPauseUntilRef.current = 0;
                      setIsUserScrolling(false);
                      if (userScrollTimerRef.current !== null) {
                        window.clearTimeout(userScrollTimerRef.current);
                        userScrollTimerRef.current = null;
                      }
                      onSeek(Math.max(0, line.time - lyricsOffset));
                    }
                  }}
                >
                  {isActive && line.words.length > 0 ? (
                    <span className="apple-lyric-words">
                      {line.words.map((w, wIdx) => {
                        const span = Math.max(0.08, w.endTime - w.startTime);
                        const pct =
                          effectiveTime <= w.startTime
                            ? 0
                            : effectiveTime >= w.endTime
                              ? 100
                              : Math.round(((effectiveTime - w.startTime) / span) * 100);
                        const isWordActive = effectiveTime >= w.startTime && effectiveTime < w.endTime;
                        return (
                          <React.Fragment key={w.id}>
                            {wIdx > 0 ? ' ' : ''}
                            <span
                              className={`apple-word ${isWordActive ? 'is-singing' : ''} ${pct >= 100 ? 'is-done' : ''}`}
                              style={{ ['--word-pct' as string]: `${pct}%` }}
                            >
                              {w.text}
                            </span>
                          </React.Fragment>
                        );
                      })}
                    </span>
                  ) : (
                    line.text
                  )}
                </button>
              );
            })}

            <div className="lyrics-footer">
              <div className="lyrics-source">
                Nguồn: {lyrics.source} • Chạm vào câu hát để tua
              </div>
            </div>
          </div>
        </div>

        {/* Floating Resume Auto-Scroll button when user manually scrolls */}
        {isUserScrolling && activeIndex >= 0 && (
          <button
            type="button"
            className="lyrics-resume-btn"
            onClick={resumeAutoScrollNow}
          >
            <ArrowDownCircle size={14} />
            <span>Quay lại câu đang hát</span>
          </button>
        )}

        {/* Sync Offset Control (-0.5s | 0.0s | +0.5s) persisted per track */}
        <div
          className="lyrics-offset-bar"
          role="group"
          aria-label="Điều chỉnh đồng bộ lời bài hát"
          onTouchStart={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="lyrics-offset-btn"
            onClick={() => adjustOffset(-LYRICS_OFFSET_STEP)}
            title="Lời chạy chậm hơn 0.5 giây"
          >
            -0.5s
          </button>
          <button
            type="button"
            className={`lyrics-offset-val ${Math.abs(lyricsOffset) >= 0.05 ? 'is-shifted' : ''}`}
            onClick={resetOffset}
            title="Chạm để đặt lại về 0.0s"
          >
            {formatOffsetLabel(lyricsOffset)}
          </button>
          <button
            type="button"
            className="lyrics-offset-btn"
            onClick={() => adjustOffset(LYRICS_OFFSET_STEP)}
            title="Lời chạy sớm hơn 0.5 giây"
          >
            +0.5s
          </button>
        </div>
      </div>
    );
  }
);
