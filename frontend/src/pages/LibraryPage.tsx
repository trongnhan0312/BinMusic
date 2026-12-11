import React, { useState } from 'react';
import {
  ArrowDownCircle,
  ChevronRight,
  Heart,
  ListMusic,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useLibrary } from '../context/LibraryContext';
import { useOffline } from '../context/OfflineContext';
import { DEFAULT_FAVORITES_NAME } from '../services/libraryStore';
import { Playlist } from '../types/music';
import { getThumbnailFallback } from '../utils/time';

interface LibraryPageProps {
  onOpenPlaylist: (playlistId: string) => void;
  onOpenDownloads: () => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({ onOpenPlaylist, onOpenDownloads }) => {
  const { playlists, createPlaylist, renamePlaylist, deletePlaylist } = useLibrary();
  const { records, totalStorageFormatted } = useOffline();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [menuPlaylist, setMenuPlaylist] = useState<Playlist | null>(null);
  const [renamingPlaylist, setRenamingPlaylist] = useState<Playlist | null>(null);
  const [renameText, setRenameText] = useState('');

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    createPlaylist(newName.trim());
    setNewName('');
    setShowCreateModal(false);
  };

  const handleRename = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingPlaylist || !renameText.trim()) return;
    renamePlaylist(renamingPlaylist.id, renameText.trim());
    setRenamingPlaylist(null);
  };

  return (
    <div className="page-container">
      <header className="page-top-header lg-surface-floating">
        <h1>Thư viện</h1>
        <button
          type="button"
          className="icon-hit-btn accent-text"
          onClick={() => {
            setNewName('');
            setShowCreateModal(true);
          }}
          aria-label="Tạo Playlist mới"
        >
          <Plus size={22} />
        </button>
      </header>

      <div className="section-label-row">
        <span>Nghe không cần mạng</span>
      </div>

      <div className="inset-group-card" style={{ marginBottom: 22 }}>
        <div
          className="inset-group-row"
          onClick={onOpenDownloads}
          role="button"
          tabIndex={0}
        >
          <div className="library-thumb-placeholder is-fav">
            <ArrowDownCircle size={22} className="accent-text" />
          </div>
          <div className="library-meta">
            <div className="row-main-text">Đã tải xuống</div>
            <div className="row-sub-text">
              {records.length} bài hát • {totalStorageFormatted}
            </div>
          </div>
          <ChevronRight size={17} className="muted-icon" />
        </div>
      </div>

      <div className="section-label-row">
        <span>Playlist của bạn</span>
      </div>

      <div className="inset-group-card">
        {playlists.map((pl, idx) => {
          const isFav = pl.name === DEFAULT_FAVORITES_NAME;
          const cover = pl.tracks[0]
            ? getThumbnailFallback(pl.tracks[0].videoID, pl.tracks[0].thumbnailURL)
            : null;

          return (
            <React.Fragment key={pl.id}>
              {idx > 0 && <div className="inset-group-divider" />}
              <div
                className="inset-group-row"
                onClick={() => onOpenPlaylist(pl.id)}
                role="button"
                tabIndex={0}
              >
                {cover ? (
                  <img src={cover} alt={pl.name} className="library-thumb" />
                ) : (
                  <div className={`library-thumb-placeholder ${isFav ? 'is-fav' : ''}`}>
                    {isFav ? (
                      <Heart size={22} className="accent-text" fill="currentColor" />
                    ) : (
                      <ListMusic size={22} />
                    )}
                  </div>
                )}

                <div className="library-meta">
                  <div className="row-main-text">{pl.name}</div>
                  <div className="row-sub-text">{pl.tracks.length} bài hát</div>
                </div>

                <div className="library-row-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="icon-hit-btn-sm"
                    aria-label="Tùy chọn Playlist"
                    onClick={() => setMenuPlaylist(pl)}
                  >
                    <MoreHorizontal size={18} />
                  </button>
                  <ChevronRight size={17} className="muted-icon" />
                </div>
              </div>
            </React.Fragment>
          );
        })}
      </div>

      {/* Playlist Action Sheet */}
      {menuPlaylist && (
        <div className="sheet-backdrop" onClick={() => setMenuPlaylist(null)}>
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-grabber" />
            <div className="sheet-header">
              <span style={{ width: 40 }} />
              <h3>{menuPlaylist.name}</h3>
              <button type="button" className="text-btn" onClick={() => setMenuPlaylist(null)}>
                Đóng
              </button>
            </div>
            <div className="action-sheet-list">
              <button
                type="button"
                className="action-sheet-item"
                onClick={() => {
                  const target = menuPlaylist;
                  setMenuPlaylist(null);
                  setRenamingPlaylist(target);
                  setRenameText(target.name);
                }}
              >
                <Pencil size={18} className="accent-text" />
                <span>Đổi tên Playlist</span>
              </button>

              {menuPlaylist.name !== DEFAULT_FAVORITES_NAME && (
                <button
                  type="button"
                  className="action-sheet-item danger-text"
                  onClick={() => {
                    deletePlaylist(menuPlaylist.id);
                    setMenuPlaylist(null);
                  }}
                >
                  <Trash2 size={18} />
                  <span>Xóa Playlist</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showCreateModal && (
        <div className="sheet-backdrop" onClick={() => setShowCreateModal(false)}>
          <div className="dialog-card" onClick={(e) => e.stopPropagation()}>
            <h3>Tạo Playlist mới</h3>
            <form onSubmit={handleCreate}>
              <input
                type="text"
                className="text-input"
                placeholder="Tên playlist..."
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoFocus
              />
              <div className="dialog-actions">
                <button
                  type="button"
                  className="pill-secondary"
                  onClick={() => setShowCreateModal(false)}
                >
                  Hủy
                </button>
                <button type="submit" className="pill-accent" disabled={!newName.trim()}>
                  Tạo
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {renamingPlaylist && (
        <div className="sheet-backdrop" onClick={() => setRenamingPlaylist(null)}>
          <div className="dialog-card" onClick={(e) => e.stopPropagation()}>
            <h3>Đổi tên Playlist</h3>
            <form onSubmit={handleRename}>
              <input
                type="text"
                className="text-input"
                placeholder="Tên mới..."
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                autoFocus
              />
              <div className="dialog-actions">
                <button
                  type="button"
                  className="pill-secondary"
                  onClick={() => setRenamingPlaylist(null)}
                >
                  Hủy
                </button>
                <button type="submit" className="pill-accent" disabled={!renameText.trim()}>
                  Lưu
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
