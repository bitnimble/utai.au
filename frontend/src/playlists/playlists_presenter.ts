import { makeAutoObservable, reaction } from 'mobx';
import { isBackendUnreachable } from 'src/net/backend_fetch';
import type { TrackResult } from 'src/net/music_source_client';
import {
  entrySong,
  type Playlist,
  type PlaylistEntry,
  type PlaylistSummary,
  type ReadyEntry,
  readyEntries,
  summarize,
} from 'src/net/playlists_client';
import { toastStore } from 'src/ui/toasts/toasts';
import type { PickTarget, PlaylistsStore, SongPicker } from './playlists_store';

export type PlaylistsApi = {
  list: () => Promise<PlaylistSummary[]>;
  get: (id: string) => Promise<Playlist>;
  create: (name: string) => Promise<Playlist>;
  importUrl: (url: string) => Promise<Playlist>;
  rename: (id: string, name: string) => Promise<Playlist>;
  delete: (id: string) => Promise<void>;
  sync: (id: string) => Promise<Playlist>;
  addTrack: (id: string, track: TrackResult) => Promise<Playlist>;
  removeEntry: (id: string, entryId: string) => Promise<Playlist>;
  replaceTrack: (id: string, entryId: string, track: TrackResult) => Promise<Playlist>;
  moveEntry: (id: string, entryId: string, index: number) => Promise<Playlist>;
  search: (query: string, signal?: AbortSignal) => Promise<TrackResult[]>;
};

export type QueuePlaylistSongs = (playlist: Playlist, entries: ReadyEntry[]) => void;

const MATCH_POLL_MS = 2000;

export class PlaylistsPresenter {
  private pickController: AbortController | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private refreshing = false;
  private latestLoad = 0;
  private unmatchedToastId: string | undefined;
  private disposers: Array<() => void> = [];

  /** `changedElsewhere` is observed: once loaded from, a new value reloads the playlists, undefined doesn't. */
  constructor(
    private readonly store: PlaylistsStore,
    private readonly api: PlaylistsApi,
    private readonly onQueue: QueuePlaylistSongs,
    private readonly changedElsewhere: () => number | undefined = () => undefined,
  ) {
    makeAutoObservable<
      this,
      | 'store'
      | 'api'
      | 'onQueue'
      | 'changedElsewhere'
      | 'pickController'
      | 'pollTimer'
      | 'refreshing'
      | 'latestLoad'
      | 'unmatchedToastId'
      | 'disposers'
    >(this, {
      store: false,
      api: false,
      onQueue: false,
      changedElsewhere: false,
      pickController: false,
      pollTimer: false,
      refreshing: false,
      latestLoad: false,
      unmatchedToastId: false,
      disposers: false,
    });
  }

  init(): void {
    this.disposers.push(
      reaction(
        () => (this.store.openPlaylistMatching ? this.store.openId : undefined),
        (id) => this.pollWhileMatching(id),
        { fireImmediately: true },
      ),
      () => this.pollWhileMatching(undefined),
      reaction(this.changedElsewhere, (change) => {
        if (change != null && this.latestLoad > 0) void this.load();
      }),
    );
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.pickController?.abort();
  }

  async load(): Promise<void> {
    const load = ++this.latestLoad;
    try {
      let summaries: PlaylistSummary[];
      let changeCount: number;
      do {
        changeCount = this.store.changeCount;
        summaries = await this.api.list();
        // A playlist that changed meanwhile may be missing its change from this list.
      } while (changeCount !== this.store.changeCount);
      if (load === this.latestLoad) this.showSummaries(summaries);
    } catch (err) {
      if (load === this.latestLoad) report('load playlists', err);
    }
  }

