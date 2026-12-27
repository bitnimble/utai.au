import { comparer, makeAutoObservable, reaction } from 'mobx';
import type { AudioDevicePresenter } from 'src/audio_devices/audio_device_presenter';
import type { AudioDeviceStore } from 'src/audio_devices/audio_device_store';
import { stemLabel } from 'src/editing/playback/audio_tracks';
import type { PlaybackEngine } from 'src/editing/playback/playback_engine';
import type { KaraokePresenter } from 'src/karaoke/karaoke_presenter';
import type { SongStore } from 'src/karaoke/song_store';
import { sessionLane } from 'src/net/backend_fetch';
import type { TrackResult } from 'src/net/music_source_client';
import { type Playlist, readyEntries } from 'src/net/playlists_client';
import type { PlaylistsApi, PlaylistsPresenter } from 'src/playlists/playlists_presenter';
import type { PlaylistsStore } from 'src/playlists/playlists_store';
import type { QueueSource } from 'src/queue/prepare_song';
import type { QueuePresenter } from 'src/queue/queue_presenter';
import type { PlayedSong, QueueItem, QueueStore } from 'src/queue/queue_store';
import type { AppSettingsPresenter } from 'src/settings/app_settings_presenter';
import type { AppSettingsStore } from 'src/settings/app_settings_store';
import { toastStore } from 'src/ui/toasts/toasts';
import { hostPath } from './app_route';
import { createSession, type HostSession, SessionSocket, type SocketStatus } from './session_client';
import {
  answerableCommandSchema,
  type HostReply,
  type HostState,
  hostStateSchema,
  MAX_REMOTE_QUEUE_LENGTH,
  type PlaylistRequest,
  type RelayFrame,
  type RemoteCommand,
  remoteCommandSchema,
  type RemotePlayedSong,
  type RemoteQueueItem,
} from './session_protocol';
import type { SessionHostStore } from './session_host_store';

export type SearchTracks = (query: string, signal?: AbortSignal) => Promise<TrackResult[]>;

type Transport = Pick<PlaybackEngine, 'state' | 'currentTime' | 'speed' | 'pause' | 'audioTracks'>;

export type SessionHostDeps = {
  queue: QueueStore;
  queuePresenter: Pick<QueuePresenter, 'add' | 'addAll' | 'remove' | 'move' | 'playNext' | 'skip' | 'restoreHistory'>;
  song: SongStore;
  karaoke: Pick<KaraokePresenter, 'play' | 'pause' | 'seek' | 'setTrackVolume' | 'setTrackMuted' | 'setSpeed'>;
  transport: Transport;
  audioDevice: AudioDeviceStore;
  audioDevicePresenter: Pick<AudioDevicePresenter, 'setOutputVolume'>;
  appSettings: Pick<AppSettingsStore, 'vocalSurroundReverb'>;
  appSettingsPresenter: Pick<AppSettingsPresenter, 'setVocalSurroundReverb'>;
  searchTracks: SearchTracks;
  playlistsApi: Omit<PlaylistsApi, 'search'>;
  playlists: Pick<PlaylistsStore, 'changeCount'>;
  playlistsPresenter: Pick<PlaylistsPresenter, 'adopt' | 'forget'>;
};

type RequestSlots = { max: number; held: Set<AbortController> };

const POSITION_PUBLISH_MS = 1000;
const MAX_SERVICE_REQUESTS = 3;
const MAX_LOCAL_REQUESTS = 10;
const MAX_OFFERED_TRACKS = 500;
// The relay drops frames over 1,000,000 characters without a word.
const MAX_REPLY_CHARS = 900_000;

export class SessionHostPresenter {
  private socket: SessionSocket | undefined;
  private restored = false;
  private disposed = false;
  private replacedSinceOpen = false;
  private readonly serviceRequests: RequestSlots = { max: MAX_SERVICE_REQUESTS, held: new Set() };
  private readonly localRequests: RequestSlots = { max: MAX_LOCAL_REQUESTS, held: new Set() };
  /** Each remote's running search. */
  private readonly searches = new Map<string, AbortController>();
  /** Search results sent to remotes, keyed by `sourceUrl`. */
  private readonly offered = new Map<string, TrackResult>();
  private disposers: Array<() => void> = [];

