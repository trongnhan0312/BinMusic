import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Music2, Quote } from 'lucide-react';
import { fetchTrackLyrics } from '../services/api';
import { Track, TrackLyrics } from '../types/music';

interface LyricsPanelProps {
  track: Track;
  currentTime: number;
  isPlaying: boolean;
  isActivePage: boolean;
  isAudioLoading?: boolean;
  audioDuration?: number;
  getExactCurrentTime: () => number;
  onSeek: (time: number) => void;
}

export const LyricsPanel: React.FC<LyricsPanelProps> = ({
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

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const getExactTimeRef = useRef(getExactCurrentTime);
  getExactTimeRef.current = getExactCurrentTime;

  const resolvedMode: 'synced' | 'plain' | 'none' = useMemo(() => {
    if (!lyrics) return 'none';
    if (lyrics.type === 'none' || lyrics.lines.length === 0) return 'none';
    if (lyrics.type === 'plain' || !lyrics.isSynced) return 'plain';
    return 'synced';
  }, [lyrics]);

  // Keep synced immediately on seek / pause / track change
  useEffect(() => {
    setSmoothTime(getExactTimeRef.current());
  }, [currentTime, isPlaying, isAudioLoading, track.videoID]);

  // Read exact hardware <audio>.currentTime via rAF (zero interpolation drift, only while Lyrics tab is visible)
  useEffect(() => {
    if (!isActivePage || resolvedMode !== 'synced' || !isPlaying || isAudioLoading) return;
    let rafId: number | null = null;
    const tick = () => {
      const exact = getExactTimeRef.current();
      setSmoothTime((prev) => (Math.abs(prev - exact) >= 0.02 ? exact : prev));
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isActivePage, resolvedMode, isPlaying, isAudioLoading]);

  const queryDuration = track.duration > 0 ? track.duration : Math.round(audioDuration);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setLyrics(null);
    fetchTrackLyrics({ ...track, duration: queryDuration })
      .then((res) => {
        if (active) setLyrics(res);
      })
      .catch(() => {
        if (active) setLyrics(null);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [track.videoID, track.title, track.channelName, queryDuration]);

  const activeIndex = useMemo(() => {
    if (resolvedMode !== 'synced' || !lyrics) return -1;
    let matched = -1;
    for (let i = 0; i < lyrics.lines.length; i++) {
      const lineTime = lyrics.lines[i].time;
      if (lineTime !== null && lineTime <= smoothTime) {
        matched = i;
      } else {
        break;
      }
    }
    return matched;
  }, [resolvedMode, lyrics, smoothTime]);

  // Scroll ONLY vertically inside .lyrics-scroll and ONLY when user is viewing the Lyrics page
  // (NEVER call scrollIntoView, which would hijack the horizontal .fp-pager and auto-switch away from Artwork!)
  useEffect(() => {
    if (!isActivePage || resolvedMode !== 'synced' || activeIndex < 0) return;
    const container = scrollContainerRef.current;
    const el = lineRefs.current[activeIndex];
    if (!container || !el) return;

    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const elTopInScroll = elRect.top - containerRect.top + container.scrollTop;
    const targetTop = Math.max(
      0,
      elTopInScroll - container.clientHeight * 0.5 + elRect.height * 0.5
    );
    container.scrollTo({
      top: targetTop,
      behavior: 'smooth',
    });
  }, [isActivePage, resolvedMode, activeIndex]);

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
      lyrics.note ||
      (lyrics.isRemix ? 'Bản phối Remix — hiển thị lời bài hát' : 'Hiển thị lời bài hát');

    return (
      <div className="lyrics-scroll">
        <div className="lyrics-list" style={{ gap: 14, paddingTop: 18 }}>
          <div
            className="lyrics-source"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              alignSelf: 'flex-start',
              padding: '5px 11px',
              borderRadius: 999,
              background: 'rgba(255, 255, 255, 0.08)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              color: 'rgba(255, 255, 255, 0.78)',
              fontSize: 11.5,
              fontWeight: 600,
              marginBottom: 4,
            }}
          >
            <Music2 size={12} className="accent-text" />
            <span>{plainNote}</span>
          </div>

          {lyrics.lines.map((line) => (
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
    <div ref={scrollContainerRef} className="lyrics-scroll">
      <div className="lyrics-list">
        {lyrics.lines.map((line, index) => {
          const isActive = index === activeIndex;
          const isPast = activeIndex >= 0 && index < activeIndex;

          return (
            <button
              key={line.id}
              type="button"
              ref={(el) => {
                lineRefs.current[index] = el;
              }}
              className={`lyric-line ${isActive ? 'is-active' : ''} ${isPast ? 'is-past' : ''}`}
              onClick={() => {
                if (line.time !== null) {
                  onSeek(Math.max(0, line.time));
                }
              }}
            >
              {isActive && line.words.length > 0 ? (
                <span className="lyric-words">
                  {line.words.map((w, wIdx) => {
                    const cls =
                      smoothTime >= w.endTime
                        ? 'word-done'
                        : smoothTime >= w.startTime
                          ? 'word-active'
                          : 'word-upcoming';
                    return (
                      <span key={w.id} className={cls}>
                        {wIdx > 0 ? ' ' : ''}
                        {w.text}
                      </span>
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
            Nguồn: {lyrics.source} • Chạm vào dòng lời để tua
          </div>
        </div>
      </div>
    </div>
  );
};