  adopt(playlist: Playlist): void {
    const { openId, openPlaylist } = this.store;
    if (openId === playlist.id && (openPlaylist == null || playlist.revision > openPlaylist.revision)) {
      this.store.openPlaylist = playlist;
    }
    const listed = this.store.summaries.find((p) => p.id === playlist.id);
    if (listed != null && listed.revision >= playlist.revision) return;
    const summary = summarize(playlist);
    this.store.summaries =
      listed == null
        ? [...this.store.summaries, summary]
        : this.store.summaries.map((p) => (p === listed ? summary : p));
    this.store.changeCount++;
  }

  forget(id: string): void {
    this.store.summaries = this.store.summaries.filter((p) => p.id !== id);
    this.store.changeCount++;
    if (this.store.openId === id) this.close();
  }

  setImportUrl(url: string): void {
    this.store.importUrl = url;
  }

  async importFromUrl(): Promise<void> {
    const url = this.store.importUrl.trim();
    if (url.length === 0 || this.store.importing) return;
    this.store.importing = true;
    let imported: Playlist | undefined;
    try {
      imported = await this.api.importUrl(url);
    } catch (err) {
      report('import that playlist', err);
    }
    this.finishImport(imported);
  }

  async create(): Promise<void> {
    if (this.store.creating) return;
    this.store.creating = true;
    let created: Playlist | undefined;
    try {
      created = await this.api.create('New playlist');
    } catch (err) {
      report('create a playlist', err);
    }
    this.finishCreate(created);
  }

  open(id: string): void {
    this.cancelPick();
    this.store.openId = id;
    this.store.openPlaylist = undefined;
    void this.refresh(id);
  }

  close(): void {
    this.cancelPick();
    this.store.openId = undefined;
    this.store.openPlaylist = undefined;
  }

  async rename(name: string): Promise<void> {
    const playlist = this.store.openPlaylist;
    if (playlist == null || name.trim().length === 0 || name.trim() === playlist.name) return;
    await this.edit('rename the playlist', () => this.api.rename(playlist.id, name));
  }

  async deleteOpen(): Promise<void> {
    const id = this.store.openId;
    if (id == null) return;
    try {
      await this.api.delete(id);
      this.forget(id);
    } catch (err) {
      report('delete the playlist', err);
    }
  }

  async sync(): Promise<void> {
    const playlist = this.store.openPlaylist;
    if (playlist?.source == null || this.store.syncing) return;
    this.store.syncing = true;
    if (await this.edit('sync the playlist', () => this.api.sync(playlist.id))) {
      toastStore.showSuccess(`Synced ${playlist.name}.`);
    }
    this.finishSync();
  }

  async removeEntry(entryId: string): Promise<void> {
    const id = this.store.openId;
    if (id != null) await this.edit('remove the song', () => this.api.removeEntry(id, entryId));
  }

  async moveEntry(entryId: string, index: number): Promise<void> {
    const id = this.store.openId;
    if (id != null) await this.edit('move the song', () => this.api.moveEntry(id, entryId, index));
  }

  queueEntry(entry: PlaylistEntry): void {
    const playlist = this.store.openPlaylist;
    if (playlist != null && entry.status === 'ready') this.onQueue(playlist, [entry]);
  }

  queueAll(): void {
    const playlist = this.store.openPlaylist;
    if (playlist == null) return;
    this.onQueue(playlist, readyEntries(playlist));
    const matching = playlist.entries.filter((e) => e.status === 'matching').length;
    if (matching === 0) return;
    if (this.unmatchedToastId != null) toastStore.dismiss(this.unmatchedToastId);
    this.unmatchedToastId = toastStore.showWarning(
      `Left out ${matching} ${matching === 1 ? 'song' : 'songs'} still being matched.`,
    );
  }

  startPick(target: PickTarget): void {
    this.pickController?.abort();
    const entry =
      target.kind === 'replace' ? this.store.openPlaylist?.entries.find((e) => e.id === target.entryId) : undefined;
    const song = entry && entrySong(entry);
    const query = song == null ? '' : `${song.artists.split(',')[0].trim()} ${song.title}`.trim();
    this.store.picker = { target, query, phase: { kind: 'idle' }, results: [], saving: false };
    if (query.length > 0) void this.searchPick();
  }

