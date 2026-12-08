import { makeAutoObservable } from 'mobx';
import { BackendUnreachableError } from 'src/net/backend_fetch';
import type { TrackResult } from 'src/net/music_source_client';
import { toastStore } from 'src/ui/toasts/toasts';
import { SessionSocket, type SocketStatus } from '../session_client';
import {
  type HostReply,
  hostReplySchema,
  hostStateSchema,
  type RelayFrame,
  type RemoteCommand,
} from '../session_protocol';
import { type DragKey, type RemoteStore, type RemoteTab, trackDrag } from './remote_store';

const SEARCH_TIMEOUT_MS = 30_000;
const OFFLINE_TOAST_TEST_ID = 'remote-offline';
const DRAG_SEND_INTERVAL_MS = 150;

type PendingRequest = {
  resolve: (reply: HostReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class RemotePresenter {
  private socket: SessionSocket | undefined;
  private nextRequestId = 0;
  private searchRequestId = 0;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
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
      | 'searchRequestId'
      | 'searchTimer'
      | 'pending'
      | 'dragSends'
      | 'releasedDrags'
    >(this, {
      store: false,
      apiBase: false,
      socket: false,
      nextRequestId: false,
      searchRequestId: false,
      searchTimer: false,
      pending: false,
      dragSends: false,
      releasedDrags: false,
      request: false,
    });
  }

  /** Sends a command expecting a reply, and resolves with it. */
  request(
    command: (requestId: number) => RemoteCommand,
    { signal, timeoutMs = SEARCH_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<HostReply> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const requestId = ++this.nextRequestId;
    return new Promise((resolve, reject) => {
      // Not connected: `send` has already said so.
      if (!this.send(command(requestId))) return reject(new BackendUnreachableError());
      const onAbort = (): void => {
        settle();
        reject(signal?.reason);
      };
      const settle = (): void => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        settle();
        reject(new Error("The host didn't answer."));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (reply) => {
          settle();
          resolve(reply);
        },
        reject,
        timer,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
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
    clearTimeout(this.searchTimer);
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('The remote closed.'));
    }
    this.pending.clear();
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
    if (this.send({ kind: 'add', track })) {
      toastStore.showSuccess(`Added ${track.title} to the queue.`, { testId: 'remote-added' });
    }
  }

  setTab(tab: RemoteTab): void {
    // The Audio tab's sliders unmount with it, so a drag cut short by that never releases.
    for (const key of this.store.drafts.keys()) this.release(key);
    this.store.tab = tab;
  }

  addFromPlaylist(playlistId: string, entryIds: string[], label: string): void {
    if (this.send({ kind: 'addFromPlaylist', playlistId, entryIds })) {
      toastStore.showSuccess(`Added ${label} to the queue.`, { testId: 'remote-added' });
    }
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

  search(): void {
    const query = this.store.searchQuery.trim();
    if (query.length === 0) return;
    const requestId = ++this.nextRequestId;
    this.searchRequestId = requestId;
    if (!this.send({ kind: 'search', requestId, query })) return;
    this.store.searchPhase = { kind: 'searching' };
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.searchTimedOut(requestId), SEARCH_TIMEOUT_MS);
  }

  private searchTimedOut(requestId: number): void {
    if (requestId !== this.searchRequestId || this.store.searchPhase.kind !== 'searching') return;
    this.store.searchPhase = { kind: 'error', message: "The host didn't answer." };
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
    if (status !== 'open') this.store.drafts.clear();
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
        if (reply.success) this.onReply(reply.data);
        return;
      }
    }
  }

  private setHostConnected(connected: boolean): void {
    this.store.hostConnected = connected;
    // The sliders disable with the host gone, and a disabled input never reports the drag's end.
    if (!connected) this.store.drafts.clear();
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

  private onReply(reply: HostReply): void {
    const pending = this.pending.get(reply.requestId);
    if (pending != null) return pending.resolve(reply);
    if (reply.kind === 'searchResults' || reply.kind === 'searchError') this.onSearchReply(reply);
  }

  private onSearchReply(reply: Extract<HostReply, { kind: 'searchResults' | 'searchError' }>): void {
    if (reply.requestId !== this.searchRequestId) return;
    clearTimeout(this.searchTimer);
    if (reply.kind === 'searchError') {
      this.store.searchPhase = { kind: 'error', message: reply.message };
      return;
    }
    this.store.results = reply.results;
    this.store.searchPhase = reply.results.length === 0 ? { kind: 'no-results' } : { kind: 'results' };
  }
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
