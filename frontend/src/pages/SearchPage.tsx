import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpLeft,
  Disc3,
  UserRound,
  Clock,
  History,
  Loader2,
  Mic,
  MicOff,
  Search,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { TrackRow } from '../components/TrackRow';
import { usePlayer } from '../context/PlayerContext';
import {
  PickedSearchItem,
  addSearchHistory,
  clearPickedSearchItems,
  clearSearchHistory,
  fetchSearchSuggestions,
  fetchHomeCollections,
  getPickedSearchItems,
  getSearchHistory,
  prefetchBatchDirectStreams,
  prefetchTrackStreams,
  recordPickedTrack,
  removePickedSearchItem,
  removeSearchHistoryItem,
  searchYouTube,
} from '../services/api';
import {
  cancelPendingVoiceRestore,
  getStoredAudioQuality,
  markVoiceSessionEnded,
  prepareAudioForVoiceSearch,
  restoreAudioAfterVoice,
  setPreResolvedStream,
} from '../store/playerStore';
import { RemotePlaylist, Track } from '../types/music';

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [altIndex: number]: { transcript: string };
    };
  };
}

interface BrowserSpeechRecognitionErrorEvent {
  error: string;
}

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

interface SearchPageProps {
  onOpenTrackActions: (track: Track) => void;
  onOpenRemotePlaylist: (playlist: RemotePlaylist) => void;
}

function normalizeSearchText(text: string): string {
  return text.toLocaleLowerCase('vi').normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/đ/g, 'd').trim();
}

function pickedItemToTrack(item: PickedSearchItem): Track {
  return {
    videoID: item.videoId,
    title: item.title,
    channelName: item.artist,
    duration: item.duration,
    thumbnailURL: item.thumbnail,
  };
}

