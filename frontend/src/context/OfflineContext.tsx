import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  clearAllOfflineTracks,
  deleteOfflineTrack,
  downloadTrackOffline,
  formatBytes,
  listOfflineRecords,
  OfflineTrackRecord,
} from '../services/offlineStore';
import { Track } from '../types/music';

interface OfflineContextValue {
  records: OfflineTrackRecord[];
  activeDownloads: Set<string>;
  totalStorageFormatted: string;
  isDownloaded: (videoID: string) => boolean;
  isDownloading: (videoID: string) => boolean;
  downloadTrack: (track: Track) => Promise<void>;
  removeDownload: (videoID: string) => Promise<void>;
  removeAllDownloads: () => Promise<void>;
}

const OfflineContext = createContext<OfflineContextValue | null>(null);

export const OfflineProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [records, setRecords] = useState<OfflineTrackRecord[]>([]);
  const [activeDownloads, setActiveDownloads] = useState<Set<string>>(new Set());

  useEffect(() => {
    listOfflineRecords().then(setRecords).catch(() => {});
  }, []);

  const isDownloaded = useCallback(
    (videoID: string) => records.some((r) => r.videoID === videoID),
    [records]
  );

  const isDownloading = useCallback(
    (videoID: string) => activeDownloads.has(videoID),
    [activeDownloads]
  );

  const downloadTrack = useCallback(async (track: Track) => {
    const vid = track.videoID;
    setActiveDownloads((prev) => {
      if (prev.has(vid)) return prev;
      const next = new Set(prev);
      next.add(vid);
      return next;
    });

    try {
      const record = await downloadTrackOffline(track);
      setRecords((prev) => [record, ...prev.filter((r) => r.videoID !== vid)]);
    } finally {
      setActiveDownloads((prev) => {
        const next = new Set(prev);
        next.delete(vid);
        return next;
      });
    }
  }, []);

  const removeDownload = useCallback(async (videoID: string) => {
    await deleteOfflineTrack(videoID);
    setRecords((prev) => prev.filter((r) => r.videoID !== videoID));
  }, []);

  const removeAllDownloads = useCallback(async () => {
    await clearAllOfflineTracks();
    setRecords([]);
  }, []);

  const totalBytes = records.reduce((sum, r) => sum + (r.fileSizeBytes || 0), 0);
  const totalStorageFormatted = formatBytes(totalBytes);

  return (
    <OfflineContext.Provider
      value={{
        records,
        activeDownloads,
        totalStorageFormatted,
        isDownloaded,
        isDownloading,
        downloadTrack,
        removeDownload,
        removeAllDownloads,
      }}
    >
      {children}
    </OfflineContext.Provider>
  );
};

export function useOffline(): OfflineContextValue {
  const ctx = useContext(OfflineContext);
  if (!ctx) {
    throw new Error('useOffline must be used within OfflineProvider');
  }
  return ctx;
}
