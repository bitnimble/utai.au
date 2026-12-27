import { makeAutoObservable } from 'mobx';
import type { SearchPhase } from 'src/music_source/music_source_store';
import { BackendUnreachableError, isBackendUnreachable } from 'src/net/backend_fetch';
import { MAX_SEARCH_QUERY_CHARS,type TrackResult } from 'src/net/music_source_client';
import type { Playlist, ReadyEntry } from 'src/net/playlists_client';
import { toastStore } from 'src/ui/toasts/toasts';
import { SessionSocket, type SocketStatus } from '../session_client';
import {
  type HostReply,
  hostReplySchema,
  hostStateSchema,
  MAX_REMOTE_QUEUE_LENGTH,
  type RelayFrame,
  type RemoteCommand,
} from '../session_protocol';
import { type DragKey, type RemoteStore, type RemoteTab, trackDrag } from './remote_store';

const REQUEST_TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 60_000;
const OFFLINE_TOAST_TEST_ID = 'remote-offline';
const DRAG_SEND_INTERVAL_MS = 150;

type PendingRequest = { resolve: (reply: HostReply) => void; reject: (reason: unknown) => void };

export class RemotePresenter {
  private socket: SessionSocket | undefined;
  private nextRequestId = 0;
  private searchController: AbortController | undefined;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly dragSends = new Map<DragKey, ThrottledSend>();
  private readonly releasedDrags = new Set<DragKey>();

  constructor(
    private readonly store: RemoteStore,
    private readonly apiBase: string,
  ) {
    makeAutoObservable<
      this,
      | 'store'
      | 'apiBase'
      | 'socket'
      | 'nextRequestId'
      | 'searchController'
      | 'pending'
      | 'dragSends'
      | 'releasedDrags'
    >(this, {
      store: false,
      apiBase: false,
      socket: false,
      nextRequestId: false,
      searchController: false,
      pending: false,
      dragSends: false,
      releasedDrags: false,
    });
  }

  start(): void {
    this.socket = SessionSocket.forRemote(this.apiBase, this.store.sessionId, {
      onFrame: (frame) => this.onFrame(frame),
      onStatus: (status) => this.setStatus(status),
    });
    this.socket.open();
  }

  dispose(): void {
    this.socket?.close();
    this.socket = undefined;
    this.failPending();
    for (const send of this.dragSends.values()) send.cancel();
  }

  togglePlay(): void {
    this.send({ kind: this.store.host?.playback === 'playing' ? 'pause' : 'play' });
  }

  skip(): void {
    this.send({ kind: 'skip' });
  }

  seek(sec: number): void {
    this.drag('seek', sec, { kind: 'seek', sec });
  }

  setVolume(volume: number): void {
    this.drag('volume', volume, { kind: 'setVolume', volume });
  }

  setSpeed(speed: number): void {
    this.drag('speed', speed, { kind: 'setSpeed', speed });
  }

  setTrackVolume(id: string, volume: number): void {
    this.drag(trackDrag(id), volume, { kind: 'setTrackVolume', id, volume });
  }

  setTrackMuted(id: string, muted: boolean): void {
    this.send({ kind: 'setTrackMuted', id, muted });
  }

  setSurroundReverb(on: boolean): void {
    this.send({ kind: 'setSurroundReverb', on });
  }

  /** The drag ended: send its last value now, and drop the draft once the host's next state lands. */
  release(key: DragKey): void {
    this.dragSends.get(key)?.flush();
    this.releasedDrags.add(key);
  }

  remove(id: string): void {
    this.send({ kind: 'remove', id });
  }

  move(id: string, toIndex: number): void {
    this.send({ kind: 'move', id, toIndex });
  }

  playNext(id: string): void {
    this.send({ kind: 'playNext', id });
  }

  add(track: TrackResult): void {
    if ((this.store.host?.queue.length ?? 0) >= MAX_REMOTE_QUEUE_LENGTH) {
      toastStore.showError('The queue is full.');
      return;
    }
    if (this.send({ kind: 'add', track })) {
      toastStore.showSuccess(`Added ${track.title} to the queue.`, { testId: 'remote-added' });
    }
  }

  setTab(tab: RemoteTab): void {
    // The Audio tab's sliders unmount with it, so a drag cut short by that never releases.
    for (const key of this.store.drafts.keys()) this.release(key);
    this.store.tab = tab;
  }

  async addFromPlaylist(playlist: Playlist, entries: ReadyEntry[]): Promise<void> {
    let count: number;
    try {
      const reply = await this.request('queued', (requestId) => ({
        kind: 'addFromPlaylist',
        requestId,
        playlistId: playlist.id,
        entryIds: entries.map((e) => e.id),
      }));
      count = reply.count;
    } catch (err) {
      if (!isBackendUnreachable(err)) toastStore.showError(`Could not add to the queue: ${message(err)}`);
      return;
    }
    if (count === 0) {
      toastStore.showError(`Nothing added: ${playlist.name} has changed on the host.`);
      return;
    }
    let added = `${count} songs`;
    if (entries.length === 1) added = entries[0].track.title;
    else if (count < entries.length) added = `${count} of ${entries.length} songs`;
    toastStore.showSuccess(`Added ${added} to the queue.`, { testId: 'remote-added' });
  }

  openShare(): void {
    this.store.shareOpen = true;
  }

