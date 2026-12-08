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
};

export class PlaylistsStore {
  summaries: PlaylistSummary[] = [];
  loaded = false;
  importUrl = '';
  importing = false;
  openId: string | undefined = undefined;
  open: Playlist | undefined = undefined;
  syncing = false;
  picker: SongPicker | undefined = undefined;

  constructor() {
    makeAutoObservable(this, { summaries: observable.ref, open: observable.ref, picker: observable.ref });
  }

  get openPlaylist(): Playlist | undefined {
    return this.open != null && this.open.id === this.openId ? this.open : undefined;
  }

  get openPlaylistMatching(): boolean {
    return this.openPlaylist?.entries.some((e) => e.status === 'matching') ?? false;
  }
}
