import React, { useState } from 'react';
import { CheckCircle2, Heart, ListMusic, PlusCircle } from 'lucide-react';
import { useLibrary } from '../context/LibraryContext';
import { DEFAULT_FAVORITES_NAME } from '../services/libraryStore';
import { Track } from '../types/music';

interface AddToPlaylistModalProps {
  track: Track | null;
  onClose: () => void;
  onAdded?: (playlistName: string) => void;
}

export const AddToPlaylistModal: React.FC<AddToPlaylistModalProps> = ({
  track,
  onClose,
  onAdded,
}) => {
  const { playlists, createPlaylist, addTrackToPlaylist } = useLibrary();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');

  if (!track) return null;

  const handleCreateAndAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    const created = createPlaylist(trimmed, [track]);
    if (created) {
      onAdded?.(created.name);
      setNewName('');
      setCreating(false);
      onClose();
    }
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />
        <div className="sheet-header">
          <button type="button" className="text-btn" onClick={onClose}>
            Đóng
          </button>
          <h3>Thêm vào Playlist</h3>
          <span style={{ width: 44 }} />
        </div>

        <div className="sheet-body">
          {!creating ? (
            <button
              type="button"
              className="card-block create-pl-trigger"
              onClick={() => setCreating(true)}
            >
              <PlusCircle size={20} className="accent-text" />
              <span>Tạo Playlist mới</span>
            </button>
          ) : (
            <form className="card-block create-pl-form" onSubmit={handleCreateAndAdd}>
              <input
                type="text"
                className="text-input"
                placeholder="Tên playlist mới..."
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoFocus
              />
              <div className="create-pl-actions">
                <button type="button" className="pill-secondary" onClick={() => setCreating(false)}>
                  Hủy
                </button>
                <button type="submit" className="pill-accent" disabled={!newName.trim()}>
                  Tạo & Thêm
                </button>
              </div>
            </form>
          )}

          <div className="section-label-row">
            <span>Chọn Playlist</span>
          </div>

          <div className="playlist-pick-list">
            {playlists.map((pl) => {
              const isFav = pl.name === DEFAULT_FAVORITES_NAME;
              const alreadyIn = pl.tracks.some((t) => t.videoID === track.videoID);
              return (
                <button
                  key={pl.id}
                  type="button"
                  className="playlist-pick-row"
                  onClick={() => {
                    addTrackToPlaylist(pl.id, track);
                    onAdded?.(pl.name);
                    onClose();
                  }}
                >
                  <span className="playlist-pick-icon">
                    {isFav ? (
                      <Heart size={18} className="accent-text" fill="currentColor" />
                    ) : (
                      <ListMusic size={18} />
                    )}
                  </span>
                  <div className="playlist-pick-meta">
                    <div className="row-main-text">{pl.name}</div>
                    <div className="row-sub-text">{pl.tracks.length} bài hát</div>
                  </div>
                  {alreadyIn && <CheckCircle2 size={18} className="accent-text" />}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
