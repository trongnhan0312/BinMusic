import React, { createContext, useCallback, useContext, useState } from 'react';
import {
  DEFAULT_FAVORITES_NAME,
  detachTrack,
  loadPlaylists,
  savePlaylists,
} from '../services/libraryStore';
import { Playlist, Track } from '../types/music';

interface LibraryContextValue {
  playlists: Playlist[];
  createPlaylist: (name: string, initialTracks?: Track[]) => Playlist | null;
  renamePlaylist: (playlistId: string, newName: string) => void;
  deletePlaylist: (playlistId: string) => void;
  addTrackToPlaylist: (playlistId: string, track: Track) => void;
  removeTrackFromPlaylist: (playlistId: string, index: number) => void;
  moveTrackInPlaylist: (playlistId: string, fromIndex: number, toIndex: number) => void;
}

const LibraryContext = createContext<LibraryContextValue | null>(null);

export const LibraryProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [playlists, setPlaylists] = useState<Playlist[]>(() => loadPlaylists());

  const updateAndPersist = useCallback((updater: (prev: Playlist[]) => Playlist[]) => {
    setPlaylists((prev) => {
      const next = updater(prev);
      savePlaylists(next);
      return next;
    });
  }, []);

  const createPlaylist = useCallback(
    (name: string, initialTracks: Track[] = []) => {
      const trimmed = name.trim();
      if (!trimmed) return null;
      const newPl: Playlist = {
        id:
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `pl-${Date.now()}`,
        name: trimmed,
        tracks: initialTracks.map(detachTrack),
        createdAt: Date.now(),
      };
      updateAndPersist((prev) => [...prev, newPl]);
      return newPl;
    },
    [updateAndPersist]
  );

  const renamePlaylist = useCallback(
    (playlistId: string, newName: string) => {
      const trimmed = newName.trim();
      if (!trimmed) return;
      updateAndPersist((prev) =>
        prev.map((p) => (p.id === playlistId ? { ...p, name: trimmed } : p))
      );
    },
    [updateAndPersist]
  );

  const deletePlaylist = useCallback(
    (playlistId: string) => {
      updateAndPersist((prev) =>
        prev.filter((p) => p.id !== playlistId || p.name === DEFAULT_FAVORITES_NAME)
      );
    },
    [updateAndPersist]
  );

  const addTrackToPlaylist = useCallback(
    (playlistId: string, track: Track) => {
      const copy = detachTrack(track);
      updateAndPersist((prev) =>
        prev.map((p) => (p.id === playlistId ? { ...p, tracks: [...p.tracks, copy] } : p))
      );
    },
    [updateAndPersist]
  );

  const removeTrackFromPlaylist = useCallback(
    (playlistId: string, index: number) => {
      updateAndPersist((prev) =>
        prev.map((p) =>
          p.id === playlistId
            ? { ...p, tracks: p.tracks.filter((_, i) => i !== index) }
            : p
        )
      );
    },
    [updateAndPersist]
  );

  const moveTrackInPlaylist = useCallback(
    (playlistId: string, fromIndex: number, toIndex: number) => {
      updateAndPersist((prev) =>
        prev.map((p) => {
          if (p.id !== playlistId) return p;
          if (
            fromIndex < 0 ||
            toIndex < 0 ||
            fromIndex >= p.tracks.length ||
            toIndex >= p.tracks.length ||
            fromIndex === toIndex
          ) {
            return p;
          }
          const copy = [...p.tracks];
          const [moved] = copy.splice(fromIndex, 1);
          copy.splice(toIndex, 0, moved);
          return { ...p, tracks: copy };
        })
      );
    },
    [updateAndPersist]
  );

  return (
    <LibraryContext.Provider
      value={{
        playlists,
        createPlaylist,
        renamePlaylist,
        deletePlaylist,
        addTrackToPlaylist,
        removeTrackFromPlaylist,
        moveTrackInPlaylist,
      }}
    >
      {children}
    </LibraryContext.Provider>
  );
};

export function useLibrary(): LibraryContextValue {
  const ctx = useContext(LibraryContext);
  if (!ctx) {
    throw new Error('useLibrary must be used within LibraryProvider');
  }
  return ctx;
}
