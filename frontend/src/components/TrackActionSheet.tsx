import React from 'react';
import {
  ArrowDownCircle,
  ListPlus,
  ListStart,
  PlusSquare,
  Radio,
  Trash2,
} from 'lucide-react';
import { useEntitlement } from '../context/EntitlementContext';
import { useOffline } from '../context/OfflineContext';
import { Track } from '../types/music';
import { getThumbnailFallback } from '../utils/time';

interface TrackActionSheetProps {
  track: Track | null;
  onClose: () => void;
  onPlayRadio: (track: Track) => void;
  onPlayNext: (track: Track) => void;
  onAppendQueue: (track: Track) => void;
  onAddToPlaylist: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

export const TrackActionSheet: React.FC<TrackActionSheetProps> = ({
  track,
  onClose,
  onPlayRadio,
  onPlayNext,
  onAppendQueue,
  onAddToPlaylist,
  onShowToast,
}) => {
  const { isDownloaded, downloadTrack, removeDownload } = useOffline();
  const { isPro, openUpgradeModal } = useEntitlement();

  if (!track) return null;

  const downloaded = isDownloaded(track.videoID);

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />
        <div className="action-sheet-track">
          <img
            src={getThumbnailFallback(track.videoID, track.thumbnailURL)}
            alt={track.title}
            className="track-thumb"
          />
          <div className="track-meta">
            <div className="track-title">{track.title}</div>
            <div className="track-subtitle">{track.channelName}</div>
          </div>
        </div>

        <div className="action-sheet-list">
          <button
            type="button"
            className="action-sheet-item"
            onClick={() => {
              onPlayRadio(track);
              onClose();
            }}
          >
            <Radio size={19} className="accent-text" />
            <span>Phát Radio từ bài này</span>
          </button>

          {isPro && (
            <>
              <button
                type="button"
                className="action-sheet-item"
                onClick={() => {
                  onPlayNext(track);
                  onClose();
                }}
              >
                <ListStart size={19} />
                <span>Phát tiếp theo</span>
              </button>

              <button
                type="button"
                className="action-sheet-item"
                onClick={() => {
                  onAppendQueue(track);
                  onClose();
                }}
              >
                <ListPlus size={19} />
                <span>Thêm vào hàng chờ</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="action-sheet-item"
            onClick={() => {
              const target = track;
              onClose();
              onAddToPlaylist(target);
            }}
          >
            <PlusSquare size={19} />
            <span>Thêm vào Playlist</span>
          </button>

          <div className="settings-divider" style={{ margin: '4px 0' }} />

          {downloaded ? (
            <button
              type="button"
              className="action-sheet-item danger-text"
              onClick={async () => {
                onClose();
                await removeDownload(track.videoID);
                onShowToast('Đã xóa bản tải Offline');
              }}
            >
              <Trash2 size={19} />
              <span>Xóa bản tải Offline</span>
            </button>
          ) : (
            <button
              type="button"
              className="action-sheet-item"
              onClick={async () => {
                const target = track;
                if (!isPro) {
                  onClose();
                  openUpgradeModal(
                    'Tải nhạc nghe Offline là tính năng dành cho BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa.'
                  );
                  return;
                }
                onClose();
                onShowToast('Đang tải về nghe Offline...');
                try {
                  await downloadTrack(target);
                  onShowToast('Đã lưu để nghe Offline');
                } catch {
                  onShowToast('Tải Offline thất bại');
                }
              }}
            >
              <ArrowDownCircle size={19} className="accent-text" />
              <span>Tải về nghe Offline</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