export const SearchPage: React.FC<SearchPageProps> = React.memo(({ onOpenTrackActions, onOpenRemotePlaylist }) => {
  const { currentTrack, isPlaying, playSingleTrackWithRadio, pause, resume, getAudioElement } =
    usePlayer();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [matchingCollections, setMatchingCollections] = useState<RemotePlaylist[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [isInputFocused, setIsInputFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [searchHistory, setSearchHistory] = useState<string[]>(() => getSearchHistory());
  const [pickedItems, setPickedItems] = useState<PickedSearchItem[]>(() => getPickedSearchItems());
  const [isListening, setIsListening] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const suggestTimerRef = useRef<number | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const closingRecognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceTimeoutRef = useRef<number | null>(null);
  const voiceEndFallbackTimerRef = useRef<number | null>(null);
  const voiceTranscriptRef = useRef('');
  const voiceSubmittedRef = useRef(false);
  const voiceRestoredRef = useRef(false);

  const releaseVoiceSession = (options?: {
    reason?: 'result' | 'end' | 'error' | 'cancel' | 'timeout' | 'unmount' | 'user-play';
    shouldResumePrevious?: boolean;
    skipRestore?: boolean;
  }) => {
    const reason = options?.reason ?? 'cancel';

    if (voiceTimeoutRef.current !== null) {
      window.clearTimeout(voiceTimeoutRef.current);
      voiceTimeoutRef.current = null;
    }
    if (voiceEndFallbackTimerRef.current !== null) {
      window.clearTimeout(voiceEndFallbackTimerRef.current);
      voiceEndFallbackTimerRef.current = null;
    }

    // Release any active getUserMedia tracks so iOS immediately turns off the orange mic dot & exits PlayAndRecord
    if (mediaStreamRef.current) {
      try {
        mediaStreamRef.current.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
      mediaStreamRef.current = null;
    }

    setIsListening(false);

    const finalizeTeardown = () => {
      closingRecognitionRef.current = null;
      if (voiceEndFallbackTimerRef.current !== null) {
        window.clearTimeout(voiceEndFallbackTimerRef.current);
        voiceEndFallbackTimerRef.current = null;
      }
      if (voiceRestoredRef.current) return;
      voiceRestoredRef.current = true;
      markVoiceSessionEnded();

      if (options?.skipRestore) {
        cancelPendingVoiceRestore();
        return;
      }

      void restoreAudioAfterVoice({
        shouldResumePrevious: Boolean(options?.shouldResumePrevious),
        activeDeck: getAudioElement(),
        onResume: resume,
      });
    };

    const rec = recognitionRef.current ?? closingRecognitionRef.current;
    recognitionRef.current = null;
    closingRecognitionRef.current = null;

    if (!rec) {
      finalizeTeardown();
      return;
    }

    rec.onstart = null;
    rec.onresult = null;
    rec.onerror = null;

    // If we arrived here from rec.onend, native SFSpeechRecognizer has ALREADY stopped — do not call stop/abort again!
    if (reason === 'end') {
      rec.onend = null;
      finalizeTeardown();
      return;
    }

    // If user immediately tapped a track while mic was active or still closing, abort mic right now
    // & record voiceEndedAt so PlayerContext's CarPlay cooldown guard protects the AudioSession transition.
    if (reason === 'user-play') {
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        // ignore if already stopped
      }
      finalizeTeardown();
      return;
    }

    // Wait for native rec.onend before starting CarPlay's post-voice HFP cooldown
    // so we never race against a still-open SFSpeechRecognizer audio tap on iOS.
    let ended = false;
    closingRecognitionRef.current = rec;
    const onNativeEnd = () => {
      if (ended) return;
      ended = true;
      rec.onend = null;
      finalizeTeardown();
    };
    rec.onend = onNativeEnd;

    if (reason === 'result') {
      // Graceful stop once final transcript arrives; fallback to abort ONLY if native onend hangs > 250ms
      try {
        rec.stop();
      } catch {
        onNativeEnd();
        return;
      }
      voiceEndFallbackTimerRef.current = window.setTimeout(() => {
        voiceEndFallbackTimerRef.current = null;
        if (!ended) {
          try {
            rec.abort();
          } catch {
            // ignore
          }
          onNativeEnd();
        }
      }, 250);
    } else {
      // Manual cancel / timeout / error / unmount: single abort() call (never stop() + abort() back-to-back)
      try {
        rec.abort();
      } catch {
        onNativeEnd();
        return;
      }
      voiceEndFallbackTimerRef.current = window.setTimeout(() => {
        voiceEndFallbackTimerRef.current = null;
        onNativeEnd();
      }, 200);
    }
  };

  // Live debounced (400ms) autocomplete with AbortController
  useEffect(() => {
    const trimmed = query.trim();
    if (suggestTimerRef.current !== null) {
      window.clearTimeout(suggestTimerRef.current);
      suggestTimerRef.current = null;
    }
    suggestAbortRef.current?.abort();

    if (!trimmed || !isInputFocused) {
      if (!trimmed) {
        setSuggestions([]);
      }
      return;
    }

    suggestTimerRef.current = window.setTimeout(() => {
      const controller = new AbortController();
      suggestAbortRef.current = controller;
      fetchSearchSuggestions(trimmed, controller.signal)
        .then((list) => {
          if (!controller.signal.aborted) {
            setSuggestions(list);
            setShowSuggestions(list.length > 0);
          }
        })
        .catch(() => {
          // ignore aborted or transient suggestion errors
        });
    }, 400);

    return () => {
      if (suggestTimerRef.current !== null) {
        window.clearTimeout(suggestTimerRef.current);
        suggestTimerRef.current = null;
      }
    };
  }, [query, isInputFocused]);

  useEffect(() => {
    return () => {
      suggestAbortRef.current?.abort();
      searchAbortRef.current?.abort();
      if (suggestTimerRef.current !== null) {
        window.clearTimeout(suggestTimerRef.current);
      }
      if (
        recognitionRef.current ||
        mediaStreamRef.current ||
        voiceTimeoutRef.current !== null ||
        voiceEndFallbackTimerRef.current !== null
      ) {
        releaseVoiceSession({ reason: 'unmount', shouldResumePrevious: false });
      }
    };
  }, []);

  const performSearch = async (e?: React.FormEvent, overrideQuery?: string) => {
    e?.preventDefault();
    const trimmed = (overrideQuery ?? query).trim();
    if (!trimmed) return;

    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    if (overrideQuery !== undefined) {
      setQuery(trimmed);
    }
    setShowSuggestions(false);
    setIsInputFocused(false);
    inputRef.current?.blur();

    setSearchHistory(addSearchHistory(trimmed));
    setIsSearching(true);
    setErrorMessage(null);
    setHasSearched(true);
    setMatchingCollections([]);
    const normalizedQuery = normalizeSearchText(trimmed);
    void fetchHomeCollections(24).then((collections) => {
      if (controller.signal.aborted) return;
      const terms = normalizedQuery.split(/\s+/).filter(Boolean);
      setMatchingCollections(collections.filter((collection) => {
        const label = normalizeSearchText(`${collection.title} ${collection.subtitle || ''}`);
        return terms.length > 0 && terms.every((term) => label.includes(term));
      }).slice(0, 6));
    }).catch(() => {});
    try {
      const tracks = await searchYouTube(trimmed, controller.signal);
      if (controller.signal.aborted) return;
      setResults(tracks);
      if (tracks.length > 0) {
        const topIds = tracks.slice(0, 3).map((t) => t.videoID);
        prefetchTrackStreams(topIds).catch(() => {});
        // Also warm client-side preResolvedStreams so tapping a search result after voice search
        // starts playback synchronously (0ms) inside the iOS tap gesture without losing CarPlay audio!
        const activeQuality = getStoredAudioQuality();
        prefetchBatchDirectStreams(topIds, activeQuality, controller.signal)
          .then((streams) => {
            if (controller.signal.aborted) return;
            for (const [vid, info] of Object.entries(streams)) {
              const url = info.stream_url || info.url;
              if (url) {
                setPreResolvedStream(vid, activeQuality, {
                  url,
                  duration: info.duration,
                  corsOk: Boolean(info.cors_ok),
                });
              }
            }
          })
          .catch(() => {});
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi tìm kiếm YouTube.');
    } finally {
      if (!controller.signal.aborted) {
        setIsSearching(false);
      }
    }
  };

  const handleToggleVoiceSearch = () => {
    setVoiceMessage(null);

    if (isListening || recognitionRef.current) {
      releaseVoiceSession({ reason: 'cancel', shouldResumePrevious: true });
      return;
    }

    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) {
      setVoiceMessage('Trình duyệt hiện tại chưa hỗ trợ tìm kiếm bằng giọng nói.');
      return;
    }

    // Step 1: Save playback state, pause active deck, suspend AudioContext, and release
    // navigator.audioSession BEFORE opening mic so CarPlay cleanly exits Main Audio -> Voice.
    const activeDeck = getAudioElement();
    const wasPlaying = prepareAudioForVoiceSearch(activeDeck, isPlaying);
    if (wasPlaying) {
      pause();
    }

    try {
      const recognition = new SpeechCtor();
      recognition.lang = 'vi-VN';
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.continuous = false;

      voiceTranscriptRef.current = '';
      voiceSubmittedRef.current = false;
      voiceRestoredRef.current = false;

      // Safety timer (12s) so microphone session can never hang open on iOS
      if (voiceTimeoutRef.current !== null) {
        window.clearTimeout(voiceTimeoutRef.current);
      }
      voiceTimeoutRef.current = window.setTimeout(() => {
        voiceTimeoutRef.current = null;
        const fallback = voiceTranscriptRef.current.trim();
        const hasSearch = Boolean(fallback && !voiceSubmittedRef.current);
        releaseVoiceSession({
          reason: 'timeout',
          shouldResumePrevious: !hasSearch,
        });
        if (hasSearch) {
          voiceSubmittedRef.current = true;
          performSearch(undefined, fallback);
        }
      }, 12000);

      recognition.onstart = () => {
        setIsListening(true);
        setShowSuggestions(false);
        setVoiceMessage(null);
      };

      recognition.onresult = (event) => {
        let interimText = '';
        let finalText = '';
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res[0]?.transcript ?? '';
          if (res.isFinal) {
            finalText += text;
          } else {
            interimText += text;
          }
        }
        const combined = (finalText || interimText).trim();
        if (combined) {
          voiceTranscriptRef.current = combined;
          setQuery(combined);
        }
        if (finalText.trim() && !voiceSubmittedRef.current) {
          voiceSubmittedRef.current = true;
          // Cleanly stop mic & transition CarPlay AudioSession back to 'playback' (keep music paused while user picks a result)
          releaseVoiceSession({ reason: 'result', shouldResumePrevious: false });
          // Populate query, save to history, and fetch results list ONLY (never auto-play)
          performSearch(undefined, finalText.trim());
        }
      };

      recognition.onerror = (event) => {
        const code = event?.error || '';
        releaseVoiceSession({
          reason: 'error',
          shouldResumePrevious: !voiceSubmittedRef.current,
        });
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceMessage('Vui lòng cấp quyền Micro cho trình duyệt để tìm kiếm bằng giọng nói.');
        } else if (code === 'no-speech') {
          setVoiceMessage('Không nghe thấy giọng nói, vui lòng thử lại.');
        } else if (code === 'audio-capture') {
          setVoiceMessage('Không tìm thấy thiết bị Micro.');
        } else if (code !== 'aborted') {
          setVoiceMessage('Không thể nhận diện giọng nói, vui lòng thử lại.');
        }
      };

      recognition.onend = () => {
        const fallbackTranscript = voiceTranscriptRef.current.trim();
        const hasFallbackSearch = Boolean(fallbackTranscript && !voiceSubmittedRef.current);
        releaseVoiceSession({
          reason: 'end',
          shouldResumePrevious: !voiceSubmittedRef.current && !hasFallbackSearch,
        });
        if (hasFallbackSearch) {
          voiceSubmittedRef.current = true;
          performSearch(undefined, fallbackTranscript);
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      releaseVoiceSession({ reason: 'error', shouldResumePrevious: true });
      setVoiceMessage('Vui lòng cấp quyền Micro cho trình duyệt để tìm kiếm bằng giọng nói.');
    }
  };

  const handleClearQuery = () => {
    setQuery('');
    searchAbortRef.current?.abort();
    setIsSearching(false);
    setMatchingCollections([]);
    setResults([]);
    setHasSearched(false);
    setErrorMessage(null);
    setVoiceMessage(null);
    setSuggestions([]);
    setShowSuggestions(false);
    setPickedItems(getPickedSearchItems());
    inputRef.current?.focus();
  };

  const handleSelectTrack = (track: Track) => {
    if (
      isListening ||
      recognitionRef.current ||
      closingRecognitionRef.current ||
      mediaStreamRef.current ||
      voiceEndFallbackTimerRef.current !== null
    ) {
      releaseVoiceSession({ reason: 'user-play', skipRestore: true });
    } else {
      cancelPendingVoiceRestore();
    }
    setPickedItems(recordPickedTrack(track));
    playSingleTrackWithRadio(track);
  };

  const trimmedQuery = query.trim();
  const showingSuggestionsPanel =
    showSuggestions && isInputFocused && trimmedQuery.length > 0 && suggestions.length > 0;
  const showingHistoryView = !hasSearched && trimmedQuery.length === 0;
  const hasAnyHistory = searchHistory.length > 0 || pickedItems.length > 0;

  const artists = [...new Set(results.map((track) => track.channelName?.trim()))]
    .filter((name): name is string => Boolean(name && !/^YouTube(?: Music)?$/i.test(name))).slice(0, 8);

  return (
    <div className="page-container">
      <header className="page-top-header lg-surface-floating">
        <h1>Tìm kiếm</h1>
      </header>

      <div className="search-box-container">
        <form className="search-bar-form lg-surface-floating" onSubmit={(e) => performSearch(e)}>
          <div className="search-input-wrap">
            <Search size={17} className="muted-icon shrink-0" />
            <input
              ref={inputRef}
              type="search"
              className="search-input"
              placeholder="Bài hát, nghệ sĩ hoặc link YouTube"
              aria-label="Tìm bài hát, nghệ sĩ hoặc album"
              value={query}
              onFocus={() => {
                setIsInputFocused(true);
                if (query.trim().length > 0 && suggestions.length > 0) {
                  setShowSuggestions(true);
                }
              }}
              onBlur={() => {
                // Delay blur slightly so clicks on suggestions register first
                window.setTimeout(() => {
                  setIsInputFocused(false);
                  setShowSuggestions(false);
                }, 160);
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                setQuery(nextVal);
                if (!nextVal.trim()) {
                  searchAbortRef.current?.abort();
                  setIsSearching(false);
                  setMatchingCollections([]);
                  setResults([]);
                  setHasSearched(false);
                  setErrorMessage(null);
                  setSuggestions([]);
                  setShowSuggestions(false);
                  setPickedItems(getPickedSearchItems());
                } else {
                  setShowSuggestions(true);
                }
              }}
              enterKeyHint="search"
            />
            {query && (
              <button
                type="button"
                className="icon-hit-btn-sm"
                onClick={handleClearQuery}
                aria-label="Xóa từ khóa"
              >
                <X size={16} />
              </button>
            )}
            <button
              type="button"
              className={`search-mic-btn ${isListening ? 'is-listening' : ''}`}
              onClick={handleToggleVoiceSearch}
              aria-label={isListening ? 'Dừng nghe giọng nói' : 'Tìm kiếm bằng giọng nói'}
              title={isListening ? 'Dừng nghe' : 'Tìm kiếm bằng giọng nói'}
            >
              {isListening ? <MicOff size={16} /> : <Mic size={16} />}
            </button>
          </div>
          {trimmedQuery.length > 0 && (
            <button type="submit" className="pill-accent" disabled={isSearching}>
              Tìm
            </button>
          )}
        </form>

        {isListening && (
          <div className="voice-status-banner is-listening" role="status" aria-live="polite">
            <span className="voice-pulse-dot" />
            <span>Đang nghe... Hãy đọc tên bài hát hoặc nghệ sĩ</span>
          </div>
        )}

        {!isListening && voiceMessage && (
          <div className="voice-status-banner is-error" role="alert">
            <MicOff size={14} className="danger-text shrink-0" />
            <span>{voiceMessage}</span>
          </div>
        )}

        {/* Live Search Autocomplete Dropdown */}
        {showingSuggestionsPanel && (
          <div className="search-suggestions-panel lg-surface-floating" role="listbox" aria-label="Gợi ý tìm kiếm">
            {suggestions.map((item) => (
              <div key={item} className="search-suggestion-row">
                <button
                  type="button"
                  className="search-suggestion-main"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => performSearch(undefined, item)}
                >
                  <Search size={15} className="muted-icon shrink-0" />
                  <span className="truncate">{item}</span>
                </button>
                <button
                  type="button"
                  className="icon-hit-btn-sm"
                  aria-label={`Điền nhanh "${item}"`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setQuery(item);
                    setIsInputFocused(true);
                    setShowSuggestions(true);
                    inputRef.current?.focus();
                  }}
                >
                  <ArrowUpLeft size={16} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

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
      ) : results.length > 0 || matchingCollections.length > 0 ? (
        <div className="search-results">
          {artists.length > 0 && (
            <section className="search-result-section">
              <h2>Nghệ sĩ</h2>
              <div className="search-result-links">
                {artists.map((artist) => (
                  <button key={artist} type="button" className="filter-chip lg-card-scroll"
                    onClick={() => void performSearch(undefined, artist)}>
                    <UserRound size={15} aria-hidden="true" />
                    <span className="truncate">{artist}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {matchingCollections.length > 0 && (
            <section className="search-result-section">
              <h2>Album &amp; Tuyển tập</h2>
              <div className="search-result-links">
                {matchingCollections.map((collection) => (
                  <button key={collection.id} type="button" className="filter-chip lg-card-scroll"
                    onClick={() => onOpenRemotePlaylist(collection)}>
                    <Disc3 size={15} aria-hidden="true" />
                    <span className="truncate">{collection.title}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {results.length > 0 && (
            <section className="search-result-section">
              <h2>Bài hát</h2>
              <div className="track-list-wrap">
                {results.map((track) => (
                  <TrackRow
                    key={track.videoID}
                    track={track}
                    isCurrentTrack={currentTrack?.videoID === track.videoID}
                    isPlaying={isPlaying}
                    onSelect={() => handleSelectTrack(track)}
                    onMoreClick={() => onOpenTrackActions(track)}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      ) : hasSearched ? (
        <div className="center-state">
          <Search size={36} className="muted-icon" />
          <h3>Không có kết quả cho "{query}"</h3>
        </div>
      ) : showingHistoryView && hasAnyHistory ? (
        <div className="search-history-stack">
          {/* Recent Search Queries */}
          {searchHistory.length > 0 && (
            <section className="search-history-section">
              <div className="search-section-header">
                <span className="search-section-title">
                  <Clock size={14} className="accent-text" />
                  <span>Tìm kiếm gần đây</span>
                </span>
                <button
                  type="button"
                  className="text-btn muted-icon"
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    clearSearchHistory();
                    setSearchHistory([]);
                  }}
                >
                  Xóa tất cả
                </button>
              </div>

              <div className="search-history-chips">
                {searchHistory.map((term) => (
                  <div key={term} className="search-history-chip">
                    <button
                      type="button"
                      className="search-history-chip-text"
                      onClick={() => performSearch(undefined, term)}
                    >
                      <span className="truncate">{term}</span>
                    </button>
                    <button
                      type="button"
                      className="search-history-chip-del"
                      aria-label={`Xóa "${term}"`}
                      onClick={() => setSearchHistory(removeSearchHistoryItem(term))}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Recently Picked Videos & Songs */}
          {pickedItems.length > 0 && (
            <section className="search-history-section">
              <div className="search-section-header">
                <span className="search-section-title">
                  <History size={14} className="accent-text" />
                  <span>Video & bài hát đã chọn</span>
                </span>
                <button
                  type="button"
                  className="text-btn muted-icon"
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    clearPickedSearchItems();
                    setPickedItems([]);
                  }}
                >
                  Xóa lịch sử
                </button>
              </div>

              <div className="track-list-wrap">
                {pickedItems.map((item) => {
                  const track = pickedItemToTrack(item);
                  return (
                    <TrackRow
                      key={item.videoId}
                      track={track}
                      isCurrentTrack={currentTrack?.videoID === track.videoID}
                      isPlaying={isPlaying}
                      onSelect={() => handleSelectTrack(track)}
                      onMoreClick={() => onOpenTrackActions(track)}
                      trailing={
                        <button
                          type="button"
                          className="icon-hit-btn-sm"
                          aria-label={`Xóa ${track.title} khỏi lịch sử`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPickedItems(removePickedSearchItem(item.videoId));
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      }
                    />
                  );
                })}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="center-state">
          <img src="/icons/icon-192.png" alt="BinMusic" className="brand-hero-logo" />
          <h3>BinMusic</h3>
          <p>Nghe nhạc YouTube không quảng cáo, lời bài hát đồng bộ và nghe offline mọi lúc.</p>
        </div>
      )}
    </div>
  );
});
