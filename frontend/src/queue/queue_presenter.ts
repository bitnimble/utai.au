import { comparer, makeAutoObservable, reaction } from 'mobx';
import type { PlaybackEngine } from 'src/editing/playback/playback_engine';
import type { PreparedSong } from 'src/karaoke/song_bundle';
import type { SongIoPresenter } from 'src/karaoke/song_io_presenter';
import { cleanStreamingTitle, parseSongFilename } from 'src/lyrics/auto_lyrics';
import { isBackendUnreachable } from 'src/net/backend_fetch';
import {
  DownloadPausedError,
  type DownloadTrackOptions,
  type TrackDownload,
  type TrackResult,
} from 'src/net/music_source_client';
import type { SongIdentity } from 'src/song_identity/identify_song';
import type { IdentifyTrack } from 'src/song_identity/identify_track';
import { toastStore } from 'src/ui/toasts/toasts';
import type { PrepareSong, PrepareStage, QueueSource } from './prepare_song';
import { pausedLabel } from './paused_label';
import { PlayedSong, QueueItem, QueueItemId, QueueSidebarTab, QueueStore } from './queue_store';

const MAX_HISTORY_LENGTH = 100;
const MIN_RESUME_DELAY_MS = 1000;
const RESUME_CHECK_MS = 60_000;

type SongLoader = Pick<SongIoPresenter, 'preload' | 'loadPreparedSong' | 'clearSong'>;
type Transport = Pick<PlaybackEngine, 'state' | 'play' | 'stop' | 'onEnded'>;
type DownloadTrack = (track: TrackResult, opts?: DownloadTrackOptions) => TrackDownload;

/** Sole writer for {@link QueueStore}. */
export class QueuePresenter {
  private itemIdCounter = 0;
  private preparing: { id: QueueItemId; controller: AbortController } | undefined;
  private readonly identities = new Map<QueueItemId, Promise<SongIdentity>>();
  private readonly downloads = new Map<QueueItemId, { download: TrackDownload; controller: AbortController }>();
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private pausedToastId: string | undefined;
  private disposers: Array<() => void> = [];
  private disposed = false;

  constructor(
    private readonly store: QueueStore,
    private readonly songIo: SongLoader,
    private readonly transport: Transport,
    private readonly prepare: PrepareSong,
    private readonly identify: IdentifyTrack,
    private readonly download: DownloadTrack,
  ) {
    makeAutoObservable<
      this,
      | 'store'
      | 'songIo'
      | 'transport'
      | 'prepare'
      | 'identify'
      | 'download'
      | 'itemIdCounter'
      | 'preparing'
      | 'identities'
      | 'downloads'
      | 'resumeTimer'
      | 'pausedToastId'
      | 'disposers'
      | 'disposed'
      | 'find'
    >(this, {
      store: false,
      songIo: false,
      transport: false,
      prepare: false,
      identify: false,
      download: false,
      itemIdCounter: false,
      preparing: false,
      identities: false,
      downloads: false,
      resumeTimer: false,
      pausedToastId: false,
      find: false,
      disposers: false,
      disposed: false,
    });
  }