  constructor(
    private readonly store: SessionHostStore,
    private readonly deps: SessionHostDeps,
  ) {
    makeAutoObservable<
      this,
      | 'store'
      | 'deps'
      | 'socket'
      | 'restored'
      | 'disposed'
      | 'replacedSinceOpen'
      | 'serviceRequests'
      | 'localRequests'
      | 'searches'
      | 'offered'
      | 'disposers'
    >(this, {
      store: false,
      deps: false,
      socket: false,
      restored: false,
      disposed: false,
      replacedSinceOpen: false,
      serviceRequests: false,
      localRequests: false,
      searches: false,
      offered: false,
      disposers: false,
    });
  }

  start(): void {
    this.disposed = false;
    this.connect();
    const positionTimer = setInterval(() => {
      if (this.deps.transport.state === 'playing') this.publish();
    }, POSITION_PUBLISH_MS);
    this.disposers.push(
      () => clearInterval(positionTimer),
      reaction(
        () => ({
          ...this.stateWithoutPosition(),
          // While playing, the timer above keeps remotes in step instead of every frame.
          pausedAt: this.deps.transport.state === 'playing' ? undefined : this.deps.transport.currentTime,
        }),
        () => this.publish(),
        { equals: comparer.structural },
      ),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.socket?.close();
    this.socket = undefined;
    if (sessionLane.id === this.store.code) sessionLane.id = undefined;
  }

  reclaim(): void {
    this.socket?.open();
  }

  /** Replaces a session the relay lost (e.g. it restarted), keeping this device's queue. */
  async startNewSession(): Promise<void> {
    const lost = this.store.session;
    this.socket?.close();
    this.setStatus('connecting');
    let next: HostSession;
    try {
      next = await createSession(lost.apiBase);
    } catch (err) {
      this.setStatus('missing');
      toastStore.showWarning(
        `This session ended and a new one couldn't start, so phones can't join: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (this.disposed) return;
    this.adopt(next);
    if (window.location.pathname === hostPath(lost.info.id)) {
      window.history.replaceState(null, '', hostPath(next.info.id));
    }
    toastStore.showWarning(`This session ended, so it's now session ${next.info.id}. Phones need to join again.`);
    this.connect();
  }

  openJoin(): void {
    this.store.joinOpen = true;
  }

  closeJoin(): void {
    this.store.joinOpen = false;
  }

  private connect(): void {
    sessionLane.id = this.store.code;
    this.socket = SessionSocket.forHost(this.store.session, {
      onFrame: (frame) => this.onFrame(frame),
      onStatus: (status) => this.onStatus(status),
    });
    this.socket.open();
  }

  private adopt(session: HostSession): void {
    this.store.session = session;
    this.restored = true;
    this.offered.clear();
  }

  private onStatus(status: SocketStatus): void {
    const was = this.store.status;
    this.setStatus(status);
    if (status === 'replaced' && was !== 'replaced') {
      void this.deps.transport.pause();
      toastStore.showWarning('Another device is now hosting this session; playback paused here.');
    }
    if (status === 'open') this.replacedSinceOpen = false;
    // Once per open: a relay that rejects even a fresh session would otherwise spin creating them.
    if ((status === 'missing' || status === 'forbidden') && !this.replacedSinceOpen) {
      this.replacedSinceOpen = true;
      void this.startNewSession();
    }
  }

  private setStatus(status: SocketStatus): void {
    this.store.status = status;
  }

  private onFrame(frame: RelayFrame): void {
    if (frame.type === 'hello') {
      this.restore(frame.state);
      this.publish();
      return;
    }
    if (frame.type !== 'command') return;
    const command = remoteCommandSchema.safeParse(frame.command);
    if (command.success) {
      this.run(command.data, frame.from);
      return;
    }
    const refused = answerableCommandSchema.safeParse(frame.command);
    if (refused.success) {
      this.reply(frame.from, { kind: 'error', requestId: refused.data.requestId, message: "The host can't do that." });
    }
  }

  /** A reloaded host picks its queue back up from what it last published. */
  private restore(state: unknown): void {
    if (this.restored) return;
    this.restored = true;
    const parsed = hostStateSchema.safeParse(state);
    if (!parsed.success) return;
    this.deps.queuePresenter.restoreHistory(parsed.data.history.map(fromRemotePlayed));
    if (this.deps.queue.items.length > 0) return;
    for (const item of parsed.data.queue) {
      if (item.track) this.deps.queuePresenter.add({ kind: 'streaming', track: item.track });
    }
  }

  private run(command: RemoteCommand, from: string): void {
    const { karaoke, queuePresenter, song } = this.deps;
    switch (command.kind) {
      case 'play':
        karaoke.play();
        return;
      case 'pause':
        karaoke.pause();
        return;
      case 'seek':
        karaoke.seek(clamp(command.sec, 0, song.durationSec));
        this.publish();
        return;
      case 'skip':
        queuePresenter.skip();
        return;
      case 'setVolume':
        this.deps.audioDevicePresenter.setOutputVolume(command.volume);
        return;
      case 'setTrackVolume':
        karaoke.setTrackVolume(command.id, command.volume);
        return;
      case 'setTrackMuted':
        karaoke.setTrackMuted(command.id, command.muted);
        return;
      case 'setSpeed':
        karaoke.setSpeed(command.speed);
        return;
      case 'setSurroundReverb':
        this.deps.appSettingsPresenter.setVocalSurroundReverb(command.on);
        return;
      case 'add': {
        const track = this.offered.get(command.track.sourceUrl) ?? this.playedTrack(command.track.sourceUrl);
        if (track == null || this.deps.queue.items.length >= MAX_REMOTE_QUEUE_LENGTH) return;
        queuePresenter.add({ kind: 'streaming', track });
        return;
      }
      case 'remove':
        queuePresenter.remove(command.id);
        return;
      case 'move':
        queuePresenter.move(command.id, clamp(command.toIndex, 0, this.deps.queue.items.length - 1));
        return;
      case 'playNext':
        queuePresenter.playNext(command.id);
        return;
      case 'search':
        void this.search(command.query, command.requestId, from);
        return;
      case 'playlistRequest': {
        const { request, requestId } = command;
        const slots = request.kind === 'import' || request.kind === 'sync' ? this.serviceRequests : this.localRequests;
        void this.answer(from, requestId, slots, () => this.runPlaylistRequest(request, requestId));
        return;
      }
      case 'addFromPlaylist':
        void this.answer(from, command.requestId, this.localRequests, () => this.addFromPlaylist(command));
        return;
    }
  }

  private async search(query: string, requestId: number, from: string): Promise<void> {
    const replaced = this.searches.get(from);
    if (replaced != null) {
      replaced.abort();
      this.serviceRequests.held.delete(replaced);
    }
    const controller = new AbortController();
    this.searches.set(from, controller);
    await this.answer(
      from,
      requestId,
      this.serviceRequests,
      async () => {
        const results = await this.deps.searchTracks(query, controller.signal);
        this.offer(results);
        return { kind: 'searchResults', requestId, results };
      },
      controller,
    );
    if (this.searches.get(from) === controller) this.searches.delete(from);
  }

  private async runPlaylistRequest(request: PlaylistRequest, requestId: number): Promise<HostReply> {
    const { playlistsApi: api, playlistsPresenter } = this.deps;
    const changed = (playlist: Playlist): HostReply => {
      playlistsPresenter.adopt(playlist);
      return playlistReply(requestId, playlist);
    };
    switch (request.kind) {
      case 'list':
        return { kind: 'playlists', requestId, playlists: await api.list() };
      case 'get':
        return playlistReply(requestId, await api.get(request.id));
      case 'create':
        return changed(await api.create(request.name));
      case 'import':
        return changed(await api.importUrl(request.url));
      case 'rename':
        return changed(await api.rename(request.id, request.name));
      case 'delete':
        await api.delete(request.id);
        playlistsPresenter.forget(request.id);
        return { kind: 'playlistDeleted', requestId };
      case 'sync':
        return changed(await api.sync(request.id));
      case 'addTrack':
        return changed(await api.addTrack(request.id, this.offeredTrack(request.track)));
      case 'removeEntry':
        return changed(await api.removeEntry(request.id, request.entryId));
      case 'replaceTrack':
        return changed(await api.replaceTrack(request.id, request.entryId, this.offeredTrack(request.track)));
      case 'moveEntry':
        return changed(await api.moveEntry(request.id, request.entryId, request.index));
    }
  }

  private offeredTrack({ sourceUrl }: TrackResult): TrackResult {
    const track = this.offered.get(sourceUrl);
    if (track == null) throw new Error("Pick a song from the host's search.");
    return track;
  }

  private async addFromPlaylist({
    playlistId,
    entryIds,
    requestId,
  }: Extract<RemoteCommand, { kind: 'addFromPlaylist' }>): Promise<HostReply> {
    const playlist = await this.deps.playlistsApi.get(playlistId);
    const room = MAX_REMOTE_QUEUE_LENGTH - this.deps.queue.items.length;
    if (room <= 0) throw new Error('The queue is full.');
    const wanted = new Set(entryIds);
    const sources = readyEntries(playlist)
      .filter((e) => wanted.has(e.id))
      .slice(0, room)
      .map(({ track }): QueueSource => ({ kind: 'streaming', track }));
    this.deps.queuePresenter.addAll(sources);
    return { kind: 'queued', requestId, count: sources.length };
  }

  private async answer(
    to: string,
    requestId: number,
    slots: RequestSlots,
    run: () => Promise<HostReply>,
    controller = new AbortController(),
  ): Promise<void> {
    if (slots.held.size >= slots.max) {
      this.reply(to, { kind: 'error', requestId, message: 'The host is busy. Try again.' });
      return;
    }
    slots.held.add(controller);
    let reply: HostReply;
    try {
      reply = await run();
    } catch (err) {
      reply = { kind: 'error', requestId, message: err instanceof Error ? err.message : String(err) };
    } finally {
      slots.held.delete(controller);
    }
    if (controller.signal.aborted) return;
    if (reply.kind === 'playlist' && JSON.stringify(reply).length > MAX_REPLY_CHARS) {
      reply = {
        kind: 'error',
        requestId,
        message: 'This playlist is too big for a phone to open. Use it on the host.',
      };
    }
    this.reply(to, reply);
  }

  private offer(results: TrackResult[]): void {
    for (const track of results) {
      this.offered.delete(track.sourceUrl);
      this.offered.set(track.sourceUrl, track);
    }
    for (const sourceUrl of this.offered.keys()) {
      if (this.offered.size <= MAX_OFFERED_TRACKS) break;
      this.offered.delete(sourceUrl);
    }
  }

  private playedTrack(sourceUrl: string): TrackResult | undefined {
    for (const { source } of this.deps.queue.history) {
      if (source?.kind === 'streaming' && source.track.sourceUrl === sourceUrl) return source.track;
    }
    return undefined;
  }

  private reply(to: string, reply: HostReply): void {
    this.socket?.send({ type: 'reply', to, reply });
  }

  private publish(): void {
    const state: HostState = { ...this.stateWithoutPosition(), positionSec: this.deps.transport.currentTime };
    this.socket?.send({ type: 'state', state });
  }

  private stateWithoutPosition(): Omit<HostState, 'positionSec'> {
    const { queue, song, transport, audioDevice, appSettings } = this.deps;
    return {
      nowPlaying:
        song.durationSec > 0
          ? {
              title: song.title,
              artist: song.artist,
              albumArtUrl: song.albumArtUrl || undefined,
              durationSec: song.durationSec,
            }
          : null,
      playback: transport.state === 'playing' || transport.state === 'paused' ? transport.state : 'idle',
      speed: transport.speed,
      outputVolume: audioDevice.outputVolume,
      tracks: Array.from(transport.audioTracks.values(), (track) => ({
        id: track.id,
        label: stemLabel(track),
        volume: track.volume,
        muted: track.muted,
      })),
      surroundReverb: appSettings.vocalSurroundReverb,
      queue: queue.items.map(toRemoteItem),
      history: queue.history.map(toRemotePlayed),
      waitingForId: queue.waitingFor?.id,
      canSkip: queue.canSkip,
      playlistsRevision: this.deps.playlists.changeCount,
    };
  }
}

/** Leaves out an origin that's the very song that plays, which most of a long playlist's are. */
function playlistReply(requestId: number, playlist: Playlist): HostReply {
  const entries = playlist.entries.map((e) =>
    e.status === 'ready' && e.origin?.sourceUrl === e.track.sourceUrl ? { ...e, origin: null } : e,
  );
  return { kind: 'playlist', requestId, playlist: { ...playlist, entries } };
}

function toRemoteItem(item: QueueItem): RemoteQueueItem {
  return {
    id: item.id,
    title: item.title,
    artist: item.artist,
    status: item.status.kind === 'ready' ? { kind: 'ready' } : item.status,
    track: item.source.kind === 'streaming' ? item.source.track : undefined,
  };
}

function toRemotePlayed({ title, artist, source }: PlayedSong): RemotePlayedSong {
  return { title, artist, track: source?.kind === 'streaming' ? source.track : undefined };
}

function fromRemotePlayed({ title, artist, track }: RemotePlayedSong): PlayedSong {
  return { title, artist, source: track ? { kind: 'streaming', track } : undefined };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
