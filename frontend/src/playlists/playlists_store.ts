import { makeAutoObservable, observable } from 'mobx';
import type { SearchPhase } from 'src/music_source/music_source_store';
import type { TrackResult } from 'src/net/music_source_client';
import type { Playlist, PlaylistSummary } from 'src/net/playlists_client';

export type PickTarget = { kind: 'add' } | { kind: 'replace'; entryId: string };

export type SongPicker = {
  target: PickTarget;
  query: string;
  phase: SearchPhase;
  results: TrackResult[];
  saving: boolean;
};

export class PlaylistsStore {
  summaries: PlaylistSummary[] = [];
  loaded = false;
  /** Goes up whenever a playlist changes here, for remotes to know theirs are stale. */
  changeCount = 0;
  importUrl = '';
  importing = false;
  creating = false;
  openId: string | undefined = undefined;
  /** Unset while the one behind `openId` loads. */
  openPlaylist: Playlist | undefined = undefined;
  syncing = false;
  picker: SongPicker | undefined = undefined;

  constructor() {
    makeAutoObservable(this, { summaries: observable.ref, openPlaylist: observable.ref, picker: observable.ref });
  }

  get openPlaylistMatching(): boolean {
    return this.openPlaylist?.entries.some((e) => e.status === 'matching') ?? false;
  }
}