  init(): void {
    this.disposed = false;
    this.disposers.push(
      reaction(
        () => this.store.workingItems.map((i) => i.id),
        () => {
          this.startWorkingItems();
          this.prepareNext();
        },
        { fireImmediately: true, equals: comparer.shallow },
      ),
      reaction(
        () => this.store.resumeAtMs,
        (atMs) => this.scheduleResume(atMs),
        { fireImmediately: true },
      ),
      () => this.scheduleResume(undefined),
      this.transport.onEnded(() => this.setAwaitingNext()),
      // A manual replay of the current song means it's no longer finished.
      reaction(
        () => this.transport.state === 'playing',
        (playing) => {
          if (playing) this.store.awaitingNext = false;
        },
      ),
      reaction(
        () => (this.store.awaitingNext ? this.store.nextPlayable : undefined),
        (next) => {
          if (next?.status.kind === 'ready') void this.start(next);
        },
        { fireImmediately: true },
      ),
      // Held while a song starts: the one starting still needs its preloaded video.
      reaction(
        () => [this.store.starting == null, this.store.nextReadySong] as const,
        ([idle, song]) => {
          if (idle) this.songIo.preload(song);
        },
        { fireImmediately: true, equals: comparer.shallow },
      ),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.songIo.preload(undefined);
    this.preparing?.controller.abort();
    for (const { controller } of this.downloads.values()) controller.abort();
    this.downloads.clear();
  }

  toggleSidebar(): void {
    this.store.sidebarOpen = !this.store.sidebarOpen;
  }

  closeSidebar(): void {
    this.store.sidebarOpen = false;
  }

  setSidebarTab(tab: QueueSidebarTab): void {
    this.store.sidebarTab = tab;
  }

  add(source: QueueSource): void {
    const { title } = this.enqueue(source);
    toastStore.showSuccess(`Added ${title} to the queue.`, { testId: 'queue-added' });
  }

  addAll(sources: QueueSource[]): void {
    if (sources.length === 0) return;
    if (sources.length === 1) return this.add(sources[0]);
    for (const source of sources) this.enqueue(source);
    toastStore.showSuccess(`Added ${sources.length} songs to the queue.`, { testId: 'queue-added' });
  }

  move(id: QueueItemId, toIndex: number): void {
    const from = this.store.items.findIndex((i) => i.id === id);
    if (from < 0 || from === toIndex) return;
    const items = this.store.items.slice();
    const [item] = items.splice(from, 1);
    items.splice(toIndex, 0, item);
    this.store.items = items;
  }

  playNext(id: QueueItemId): void {
    this.move(id, 0);
  }

  remove(id: QueueItemId): void {
    this.store.items = this.store.items.filter((i) => i.id !== id);
    this.identities.delete(id);
    this.downloads.get(id)?.controller.abort();
    this.downloads.delete(id);
    if (this.preparing?.id === id) this.preparing.controller.abort();
  }

  /** Appends songs played before this page loaded. */
  restoreHistory(history: PlayedSong[]): void {
    this.store.history = [...this.store.history, ...history].slice(0, MAX_HISTORY_LENGTH);
  }

  /** Drop the current song; the next one starts as soon as it's ready. */
  skip(): void {
    if (!this.store.canSkip) return;
    // Not cleared when the next song can follow at once: that would unmount the player holding its video.
    if (this.store.nextReadySong != null) this.transport.stop();
    else this.songIo.clearSong();
    this.store.nowPlaying = undefined;
    this.store.awaitingNext = true;
  }

  private enqueue(source: QueueSource): { title: string } {
    const label = sourceLabel(source);
    const id = `queue-${++this.itemIdCounter}`;
    this.store.items.push({ id, ...label, source, status: { kind: 'waiting' } });
    return label;
  }

  private startWorkingItems(retryPaused = false): void {
    for (const { id, source, status } of this.store.workingItems) {
      if (source.kind !== 'streaming' || status.kind === 'ready' || this.downloads.has(id)) continue;
      const paused = status.kind === 'paused';
      if (paused && !retryPaused && Date.now() < status.retryAtMs) continue;
      if (!this.identities.has(id)) this.identifyItem(id, source.track);
      if (!paused) this.update(id, { status: { kind: 'downloading', frac: 0 } });
      this.downloadItem(id, source.track);
    }
  }

  private scheduleResume(atMs: number | undefined): void {
    clearTimeout(this.resumeTimer);
    if (atMs == null) return this.dismissPausedToast();
    const remainingMs = Math.max(MIN_RESUME_DELAY_MS, atMs - Date.now());
    // In steps, as a timer can stand still while the computer sleeps.
    this.resumeTimer = setTimeout(
      () => (remainingMs <= RESUME_CHECK_MS ? this.resumePaused() : this.scheduleResume(atMs)),
      Math.min(remainingMs, RESUME_CHECK_MS),
    );
  }

  private resumePaused(): void {
    this.dismissPausedToast();
    this.startWorkingItems(true);
  }

  private dismissPausedToast(): void {
    if (this.pausedToastId != null) toastStore.dismiss(this.pausedToastId);
    this.pausedToastId = undefined;
  }

  private pause(id: QueueItemId, paused: DownloadPausedError): void {
    const { message, retryAtMs } = paused;
    this.update(id, { status: { kind: 'paused', message, retryAtMs } });
    this.pausedToastId ??= toastStore.showWarning(pausedLabel(paused), { testId: 'downloads-paused' });
  }

  /** Relabels the item as soon as its song is known; its prepare reuses the same lookup. */
  private identifyItem(id: QueueItemId, track: TrackResult): void {
    const identity = this.identify(track);
    this.identities.set(id, identity);
    void identity.then((song) => this.relabel(id, song));
  }

  private downloadItem(id: QueueItemId, track: TrackResult): void {
    const controller = new AbortController();
    const download = this.download(track, {
      signal: controller.signal,
      onProgress: ({ frac }) => {
        if (this.find(id)?.status.kind === 'downloading') this.setStage(id, { kind: 'downloading', frac });
      },
    });
    this.downloads.set(id, { download, controller });
    download.audio.then(
      () => {
        if (!controller.signal.aborted) this.audioArrived(id);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) this.downloadFailed(id, err);
      },
    );
  }

  /** Only now can the song prepare: doing so any sooner would hold up others that have theirs. */
  private audioArrived(id: QueueItemId): void {
    this.update(id, { status: { kind: 'waiting' } });
    this.prepareNext();
  }

  private downloadFailed(id: QueueItemId, err: unknown): void {
    this.downloads.delete(id);
    if (err instanceof DownloadPausedError) this.pause(id, err);
    else this.fail(id, err);
  }

