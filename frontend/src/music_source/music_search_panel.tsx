import classNames from 'classnames';
import { Music, Search } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { MAX_SEARCH_QUERY_CHARS, type TrackResult } from 'src/net/music_source_client';
import { ScoreSpinner } from 'src/ui/score_spinner/score_spinner';
import { MusicSourcePresenterContext, MusicSourceStoreContext } from './music_source_contexts';
import type { MusicSourcePresenter } from './music_source_presenter';
import type { MusicSourceStore, SearchPhase } from './music_source_store';
import styles from './music_search_panel.module.css';

/**
 * Search-a-streaming-service panel: a query box, priority-merged results across
 * the user's configured services, and an Add to queue for the selection.
 */
export const MusicSearchPanel = observer(function MusicSearchPanel() {
  const store = React.useContext(MusicSourceStoreContext)!;
  const presenter = React.useContext(MusicSourcePresenterContext)!;
  React.useEffect(() => {
    void presenter.ensureLoaded();
  }, [presenter]);

  return (
    <div className={styles.panel} data-testid="music-search">
      <SearchForm
        query={store.searchQuery}
        searching={store.searchPhase.kind === 'searching'}
        onQueryChange={(query) => presenter.setQuery(query)}
        onSubmit={() => void presenter.search(store.searchQuery)}
      />
      <SearchResults
        phase={store.searchPhase}
        results={store.results}
        selectedId={store.selectedId}
        onPick={(result) => presenter.selectResult(result.id)}
      />
      <QueueFooter store={store} presenter={presenter} />
    </div>
  );
});

export const SearchForm = observer(function SearchForm({
  query,
  searching,
  autoFocus,
  onQueryChange,
  onSubmit,
}: {
  query: string;
  searching: boolean;
  autoFocus?: boolean;
  onQueryChange: (query: string) => void;
  onSubmit: () => void;
}) {
  return (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <input
        type="text"
        className={styles.field}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        maxLength={MAX_SEARCH_QUERY_CHARS}
        placeholder="Search songs (e.g. Daft Punk Get Lucky)"
        aria-label="Search query"
        autoFocus={autoFocus}
        data-testid="music-search-input"
      />
      <button
        type="submit"
        className={styles.searchButton}
        disabled={query.trim().length === 0}
        aria-busy={searching}
        aria-label={searching ? 'Searching' : 'Search'}
        title={searching ? 'Searching…' : 'Search'}
        data-testid="music-search-submit"
      >
        <Search size={16} aria-hidden="true" />
      </button>
    </form>
  );
});

export const SearchResults = observer(function SearchResults({
  phase,
  results,
  selectedId,
  disabled,
  onPick,
}: {
  phase: SearchPhase;
  results: TrackResult[];
  selectedId?: string;
  disabled?: boolean;
  onPick: (result: TrackResult) => void;
}) {
  if (phase.kind === 'results') {
    return (
      <div className={styles.results} data-testid="music-search-results">
        <ul className={styles.resultsList}>
          {results.map((result) => (
            <ResultRow
              key={result.id}
              result={result}
              selected={result.id === selectedId}
              disabled={disabled}
              onPick={() => onPick(result)}
            />
          ))}
        </ul>
      </div>
    );
  }
  let content: React.ReactNode = null;
  let errorTone = false;
  if (phase.kind === 'searching') content = <ScoreSpinner label="Searching" testId="music-search-spinner" />;
  else if (phase.kind === 'no-results') content = 'No tracks found.';
  else if (phase.kind === 'error') {
    content = `Search failed: ${phase.message}`;
    errorTone = true;
  } else content = 'Search across your configured services.';
  return (
    <div className={styles.results} data-testid="music-search-results">
      <div className={classNames(styles.placeholder, errorTone && styles.placeholderError)}>
        {content}
      </div>
    </div>
  );
});

const ResultRow = observer(function ResultRow({
  result,
  selected,
  disabled,
  onPick,
}: {
  result: TrackResult;
  selected: boolean;
  disabled?: boolean;
  onPick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        className={classNames(styles.resultItem, selected && styles.resultItemSelected)}
        disabled={disabled}
        aria-current={selected}
        onClick={onPick}
        data-testid={`music-search-result-${result.id}`}
      >
        <ResultSummary result={result} />
      </button>
    </li>
  );
});

/** A fragment, for the caller to lay out in a row. */
export const ResultSummary = ({ result }: { result: TrackResult }): React.ReactElement => (
  <>
    <span className={styles.thumbnail}>
      <Music size={24} aria-hidden="true" />
      {result.coverUrl != null && (
        <img
          src={result.coverUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={(e) => {
            e.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
    <span className={styles.resultText}>
      <span className={styles.resultTitle}>{result.title}</span>
      {result.artists && <span className={styles.resultArtist}>{result.artists}</span>}
      <span className={styles.resultSecondary}>
        {serviceLabel(result.service)}
        {result.album ? ` · ${result.album}` : ''}
        {typeof result.durationSec === 'number' ? ` · ${formatDuration(result.durationSec)}` : ''}
      </span>
    </span>
  </>
);

const QueueFooter = observer(function QueueFooter({
  store,
  presenter,
}: {
  store: MusicSourceStore;
  presenter: MusicSourcePresenter;
}) {
  return (
    <footer className={styles.footer} data-testid="music-search-footer">
      <span className={styles.footerHint}>Select a track, then add it to the queue.</span>
      <button
        type="button"
        className={styles.queueButton}
        onClick={() => presenter.addSelectedToQueue()}
        disabled={store.selectedResult == null}
        data-testid="music-add-to-queue"
      >
        Add to queue
      </button>
    </footer>
  );
});

const SERVICE_LABELS: Record<string, string> = {
  tidal: 'Tidal',
  qobuz: 'Qobuz',
  deezer: 'Deezer',
  spotify: 'Spotify',
  apple_music: 'Apple Music',
  soundcloud: 'SoundCloud',
  youtube_music: 'YouTube Music',
  youtube: 'YouTube',
};

export function serviceLabel(id: string): string {
  return SERVICE_LABELS[id] ?? id;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}
