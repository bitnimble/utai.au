import classNames from 'classnames';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  EllipsisVertical,
  ListPlus,
  Plus,
  RefreshCw,
  Replace,
  Search,
  Trash2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { formatDuration, ResultSummary, serviceLabel } from 'src/music_source/music_search_panel';
import type { Playlist, PlaylistEntry } from 'src/net/playlists_client';
import { ActionMenuItem, DropdownButton } from 'src/ui/dropdown/dropdown';
import { ConfirmModal } from 'src/ui/modal/modal';
import { ScoreSpinner } from 'src/ui/score_spinner/score_spinner';
import { Spinner } from 'src/ui/spinner/spinner';
import { PlaylistsPresenterContext, PlaylistsStoreContext } from './playlists_contexts';
import type { SongPicker } from './playlists_store';
import styles from './playlists_panel.module.css';


export const PlaylistsPanel = observer(function PlaylistsPanel() {
  const store = React.useContext(PlaylistsStoreContext)!;
  const presenter = React.useContext(PlaylistsPresenterContext)!;
  React.useEffect(() => {
    void presenter.load();
  }, [presenter]);

  if (store.openId == null) return <PlaylistList />;
  const playlist = store.openPlaylist;
  if (playlist == null) {
    return (
      <div className={styles.panel}>
        <header className={styles.detailHeader}>
          <BackButton label="Back to playlists" onClick={() => presenter.close()} testId="playlist-back" />
        </header>
        <div className={styles.placeholder}>
          <ScoreSpinner label="Loading" />
        </div>
      </div>
    );
  }
  if (store.picker != null) return <SongPickerView playlist={playlist} picker={store.picker} />;
  return <PlaylistDetail playlist={playlist} />;
});

const BackButton = ({
  label,
  onClick,
  testId,
}: {
  label: string;
  onClick: () => void;
  testId: string;
}): React.ReactElement => (
  <button type="button" className={styles.iconButton} onClick={onClick} aria-label={label} data-testid={testId}>
    <ArrowLeft size={16} aria-hidden="true" />
  </button>
);

const PlaylistList = observer(function PlaylistList() {
  const store = React.useContext(PlaylistsStoreContext)!;
  const presenter = React.useContext(PlaylistsPresenterContext)!;
  return (
    <div className={styles.panel} data-testid="playlists">
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void presenter.importFromUrl();
        }}
      >
        <input
          type="url"
          className={styles.field}
          value={store.importUrl}
          onChange={(e) => presenter.setImportUrl(e.target.value)}
          placeholder="Spotify or YouTube playlist link"
          aria-label="Playlist link to import"
          data-testid="playlist-import-input"
        />
        <button
          type="submit"
          className={styles.primaryButton}
          disabled={store.importUrl.trim().length === 0 || store.importing}
          aria-busy={store.importing}
          data-testid="playlist-import-submit"
        >
          {store.importing && <Spinner size={12} tone="current" />}
          Import
        </button>
      </form>
      <ul className={styles.list}>
        {store.summaries.map((playlist) => (
          <li key={playlist.id}>
            <button
              type="button"
              className={styles.row}
              onClick={() => presenter.open(playlist.id)}
              data-testid="playlist-row"
            >
              <span className={styles.rowText}>
                <span className={styles.title}>{playlist.name}</span>
                <span className={styles.secondary}>
                  {playlist.songCount} {playlist.songCount === 1 ? 'song' : 'songs'}
                  {playlist.source != null && ` · ${serviceLabel(playlist.source.service)}`}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {store.loaded && store.summaries.length === 0 && (
        <p className={styles.empty} data-testid="playlists-empty">
          No playlists yet. Import one from Spotify or YouTube, or start your own.
        </p>
      )}
      <footer className={styles.footer}>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => void presenter.create()}
          data-testid="playlist-create"
        >
          <Plus size={14} aria-hidden="true" />
          New playlist
        </button>
      </footer>
    </div>
  );
});

