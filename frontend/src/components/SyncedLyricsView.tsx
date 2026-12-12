import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownCircle, ChevronDown, Loader2, Music2, Quote, Timer } from 'lucide-react';
import { changeLyricOffset, readLyricOffset, syncLyricOffset } from '../utils/lyricOffset';
import { fetchTrackLyrics } from '../services/api';
import { LyricLine, LyricWord, Track, TrackLyrics } from '../types/music';

interface SyncedLyricsViewProps {
  track: Track;
  currentTime: number;
  isPlaying: boolean;
  isActivePage: boolean;
  isAudioLoading?: boolean;
  audioDuration?: number;
  getAccuratePlaybackTimeSec: (offset?: number, requirePlaying?: boolean, videoId?: string) => number | null;
  onSeek: (time: number) => void;
}

const USER_SCROLL_PAUSE_MS = 3500;

function estimateWordTimes(line: LyricLine, nextTime: number | null | undefined): LyricLine {
  if (line.time === null || line.words?.length) return line;
  const start = line.time;
  const end = Math.max(start + 0.1, line.endTime ?? Math.min(nextTime ?? start + 5, start + 7));
  const tokens = line.text.trim().split(/\s+/).filter(Boolean);
  const weight = tokens.reduce((total, token) => total + token.length, 0);
  let cursor = start;
  const words = tokens.map((text, id) => {
    const startTime = cursor;
    cursor += (end - start) * text.length / weight;
    return { id, text, startTime, endTime: cursor };
  });
  return { ...line, words };
}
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
  const prefix = line.text.slice(0, matches[0].index).trim();
  if (prefix) {
    const first = parseWordTs(matches[0][1], matches[0][2], matches[0][3]);
    words.push({ id: 0, text: prefix, startTime: line.time ?? first, endTime: first });
    cleanTokens.push(prefix);
  }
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
  line, index, state, setLineRef, seekToLine,
}: {
  line: LyricLine;
  index: number;
  state: 'active' | 'past' | 'upcoming';
  setLineRef: (index: number, element: HTMLButtonElement | null) => void;
  seekToLine: (time: number | null) => void;
}) => (
  <button
    type="button"
    ref={(element) => setLineRef(index, element)}
    className={`apple-lyric-line is-${state}`}
    onClick={() => seekToLine(line.time)}
  >
    {state === 'active' && line.words.length > 0 ? (
      <span className="apple-lyric-words">
        {line.words.map((word, wordIndex) => (
          <React.Fragment key={word.id}>
            {wordIndex > 0 ? ' ' : ''}
            <span className="apple-word">{word.text}</span>
          </React.Fragment>
        ))}
      </span>
    ) : line.text}
  </button>
));

