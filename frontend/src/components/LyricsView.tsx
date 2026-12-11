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
  lyricIntroStart: number;
  getAudioElement: () => HTMLAudioElement | null;
  onSeek: (time: number) => void;
}

const USER_SCROLL_PAUSE_MS = 4000;
const ENHANCED_WORD_RE = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>/g;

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

const SyncedLyricLine = React.memo(({
  line, index, state, effectiveTime, setLineRef, seekToLine,
}: {
  line: LyricLine;
  index: number;
  state: 'active' | 'past' | 'upcoming';
  effectiveTime?: number;
  setLineRef: (index: number, element: HTMLButtonElement | null) => void;
  seekToLine: (time: number | null) => void;
}) => (
  <button
    type="button"
    ref={(element) => setLineRef(index, element)}
    className={`apple-lyric-line is-${state}`}
    onClick={() => seekToLine(line.time)}
  >
    {effectiveTime !== undefined && line.words.length > 0 ? (
      <span className="apple-lyric-words">
        {line.words.map((word, wordIndex) => {
          const span = Math.max(0.08, word.endTime - word.startTime);
          const progress = Math.round(Math.max(0, Math.min(1, (effectiveTime - word.startTime) / span)) * 100);
          const singing = effectiveTime >= word.startTime && effectiveTime < word.endTime;
          return (
            <React.Fragment key={word.id}>
              {wordIndex > 0 ? ' ' : ''}
              <span
                className={`apple-word ${singing ? 'is-singing' : ''} ${progress >= 100 ? 'is-done' : ''}`}
                style={{ ['--word-pct' as string]: `${progress}%` }}
              >
                {word.text}
              </span>
            </React.Fragment>
          );
        })}
      </span>
    ) : line.text}
  </button>
));

export const LyricsView: React.FC<LyricsViewProps> = React.memo(
  ({
    track,
    currentTime,
    isPlaying,
    isActivePage,
    isAudioLoading = false,
    audioDuration = 0,
    lyricIntroStart,
    getAudioElement,
    onSeek,
  }) => {
    const [lyrics, setLyrics] = useState<TrackLyrics | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [smoothTime, setSmoothTime] = useState(currentTime);
    const [isUserScrolling, setIsUserScrolling] = useState(false);

    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});
    const userScrollPauseUntilRef = useRef<number>(0);
    const userScrollTimerRef = useRef<number | null>(null);
    useEffect(() => {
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

    const normalizedLines = useMemo(() => {
      if (!lyrics?.lines) return [];
      const lines = lyrics.lines.map(normalizeLyricLine);
      return lyrics.type === 'synced' || (lyrics.synced ?? lyrics.isSynced)
        ? lines.filter((line) => line.time !== null).sort((a, b) => a.time! - b.time!)
        : lines;
    }, [lyrics]);

    const resolvedMode: 'synced' | 'plain' | 'none' = useMemo(() => {
      if (!lyrics || normalizedLines.length === 0) return 'none';
      if (lyrics.type === 'none') return 'none';
      const isSyncedFlag = lyrics.synced ?? lyrics.isSynced;
      if (lyrics.type === 'plain' || !isSyncedFlag) return 'plain';
      return 'synced';
    }, [lyrics, normalizedLines.length]);

    useEffect(() => {
      if (isPlaying && !isAudioLoading) return;
      const audio = getAudioElement();
      setSmoothTime(audio && Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime);
    }, [currentTime, getAudioElement, isPlaying, isAudioLoading, track.videoID]);

    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || !isPlaying || isAudioLoading) return;
      let rafId: number | null = null;
      let lastDeck: HTMLAudioElement | null = null;
      let lastAudioTime = -1;
      let lastAudioTickPerfTime = 0;
      const tick = (now: number) => {
        if (document.hidden) {
          rafId = null;
          return;
        }
        const deck = getAudioElement();
        if (deck && Number.isFinite(deck.currentTime)) {
          const sampled = deck.currentTime;
          const canAdvance = !deck.paused && !deck.ended && !deck.seeking && deck.readyState >= 3;
          if (deck !== lastDeck || sampled !== lastAudioTime || !canAdvance) {
            lastDeck = deck;
            lastAudioTime = sampled;
            lastAudioTickPerfTime = now;
          }
          const elapsed = canAdvance ? Math.min((now - lastAudioTickPerfTime) / 1000, 0.35) : 0;
          const projected = sampled + elapsed * deck.playbackRate;
          setSmoothTime(Number.isFinite(deck.duration) ? Math.min(projected, deck.duration) : projected);
        }
        rafId = window.requestAnimationFrame(tick);
      };
      const startLoop = () => {
        if (rafId !== null || document.hidden) return;
        lastDeck = null;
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
    }, [getAudioElement, isActivePage, resolvedMode, isPlaying, isAudioLoading, track.videoID]);

    const queryDuration = Math.round(audioDuration > 0 ? audioDuration : track.duration || 0);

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

    // The deck uses absolute media time even after SponsorBlock seeks past the intro.
    const autoOffset = lyrics?.source === 'LRCLib' && lyricIntroStart > 0
      ? lyricIntroStart : (lyrics?.auto_offset ?? 0);
    const effectiveTime = smoothTime - autoOffset + 0.12;

    const activeIndex = useMemo(() => {
      if (resolvedMode !== 'synced') return -1;
      let lo = 0;
      let hi = normalizedLines.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (normalizedLines[mid].time! <= effectiveTime) lo = mid + 1;
        else hi = mid;
      }
      return lo - 1;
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
        elTopInScroll - (container.clientHeight - elRect.height) / 2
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

    const setLineRef = useCallback((index: number, element: HTMLButtonElement | null) => {
      lineRefs.current[index] = element;
    }, []);

    const seekToLine = useCallback((time: number | null) => {
      if (time === null) return;
      userScrollPauseUntilRef.current = 0;
      setIsUserScrolling(false);
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
        userScrollTimerRef.current = null;
      }
      onSeek(Math.max(0, time + autoOffset));
    }, [autoOffset, onSeek]);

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
            {normalizedLines.map((line, index) => (
              <SyncedLyricLine
                key={line.id}
                index={index}
                line={line}
                state={index === activeIndex ? 'active' : index < activeIndex ? 'past' : 'upcoming'}
                effectiveTime={index === activeIndex ? effectiveTime : undefined}
                setLineRef={setLineRef}
                seekToLine={seekToLine}
              />
            ))}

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

      </div>
    );
  }
);
