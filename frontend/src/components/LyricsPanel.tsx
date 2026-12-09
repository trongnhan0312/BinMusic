import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Minus, Plus, Quote } from 'lucide-react';
import { fetchTrackLyrics } from '../services/api';
import { Track, TrackLyrics } from '../types/music';

interface LyricsPanelProps {
  track: Track;
  currentTime: number;
  isPlaying: boolean;
  isAudioLoading?: boolean;
  audioDuration?: number;
  playbackRate: number;
  onSeek: (time: number) => void;
}

const LYRIC_OFFSET_PREFIX = 'binmusic_lyric_offset_';

function readLyricOffset(videoID: string): number {
  try {
    const raw = localStorage.getItem(`${LYRIC_OFFSET_PREFIX}${videoID}`);
    if (!raw) return 0;
    const val = Number(raw);
    return Number.isFinite(val) ? val : 0;
  } catch {
    return 0;
  }
}

export const LyricsPanel: React.FC<LyricsPanelProps> = ({
  track,
  currentTime,
  isPlaying,
  isAudioLoading = false,
  audioDuration = 0,
  playbackRate,
  onSeek,
}) => {
  const [lyrics, setLyrics] = useState<TrackLyrics | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [smoothTime, setSmoothTime] = useState(currentTime);
  const [syncOffset, setSyncOffset] = useState<number>(() => readLyricOffset(track.videoID));

  const lastSyncRef = useRef({ time: currentTime, stamp: performance.now() });
  const lineRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  useEffect(() => {
    setSyncOffset(readLyricOffset(track.videoID));
  }, [track.videoID]);

  useEffect(() => {
    lastSyncRef.current = { time: currentTime, stamp: performance.now() };
    setSmoothTime(currentTime);
  }, [currentTime, isPlaying, isAudioLoading]);

  useEffect(() => {
    if (!isPlaying || isAudioLoading) return;
    const id = window.setInterval(() => {
      const elapsed = Math.min(0.25, (performance.now() - lastSyncRef.current.stamp) / 1000);
      setSmoothTime(lastSyncRef.current.time + elapsed * playbackRate);
    }, 60);
    return () => window.clearInterval(id);
  }, [isPlaying, isAudioLoading, playbackRate]);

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

  const effectiveTime = Math.max(0, smoothTime + syncOffset);

  const activeIndex = useMemo(() => {
    if (!lyrics || !lyrics.isSynced) return -1;
    let matched = -1;
    for (let i = 0; i < lyrics.lines.length; i++) {
      const lineTime = lyrics.lines[i].time;
      if (lineTime !== null && lineTime <= effectiveTime) {
        matched = i;
      } else {
        break;
      }
    }
    return matched;
  }, [lyrics, effectiveTime]);

  useEffect(() => {
    if (activeIndex < 0) return;
    const el = lineRefs.current[activeIndex];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeIndex]);

  const updateOffset = (delta: number) => {
    setSyncOffset((prev) => {
      const next = delta === 0 ? 0 : Math.round((prev + delta) * 10) / 10;
      const clamped = Math.max(-30, Math.min(30, next));
      try {
        if (clamped === 0) {
          localStorage.removeItem(`${LYRIC_OFFSET_PREFIX}${track.videoID}`);
        } else {
          localStorage.setItem(`${LYRIC_OFFSET_PREFIX}${track.videoID}`, String(clamped));
        }
      } catch {
        // ignore
      }
      return clamped;
    });
  };

  if (isLoading) {
    return (
      <div className="lyrics-empty">
        <Loader2 size={28} className="spin accent-text" />
        <p>Đang tìm lời bài hát...</p>
      </div>
    );
  }

  if (!lyrics || lyrics.lines.length === 0) {
    return (
      <div className="lyrics-empty">
        <Quote size={34} className="muted-icon" />
        <p>Chưa có lời cho bài hát này</p>
      </div>
    );
  }

  return (
    <div className="lyrics-scroll">
      <div className="lyrics-list">
        {lyrics.lines.map((line, index) => {
          const isActive = lyrics.isSynced && index === activeIndex;
          const isPast = lyrics.isSynced && activeIndex >= 0 && index < activeIndex;

          return (
            <button
              key={line.id}
              type="button"
              ref={(el) => {
                lineRefs.current[index] = el;
              }}
              className={`lyric-line ${isActive ? 'is-active' : ''} ${isPast ? 'is-past' : ''} ${
                !lyrics.isSynced ? 'is-plain' : ''
              }`}
              onClick={() => {
                if (line.time !== null) {
                  onSeek(Math.max(0, line.time - syncOffset));
                }
              }}
            >
              {isActive && line.words.length > 0 ? (
                <span className="lyric-words">
                  {line.words.map((w, wIdx) => {
                    const cls =
                      effectiveTime >= w.endTime
                        ? 'word-done'
                        : effectiveTime >= w.startTime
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
            Nguồn: {lyrics.source}
            {lyrics.isSynced ? ' • Chạm vào dòng lời để tua' : ''}
          </div>
          {lyrics.isSynced && (
            <div className="lyrics-sync-bar">
              <button
                type="button"
                className="lyrics-sync-btn"
                onClick={() => updateOffset(-0.5)}
                title="Làm lời chậm hơn 0.5 giây"
              >
                <Minus size={12} />
                <span>0.5s</span>
              </button>
              <button
                type="button"
                className="lyrics-sync-reset"
                onClick={() => updateOffset(0)}
                title="Đặt lại đồng bộ lời"
              >
                {syncOffset === 0 ? 'Khớp chuẩn' : `Lệch ${syncOffset > 0 ? '+' : ''}${syncOffset}s`}
              </button>
              <button
                type="button"
                className="lyrics-sync-btn"
                onClick={() => updateOffset(0.5)}
                title="Làm lời nhanh hơn 0.5 giây"
              >
                <Plus size={12} />
                <span>0.5s</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