  closeShare(): void {
    this.store.shareOpen = false;
  }

  setQuery(query: string): void {
    this.store.searchQuery = query;
  }

  async search(): Promise<void> {
    const query = this.store.searchQuery.trim();
    if (query.length === 0) return;
    this.searchController?.abort();
    const controller = new AbortController();
    this.searchController = controller;
    this.store.searchPhase = { kind: 'searching' };
    try {
      const results = await this.searchHost(query, controller.signal);
      this.showSearch(results.length === 0 ? { kind: 'no-results' } : { kind: 'results' }, results);
    } catch (err) {
      if (!controller.signal.aborted) this.showSearch({ kind: 'error', message: message(err) }, []);
    }
  }

  async searchHost(query: string, signal?: AbortSignal): Promise<TrackResult[]> {
    const reply = await this.request(
      'searchResults',
      (requestId) => ({ kind: 'search', requestId, query: query.slice(0, MAX_SEARCH_QUERY_CHARS) }),
      { signal, timeoutMs: SEARCH_TIMEOUT_MS },
    );
    return reply.results;
  }

  async request<K extends HostReply['kind']>(
    kind: K,
    command: (requestId: number) => RemoteCommand,
    { signal, timeoutMs = REQUEST_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<Extract<HostReply, { kind: K }>> {
    signal?.throwIfAborted();
    const requestId = ++this.nextRequestId;
    // Not connected: `send` has already said so.
    if (!this.send(command(requestId))) throw new BackendUnreachableError();
    const { promise, resolve, reject } = Promise.withResolvers<HostReply>();
    this.pending.set(requestId, { resolve, reject });
    const timer = setTimeout(() => reject(new Error("The host didn't answer.")), timeoutMs);
    const onAbort = (): void => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const reply = await promise;
      if (reply.kind === 'error') throw new Error(reply.message);
      if (!isReply(reply, kind)) throw new Error(`The host answered ${reply.kind}.`);
      return reply;
    } finally {
      clearTimeout(timer);
      this.pending.delete(requestId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private showSearch(phase: SearchPhase, results: TrackResult[]): void {
    this.store.searchPhase = phase;
    this.store.results = results;
  }

  private failPending(): void {
    for (const { reject } of this.pending.values()) reject(new Error('Lost the connection to the host.'));
  }

  private send(command: RemoteCommand): boolean {
    const sent = this.store.connected && this.socket?.send({ type: 'command', command }) === true;
    if (!sent && !toastStore.toasts.some((t) => t.testId === OFFLINE_TOAST_TEST_ID)) {
      toastStore.showError('Not connected to the host.', { testId: OFFLINE_TOAST_TEST_ID });
    }
    return sent;
  }

  private drag(key: DragKey, value: number, command: RemoteCommand): void {
    this.store.drafts.set(key, value);
    this.releasedDrags.delete(key);
    let send = this.dragSends.get(key);
    if (send == null) {
      send = new ThrottledSend(DRAG_SEND_INTERVAL_MS, (latest) => this.send(latest));
      this.dragSends.set(key, send);
    }
    send.push(command);
  }

  private setStatus(status: SocketStatus): void {
    this.store.status = status;
    if (status === 'open') return;
    this.store.drafts.clear();
    this.failPending();
  }

  private onFrame(frame: RelayFrame): void {
    switch (frame.type) {
      case 'hello':
        this.setHostConnected(frame.hostConnected);
        this.setHostState(frame.state);
        return;
      case 'state':
        this.setHostState(frame.state);
        return;
      case 'host':
        this.setHostConnected(frame.connected);
        return;
      case 'reply': {
        const reply = hostReplySchema.safeParse(frame.reply);
        if (reply.success) this.pending.get(reply.data.requestId)?.resolve(reply.data);
        return;
      }
    }
  }

  private setHostConnected(connected: boolean): void {
    this.store.hostConnected = connected;
    if (connected) return;
    // The sliders disable with the host gone, and a disabled input never reports the drag's end.
    this.store.drafts.clear();
    this.failPending();
  }

  private setHostState(raw: unknown): void {
    const parsed = hostStateSchema.safeParse(raw);
    if (!parsed.success) return;
    this.store.host = parsed.data;
    this.store.hostReceivedAtMs = Date.now();
    for (const key of this.releasedDrags) this.store.drafts.delete(key);
    this.releasedDrags.clear();
    // A track's slider unmounts with it, so a drag cut short by that never releases.
    const liveTracks = new Set(parsed.data.tracks.map((track) => trackDrag(track.id)));
    for (const key of Array.from(this.store.drafts.keys())) {
      if (key.startsWith('track:') && !liveTracks.has(key)) this.store.drafts.delete(key);
    }
  }
}

function isReply<K extends HostReply['kind']>(reply: HostReply, kind: K): reply is Extract<HostReply, { kind: K }> {
  return reply.kind === kind;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class ThrottledSend {
  private pending: RemoteCommand | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly intervalMs: number,
    private readonly sendNow: (command: RemoteCommand) => void,
  ) {}

  push(command: RemoteCommand): void {
    if (this.timer != null) {
      this.pending = command;
      return;
    }
    this.sendNow(command);
    this.timer = setTimeout(() => this.flush(), this.intervalMs);
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.pending;
    this.pending = undefined;
    if (pending != null) this.push(pending);
  }
}