export const SyncedLyricsView: React.FC<SyncedLyricsViewProps> = React.memo(
  ({
    track,
    currentTime,
    isPlaying,
    isActivePage,
    isAudioLoading = false,
    audioDuration = 0,
    getAccuratePlaybackTimeSec,
    onSeek,
  }) => {
    const [lyrics, setLyrics] = useState<TrackLyrics | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [activeIndex, setActiveIndex] = useState(-1);
    const activeIndexRef = useRef(-1);
    const [manualOffset, setManualOffset] = useState(() => readLyricOffset(track.videoID).value);
    const manualOffsetRef = useRef(manualOffset);
    const [showOffsets, setShowOffsets] = useState(false);

    useEffect(() => {
      if (!isActivePage) return;
      const controller = new AbortController();
      const sync = () => {
        void syncLyricOffset(track.videoID, controller.signal).then(value => {
          if (value !== null && !controller.signal.aborted) {
            manualOffsetRef.current = value;
            setManualOffset(value);
          }
        }).catch(() => {});
      };
      sync();
      window.addEventListener('online', sync);
      return () => {
        controller.abort();
        window.removeEventListener('online', sync);
      };
    }, [isActivePage, track.videoID]);

    const adjustOffset = (delta: number | null) => {
      const value = changeLyricOffset(track.videoID, delta === null ? 0 : manualOffsetRef.current + delta);
      manualOffsetRef.current = value;
      setManualOffset(value);
    };
    const [isUserScrolling, setIsUserScrolling] = useState(false);

    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});
    const userScrollTimerRef = useRef<number | null>(null);
    useEffect(() => {
      setIsUserScrolling(false);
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
      if (lyrics.type !== 'synced' && !(lyrics.synced ?? lyrics.isSynced)) return lines;
      const timed = lines.filter(line => line.time !== null).sort((a, b) => a.time! - b.time!);
      return timed.map((line, index) => estimateWordTimes(line, timed[index + 1]?.time));
    }, [lyrics]);

    const resolvedMode: 'synced' | 'plain' | 'none' = useMemo(() => {
      if (!lyrics || normalizedLines.length === 0) return 'none';
      if (lyrics.type === 'none') return 'none';
      const isSyncedFlag = lyrics.synced ?? lyrics.isSynced;
      if (lyrics.type === 'plain' || (lyrics.type !== 'synced' && !isSyncedFlag)) return 'plain';
      return 'synced';
    }, [lyrics, normalizedLines.length]);

    const queryDuration = Math.round((audioDuration > 0 ? audioDuration : track.duration || 0) * 10) / 10;

    useEffect(() => {
      let active = true;
      const controller = new AbortController();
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

    const autoOffset = lyrics?.suggested_offset_sec ?? lyrics?.auto_offset ?? 0;
    const sampleTime = useCallback((heardTime: number) => {
      const time = heardTime - autoOffset;
      let lo = 0;
      let hi = normalizedLines.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (normalizedLines[mid].time! <= time) lo = mid + 1;
        else hi = mid;
      }
      const index = lo - 1;
      if (activeIndexRef.current !== index) {
        activeIndexRef.current = index;
        setActiveIndex(index);
        return;
      }
      const elements = lineRefs.current[index]?.querySelectorAll<HTMLElement>('.apple-word');
      if (!elements?.length) return;
      normalizedLines[index].words.forEach((word, i) => {
        const progress = Math.max(0, Math.min(1, (time - word.startTime) / Math.max(0.08, word.endTime - word.startTime)));
        const element = elements[i];
        if (!element) return;
        const pct = `${Math.round(progress * 100)}%`;
        if (element.style.getPropertyValue('--word-pct') !== pct) element.style.setProperty('--word-pct', pct);
        element.classList.toggle('is-singing', progress > 0 && progress < 1);
      });
    }, [autoOffset, normalizedLines]);

    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || isAudioLoading || isPlaying) return;
      const time = getAccuratePlaybackTimeSec(manualOffset, false, track.videoID);
      if (time !== null) sampleTime(time);
    }, [activeIndex, currentTime, getAccuratePlaybackTimeSec, isActivePage, isAudioLoading, isPlaying,
        manualOffset, resolvedMode, sampleTime, track.videoID]);

    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || !isPlaying || isAudioLoading) return;
      let frame = 0;
      const tick = () => {
        if (document.hidden) { frame = 0; return; }
        const time = getAccuratePlaybackTimeSec(manualOffset, true, track.videoID);
        if (time !== null) sampleTime(time);
        frame = requestAnimationFrame(tick);
      };
      const onVisibility = () => {
        if (document.hidden) {
          cancelAnimationFrame(frame);
          frame = 0;
        } else if (!frame) {
          frame = requestAnimationFrame(tick);
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      onVisibility();
      return () => {
        cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', onVisibility);
      };
    }, [getAccuratePlaybackTimeSec, isActivePage, isAudioLoading, isPlaying, manualOffset, resolvedMode, sampleTime, track.videoID]);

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
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }, []);

    const pauseAutoScrollForUser = useCallback(() => {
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
      setIsUserScrolling(false);
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
        userScrollTimerRef.current = null;
      }
      scrollToLineIndex(activeIndex);
    }, [activeIndex, scrollToLineIndex]);

    // Smooth vertical auto-scroll centered inside .lyrics-scroll (paused while the user reads ahead)
    useEffect(() => {
      if (!isActivePage || resolvedMode !== 'synced' || activeIndex < 0) return;
      if (isUserScrolling) return;
      scrollToLineIndex(activeIndex);
    }, [isActivePage, isUserScrolling, resolvedMode, activeIndex, scrollToLineIndex]);

    const setLineRef = useCallback((index: number, element: HTMLButtonElement | null) => {
      lineRefs.current[index] = element;
    }, []);

    const seekToLine = useCallback((time: number | null) => {
      if (time === null) return;
      setIsUserScrolling(false);
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
        userScrollTimerRef.current = null;
      }
      onSeek(Math.max(0, time + autoOffset - manualOffset));
    }, [autoOffset, manualOffset, onSeek]);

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
        <div className="lyrics-scroll apple-lyrics-scroll">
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
        <div className="lyric-offset-controls" role="group" aria-label="Lệch nhịp lyric">
          <button
            type="button"
            className="lyric-offset-trigger"
            aria-expanded={showOffsets}
            onClick={() => setShowOffsets(open => !open)}
          >
            <Timer size={14} aria-hidden="true" />
            <span>Độ lệch lời</span>
            <output aria-live="polite">{manualOffset > 0 ? '+' : ''}{manualOffset.toFixed(1)}s</output>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          {showOffsets && <div className="lyric-offset-steps">
            <button type="button" aria-label="Lời muộn hơn 0,5 giây" onClick={() => adjustOffset(-0.5)}>−0.5s</button>
            <button type="button" aria-label="Lời muộn hơn 0,1 giây" onClick={() => adjustOffset(-0.1)}>−0.1s</button>
            <button type="button" aria-label="Đặt lại độ lệch lời" onClick={() => adjustOffset(null)}>0.0s</button>
            <button type="button" aria-label="Lời sớm hơn 0,1 giây" onClick={() => adjustOffset(0.1)}>+0.1s</button>
            <button type="button" aria-label="Lời sớm hơn 0,5 giây" onClick={() => adjustOffset(0.5)}>+0.5s</button>
          </div>}
        </div>
        <div
          ref={scrollContainerRef}
          className="lyrics-scroll apple-lyrics-scroll"
          onClick={() => setShowOffsets(true)}
          onTouchMove={pauseAutoScrollForUser}
          onWheel={pauseAutoScrollForUser}
        >
          <div className="lyrics-list apple-lyrics-list">
            {normalizedLines.map((line, index) => (
              <SyncedLyricLine
                key={line.id}
                index={index}
                line={line}
                state={index === activeIndex ? 'active' : index < activeIndex ? 'past' : 'upcoming'}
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
