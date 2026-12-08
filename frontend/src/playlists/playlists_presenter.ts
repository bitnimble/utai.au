import { makeAutoObservable, reaction } from 'mobx';
import { isBackendUnreachable } from 'src/net/backend_fetch';
import type { TrackResult } from 'src/net/music_source_client';
import {
  type Playlist,
  type PlaylistEntry,
  type PlaylistSummary,
  type ReadyEntry,
  readyEntries,
  summarize,
} from 'src/net/playlists_client';
import { toastStore } from 'src/ui/toasts/toasts';
import type { PickTarget, PlaylistsStore } from './playlists_store';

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
  private requestSeq = 0;
  private appliedSeq = 0;
  private disposers: Array<() => void> = [];

  constructor(
    private readonly store: PlaylistsStore,
    private readonly api: PlaylistsApi,
    private readonly onQueue: QueuePlaylistSongs,
  ) {
    makeAutoObservable<
      this,
      | 'store'
      | 'api'
      | 'onQueue'
      | 'pickController'
      | 'pollTimer'
      | 'refreshing'
      | 'requestSeq'
      | 'appliedSeq'
      | 'disposers'
    >(this, {
      store: false,
      api: false,
      onQueue: false,
      pickController: false,
      pollTimer: false,
      refreshing: false,
      requestSeq: false,
      appliedSeq: false,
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
    );
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.pickController?.abort();
  }

  async load(): Promise<void> {
    const openId = this.store.openId;
    if (openId != null) void this.refresh(openId);
    try {
      this.setSummaries(await this.api.list());
    } catch (err) {
      report('load playlists', err);
    }
  }

  adopt(playlist: Playlist): void {
    if (this.store.openId === playlist.id) this.store.open = playlist;
    const summary = summarize(playlist);
    const known = this.store.summaries.some((p) => p.id === playlist.id);
    this.store.summaries = known
      ? this.store.summaries.map((p) => (p.id === playlist.id ? summary : p))
      : [...this.store.summaries, summary];
  }

  forget(id: string): void {
    this.store.summaries = this.store.summaries.filter((p) => p.id !== id);
    if (this.store.openId === id) this.close();
  }

  setImportUrl(url: string): void {
    this.store.importUrl = url;
  }

  async importFromUrl(): Promise<void> {
    const url = this.store.importUrl.trim();
    if (url.length === 0 || this.store.importing) return;
    this.store.importing = true;
    try {
      const playlist = await this.api.importUrl(url);
      this.showNew(playlist);
      this.clearImport();
      toastStore.showSuccess(`Imported ${playlist.name} (${playlist.entries.length} songs).`, {
        testId: 'playlist-imported',
      });
    } catch (err) {
      report('import that playlist', err);
    } finally {
      this.finishImport();
    }
  }

  async create(): Promise<void> {
    try {
      this.showNew(await this.api.create('New playlist'));
    } catch (err) {
      report('create a playlist', err);
    }
  }

  open(id: string): void {
    this.showOpen(id);
    void this.refresh(id, true);
  }

  close(): void {
    this.store.openId = undefined;
    this.store.open = undefined;
    this.cancelPick();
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
      toastStore.showSuccess(`Synced ${playlist.name}.`, { testId: 'playlist-synced' });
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
    const entries = playlist == null ? [] : readyEntries(playlist);
    if (playlist != null && entries.length > 0) this.onQueue(playlist, entries);
  }

  startPick(target: PickTarget): void {
    this.pickController?.abort();
    const entry =
      target.kind === 'replace' ? this.store.openPlaylist?.entries.find((e) => e.id === target.entryId) : undefined;
    const song = entry?.origin ?? entry?.track;
    const query = song == null ? '' : `${song.artists.split(',')[0].trim()} ${song.title}`.trim();
    this.store.picker = { target, query, phase: { kind: 'idle' }, results: [] };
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
    const target = this.store.picker?.target;
    if (id == null || target == null) return;
    const picked =
      target.kind === 'add'
        ? await this.edit('add the song', () => this.api.addTrack(id, track))
        : await this.edit('change the song', () => this.api.replaceTrack(id, target.entryId, track));
    if (picked && this.store.picker?.target === target) this.cancelPick();
  }

  cancelPick(): void {
    this.pickController?.abort();
    this.store.picker = undefined;
  }

  private pollWhileMatching(id: string | undefined): void {
    clearInterval(this.pollTimer);
    this.pollTimer = id == null ? undefined : setInterval(() => void this.refresh(id), MATCH_POLL_MS);
  }

  private async refresh(id: string, reportFailure = false): Promise<void> {
    if (this.refreshing && !reportFailure) return;
    this.refreshing = true;
    const seq = ++this.requestSeq;
    try {
      const playlist = await this.api.get(id);
      if (this.store.openId === id) this.applyResponse(seq, playlist);
    } catch (err) {
      // A failed poll is retried by the next one.
      if (reportFailure) report('open the playlist', err);
    } finally {
      this.refreshing = false;
    }
  }

  private async edit(what: string, run: () => Promise<Playlist>): Promise<boolean> {
    const seq = ++this.requestSeq;
    try {
      this.applyResponse(seq, await run());
      return true;
    } catch (err) {
      report(what, err);
      return false;
    }
  }

  private applyResponse(seq: number, playlist: Playlist): void {
    // A response to an older request would undo a newer edit already shown.
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    this.adopt(playlist);
  }

  private showNew(playlist: Playlist): void {
    this.showOpen(playlist.id);
    this.adopt(playlist);
  }

  private showOpen(id: string): void {
    this.cancelPick();
    this.store.openId = id;
    if (this.store.open?.id !== id) this.store.open = undefined;
  }

  private updatePicker(patch: Partial<Omit<NonNullable<PlaylistsStore['picker']>, 'target'>>): void {
    if (this.store.picker != null) this.store.picker = { ...this.store.picker, ...patch };
  }

  private setSummaries(summaries: PlaylistSummary[]): void {
    this.store.summaries = summaries;
    this.store.loaded = true;
  }

  private clearImport(): void {
    this.store.importUrl = '';
  }

  private finishImport(): void {
    this.store.importing = false;
  }

  private finishSync(): void {
    this.store.syncing = false;
  }
}

function report(what: string, err: unknown): void {
  if (!isBackendUnreachable(err)) toastStore.showError(`Could not ${what}: ${message(err)}`);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