  setPickQuery(query: string): void {
    if (this.store.picker != null) this.store.picker = { ...this.store.picker, query };
  }

  async searchPick(): Promise<void> {
    const query = this.store.picker?.query.trim() ?? '';
    if (query.length === 0) return;
    this.pickController?.abort();
    const controller = new AbortController();
    this.pickController = controller;
    this.updatePicker({ phase: { kind: 'searching' } });
    try {
      const results = await this.api.search(query, controller.signal);
      if (controller.signal.aborted) return;
      this.updatePicker({ results, phase: results.length === 0 ? { kind: 'no-results' } : { kind: 'results' } });
    } catch (err) {
      if (controller.signal.aborted) return;
      this.updatePicker({ phase: { kind: 'error', message: message(err) } });
    }
  }

  async pick(track: TrackResult): Promise<void> {
    const id = this.store.openId;
    const picker = this.store.picker;
    if (id == null || picker == null || picker.saving) return;
    const { target } = picker;
    this.updatePicker({ saving: true });
    const picked =
      target.kind === 'add'
        ? await this.edit('add the song', () => this.api.addTrack(id, track))
        : await this.edit('change the song', () => this.api.replaceTrack(id, target.entryId, track));
    if (this.store.picker?.target !== target) return;
    if (picked) this.cancelPick();
    else this.updatePicker({ saving: false });
  }

  cancelPick(): void {
    this.pickController?.abort();
    this.store.picker = undefined;
  }

  private pollWhileMatching(id: string | undefined): void {
    clearInterval(this.pollTimer);
    this.pollTimer =
      id == null
        ? undefined
        : setInterval(() => {
            if (!this.refreshing) void this.refresh(id);
          }, MATCH_POLL_MS);
  }

  private async refresh(id: string): Promise<void> {
    this.refreshing = true;
    try {
      const playlist = await this.api.get(id);
      if (this.store.openId === id) this.adopt(playlist);
    } catch (err) {
      // One already showing stays up; its next poll or change tries again.
      if (this.store.openId === id && this.store.openPlaylist == null) {
        this.close();
        report('open the playlist', err);
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async edit(what: string, run: () => Promise<Playlist>): Promise<boolean> {
    try {
      this.adopt(await run());
      return true;
    } catch (err) {
      report(what, err);
      return false;
    }
  }

  private showSummaries(summaries: PlaylistSummary[]): void {
    this.store.summaries = summaries;
    this.store.loaded = true;
    const { openId, openPlaylist } = this.store;
    if (openId == null) return;
    const listed = summaries.find((p) => p.id === openId);
    if (listed == null) this.close();
    else if (openPlaylist != null && openPlaylist.revision !== listed.revision) void this.refresh(openId);
  }

  private finishImport(imported: Playlist | undefined): void {
    this.store.importing = false;
    if (imported == null) return;
    this.store.importUrl = '';
    // Not over another playlist opened while this one was importing.
    if (this.store.openId == null) this.store.openId = imported.id;
    this.adopt(imported);
    toastStore.showSuccess(`Imported ${imported.name} (${imported.entries.length} songs).`);
  }

  private finishCreate(created: Playlist | undefined): void {
    this.store.creating = false;
    if (created == null) return;
    if (this.store.openId == null) this.store.openId = created.id;
    this.adopt(created);
  }

  private finishSync(): void {
    this.store.syncing = false;
  }

  private updatePicker(patch: Partial<Omit<SongPicker, 'target'>>): void {
    if (this.store.picker != null) this.store.picker = { ...this.store.picker, ...patch };
  }
}

function report(what: string, err: unknown): void {
  if (!isBackendUnreachable(err)) toastStore.showError(`Could not ${what}: ${message(err)}`);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