  private fail(id: QueueItemId, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.update(id, { status: { kind: 'failed', message } });
    if (!isBackendUnreachable(err)) toastStore.showError(`Could not prepare ${this.find(id)?.title}: ${message}`);
  }

  private relabel(id: QueueItemId, song: SongIdentity): void {
    this.update(id, { title: song.title, artist: song.artist });
  }

  /** An action: `onEnded` fires from a timer / IPC callback, outside any action. */
  private setAwaitingNext(): void {
    this.store.awaitingNext = true;
  }

  private async start(item: QueueItem): Promise<void> {
    if (item.status.kind !== 'ready') return;
    this.store.awaitingNext = false;
    this.store.starting = item;
    this.store.items = this.store.items.filter((i) => i.id !== item.id);
    this.identities.delete(item.id);
    this.downloads.delete(item.id);
    try {
      await this.songIo.loadPreparedSong(item.status.song);
      await this.transport.play();
      if (this.transport.state === 'playing') this.recordPlayed(item);
    } catch (err) {
      toastStore.showError(`Could not play ${item.title}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.finishStart();
    }
  }

  private recordPlayed({ id, title, artist, source }: QueueItem): void {
    this.store.nowPlaying = { id, title, artist };
    this.store.history = [{ title, artist, source }, ...this.store.history].slice(0, MAX_HISTORY_LENGTH);
  }

  private finishStart(): void {
    this.store.starting = undefined;
    // A song that didn't start (no decodable audio, play failed) never ends,
    // so move on rather than stall the queue behind it.
    if (this.transport.state !== 'playing') this.store.awaitingNext = true;
  }

  private prepareNext(): void {
    // One at a time: a reorder waits for the in-flight song rather than preempting it.
    if (this.preparing || this.disposed) return;
    const item = this.store.nextToPrepare;
    if (!item) return;
    const controller = new AbortController();
    this.preparing = { id: item.id, controller };
    void this.runPrepare(item, controller);
  }

  private async runPrepare(item: QueueItem, controller: AbortController): Promise<void> {
    try {
      const song = await this.prepare(item.source, {
        signal: controller.signal,
        onStage: (stage) => this.setStage(item.id, stage),
        identity: this.identities.get(item.id),
        audio: this.downloads.get(item.id)?.download.audio,
      });
      void this.markReadyOnceVideoIsDone(item, song);
    } catch (err) {
      if (controller.signal.aborted) {
        this.redo(item.id);
      } else {
        this.downloads.get(item.id)?.controller.abort();
        this.downloads.delete(item.id);
        this.fail(item.id, err);
      }
    } finally {
      this.preparing = undefined;
      this.prepareNext();
    }
  }

  private async markReadyOnceVideoIsDone(item: QueueItem, song: PreparedSong): Promise<void> {
    const entry = this.downloads.get(item.id);
    if (entry != null) {
      this.update(item.id, { status: { kind: 'downloadingVideo' } });
      await entry.download.video;
      if (entry.controller.signal.aborted) {
        this.redo(item.id);
        return;
      }
      // Its stems are all the song needs now; this holds the rest of the download.
      this.downloads.delete(item.id);
    }
    this.update(item.id, {
      status: { kind: 'ready', song },
      title: song.meta.title || item.title,
      artist: song.meta.artist ?? item.artist,
    });
  }

  /** For a song aborted by a dispose; a removed one is already gone. */
  private redo(id: QueueItemId): void {
    // Init has already started its download again, which prepares it when it's in.
    if (!this.downloads.has(id)) this.update(id, { status: { kind: 'waiting' } });
  }

  private setStage(id: QueueItemId, stage: PrepareStage): void {
    const current = this.find(id)?.status;
    // Reported per download chunk / job event; only re-render on a visible change.
    if (current?.kind === 'downloading' && stage.kind === 'downloading') {
      if (Math.round(current.frac * 100) === Math.round(stage.frac * 100)) return;
    } else if (current?.kind === stage.kind) {
      return;
    }
    this.update(id, { status: stage });
  }

  private find(id: QueueItemId): QueueItem | undefined {
    return this.store.items.find((i) => i.id === id);
  }

  private update(id: QueueItemId, patch: Partial<Pick<QueueItem, 'title' | 'artist' | 'status'>>): void {
    this.store.items = this.store.items.map((i) => (i.id === id ? { ...i, ...patch } : i));
  }
}

function sourceLabel(source: QueueSource): { title: string; artist: string } {
  switch (source.kind) {
    case 'streaming':
      return {
        title: cleanStreamingTitle(source.track.title, source.track.artists),
        artist: source.track.artists,
      };
    case 'file': {
      const parsed = parseSongFilename(source.file.name);
      return { title: parsed.title || source.file.name, artist: parsed.artist };
    }
    case 'bundle':
      return { title: source.file.name.replace(/(\.utai)?\.zip$/i, ''), artist: '' };
  }
}