const PlaylistDetail = observer(function PlaylistDetail({ playlist }: { playlist: Playlist }) {
  const store = React.useContext(PlaylistsStoreContext)!;
  const presenter = React.useContext(PlaylistsPresenterContext)!;
  const [confirmingDelete, setConfirmingDelete] = React.useState(false);
  const playable = playlist.entries.some((e) => e.track != null);
  return (
    <div className={styles.panel} data-testid="playlist">
      <header className={styles.detailHeader}>
        <BackButton label="Back to playlists" onClick={() => presenter.close()} testId="playlist-back" />
        <input
          key={`${playlist.id}:${playlist.name}`}
          className={styles.nameField}
          defaultValue={playlist.name}
          aria-label="Playlist name"
          onBlur={(e) => {
            if (e.target.value.trim().length === 0) e.target.value = playlist.name;
            void presenter.rename(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          data-testid="playlist-name"
        />
        <DropdownButton
          label={<EllipsisVertical size={14} aria-hidden="true" />}
          className={styles.iconButton}
          title="More playlist actions"
          testId="playlist-menu"
        >
          {(close) => (
            <ActionMenuItem
              label={<MenuLabel icon={<Trash2 size={14} aria-hidden="true" />} text="Delete playlist" />}
              onClick={() => {
                setConfirmingDelete(true);
                close();
              }}
              testId="playlist-delete"
            />
          )}
        </DropdownButton>
      </header>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={!playable}
          onClick={() => presenter.queueAll()}
          data-testid="playlist-queue-all"
        >
          <ListPlus size={14} aria-hidden="true" />
          Queue all
        </button>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => presenter.startPick({ kind: 'add' })}
          data-testid="playlist-add-song"
        >
          <Plus size={14} aria-hidden="true" />
          Add song
        </button>
        {playlist.source != null && (
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={store.syncing}
            aria-busy={store.syncing}
            onClick={() => void presenter.sync()}
            title={`Pull in changes from ${serviceLabel(playlist.source.service)}`}
            data-testid="playlist-sync"
          >
            {store.syncing ? <Spinner size={12} tone="current" /> : <RefreshCw size={14} aria-hidden="true" />}
            Sync
          </button>
        )}
      </div>
      {playlist.entries.length === 0 ? (
        <p className={styles.empty} data-testid="playlist-empty">
          No songs yet. Add one with Add song.
        </p>
      ) : (
        <ol className={styles.list}>
          {playlist.entries.map((entry, index) => (
            <EntryRow key={entry.id} entry={entry} index={index} last={index === playlist.entries.length - 1} />
          ))}
        </ol>
      )}
      <ConfirmModal
        open={confirmingDelete}
        onConfirm={() => {
          setConfirmingDelete(false);
          void presenter.deleteOpen();
        }}
        onCancel={() => setConfirmingDelete(false)}
        title="Delete playlist?"
        confirmLabel="Delete"
        confirmVariant="danger"
        confirmTestId="playlist-delete-confirm"
      >
        {playlist.name} will be gone for good.
      </ConfirmModal>
    </div>
  );
});

const EntryRow = observer(function EntryRow({
  entry,
  index,
  last,
}: {
  entry: PlaylistEntry;
  index: number;
  last: boolean;
}) {
  const presenter = React.useContext(PlaylistsPresenterContext)!;
  const song = entry.origin ?? entry.track;
  return (
    <li className={styles.entry} data-testid="playlist-entry">
      <div className={styles.rowText}>
        <span className={styles.entryTitle} data-testid="playlist-entry-title">
          {song?.title}
        </span>
        {song?.artists && <span className={styles.entryArtist}>{song.artists}</span>}
        <EntryStatus entry={entry} />
      </div>
      <button
        type="button"
        className={styles.iconButton}
        disabled={entry.track == null}
        onClick={() => presenter.queueEntry(entry)}
        aria-label={`Add ${song?.title ?? 'this song'} to the queue`}
        title="Add to the queue"
        data-testid="playlist-entry-queue"
      >
        <ListPlus size={16} aria-hidden="true" />
      </button>
      <DropdownButton
        label={<EllipsisVertical size={14} aria-hidden="true" />}
        className={styles.iconButton}
        title={`More actions for ${song?.title ?? 'this song'}`}
        testId="playlist-entry-menu"
      >
        {(close) => (
          <>
            <ActionMenuItem
              label={<MenuLabel icon={<Replace size={14} aria-hidden="true" />} text="Change song…" />}
              onClick={() => {
                presenter.startPick({ kind: 'replace', entryId: entry.id });
                close();
              }}
              testId="playlist-entry-change"
            />
            {index > 0 && (
              <ActionMenuItem
                label={<MenuLabel icon={<ArrowUp size={14} aria-hidden="true" />} text="Move up" />}
                onClick={() => {
                  void presenter.moveEntry(entry.id, index - 1);
                  close();
                }}
                testId="playlist-entry-up"
              />
            )}
            {!last && (
              <ActionMenuItem
                label={<MenuLabel icon={<ArrowDown size={14} aria-hidden="true" />} text="Move down" />}
                onClick={() => {
                  void presenter.moveEntry(entry.id, index + 1);
                  close();
                }}
                testId="playlist-entry-down"
              />
            )}
            <ActionMenuItem
              label={<MenuLabel icon={<Trash2 size={14} aria-hidden="true" />} text="Remove from playlist" />}
              onClick={() => {
                void presenter.removeEntry(entry.id);
                close();
              }}
              testId="playlist-entry-remove"
            />
          </>
        )}
      </DropdownButton>
    </li>
  );
});

const EntryStatus = ({ entry }: { entry: PlaylistEntry }): React.ReactElement => {
  switch (entry.status) {
    case 'matching':
      return (
        <span className={styles.status} data-testid="playlist-entry-status">
          <Spinner size={10} tone="current" className={styles.statusSpinner} />
          Finding a match…
        </span>
      );
    case 'unmatched':
      return (
        <span className={classNames(styles.status, styles.statusFailed)} data-testid="playlist-entry-status">
          No match found. Pick one with Change song.
        </span>
      );
    case 'ready': {
      const { track, origin } = entry;
      const matched = origin != null && origin.sourceUrl !== track.sourceUrl;
      return (
        <span className={styles.status} data-testid="playlist-entry-status">
          {matched ? `Plays ${track.title} · ` : ''}
          {serviceLabel(track.service)}
          {typeof track.durationSec === 'number' ? ` · ${formatDuration(track.durationSec)}` : ''}
        </span>
      );
    }
  }
};

const SongPickerView = observer(function SongPickerView({
  playlist,
  picker,
}: {
  playlist: Playlist;
  picker: SongPicker;
}) {
  const presenter = React.useContext(PlaylistsPresenterContext)!;
  const { target } = picker;
  const replacing = target.kind === 'replace' ? playlist.entries.find((e) => e.id === target.entryId) : undefined;
  const replacingSong = replacing?.origin ?? replacing?.track;
  const searching = picker.phase.kind === 'searching';
  return (
    <div className={styles.panel} data-testid="playlist-picker">
      <header className={styles.detailHeader}>
        <BackButton
          label={`Back to ${playlist.name}`}
          onClick={() => presenter.cancelPick()}
          testId="playlist-pick-cancel"
        />
        <span className={styles.title}>
          {replacingSong == null ? `Add a song to ${playlist.name}` : `Change ${replacingSong.title}`}
        </span>
      </header>
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void presenter.searchPick();
        }}
      >
        <input
          type="text"
          className={styles.field}
          value={picker.query}
          onChange={(e) => presenter.setPickQuery(e.target.value)}
          placeholder="Search songs"
          aria-label="Search query"
          autoFocus
          data-testid="playlist-pick-input"
        />
        <button
          type="submit"
          className={styles.primaryButton}
          disabled={picker.query.trim().length === 0}
          aria-busy={searching}
          aria-label={searching ? 'Searching' : 'Search'}
          data-testid="playlist-pick-submit"
        >
          <Search size={16} aria-hidden="true" />
        </button>
      </form>
      {picker.phase.kind === 'results' ? (
        <ul className={styles.list}>
          {picker.results.map((result) => (
            <li key={result.id}>
              <button
                type="button"
                className={styles.pickResult}
                onClick={() => void presenter.pick(result)}
                data-testid={`playlist-pick-result-${result.id}`}
              >
                <ResultSummary result={result} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div
          className={classNames(styles.placeholder, picker.phase.kind === 'error' && styles.statusFailed)}
          data-testid="playlist-pick-placeholder"
        >
          {pickPlaceholder(picker.phase)}
        </div>
      )}
    </div>
  );
});

function pickPlaceholder(phase: SongPicker['phase']): React.ReactNode {
  switch (phase.kind) {
    case 'searching':
      return <ScoreSpinner label="Searching" />;
    case 'no-results':
      return 'No tracks found.';
    case 'error':
      return `Search failed: ${phase.message}`;
    default:
      return 'Search across your configured services.';
  }
}

const MenuLabel = ({ icon, text }: { icon: React.ReactNode; text: string }): React.ReactElement => (
  <span className={styles.menuLabel}>
    {icon}
    {text}
  </span>
);
