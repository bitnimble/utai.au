import { beforeEach, describe, expect, test } from 'bun:test';
import { observable, runInAction } from 'mobx';
import type { TrackResult } from 'src/net/music_source_client';
import { type Playlist, type PlaylistEntry, type PlaylistSummary, summarize } from 'src/net/playlists_client';
import { toastStore } from 'src/ui/toasts/toasts';
import { type PlaylistsApi, PlaylistsPresenter } from '../playlists_presenter';
import { PlaylistsStore } from '../playlists_store';

const track = (id: string, title = id, artists = 'Band, Other'): TrackResult => ({
  id,
  service: 'spotify',
  title,
  artists,
  sourceUrl: `u-${id}`,
  uploaderTitled: false,
});

const readyEntry = (id: string): PlaylistEntry => ({ id: `e-${id}`, status: 'ready', track: track(id), origin: null });

const ROAD_TRIP: Playlist = {
  id: 'p1',
  name: 'Road Trip',
  source: { service: 'spotify', id: 'x', url: 'https://open.spotify.com/playlist/x' },
  entries: [
    readyEntry('a'),
    { id: 'e-b', status: 'unmatched', track: null, origin: track('b', 'Bravo') },
    readyEntry('c'),
  ],
  revision: 1,
};

const renamed = (name: string, revision: number): Playlist => ({ ...ROAD_TRIP, name, revision });

type Harness = {
  store: PlaylistsStore;
  presenter: PlaylistsPresenter;
  queued: TrackResult[][];
  calls: string[];
};

function setup(overrides: Partial<PlaylistsApi> = {}, changedElsewhere?: () => number | undefined): Harness {
  const store = new PlaylistsStore();
  const queued: TrackResult[][] = [];
  const calls: string[] = [];
  const unexpected = (): never => {
    throw new Error('unexpected call');
  };
  const api: PlaylistsApi = {
    list: async () => [summarize(ROAD_TRIP)],
    get: async () => ROAD_TRIP,
    create: unexpected,
    importUrl: unexpected,
    rename: unexpected,
    delete: unexpected,
    sync: unexpected,
    addTrack: unexpected,
    removeEntry: unexpected,
    moveEntry: unexpected,
    replaceTrack: async (id, entryId, picked) => {
      calls.push(`replace ${id} ${entryId} ${picked.id}`);
      return {
        ...ROAD_TRIP,
        revision: 2,
        entries: ROAD_TRIP.entries.map((e) =>
          e.id === entryId ? { id: e.id, status: 'ready', track: picked, origin: e.origin } : e,
        ),
      };
    },
    search: async (query) => {
      calls.push(`search ${query}`);
      return [track('found')];
    },
    ...overrides,
  };
  const presenter = new PlaylistsPresenter(
    store,
    api,
    (_playlist, entries) => queued.push(entries.map((e) => e.track)),
    changedElsewhere,
  );
  return { store, presenter, queued, calls };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

type HeldAnswer<T> = { resolve: (value: T) => void; reject: (err: Error) => void };

function heldCall<T>(): { call: () => Promise<T>; answers: Array<HeldAnswer<T>> } {
  const answers: Array<HeldAnswer<T>> = [];
  return { call: () => new Promise<T>((resolve, reject) => answers.push({ resolve, reject })), answers };
}

beforeEach(() => {
  runInAction(() => {
    toastStore.toasts = [];
  });
});

describe('PlaylistsPresenter', () => {
  test('queueing a whole playlist skips the songs with nothing to play', async () => {
    const { presenter, queued } = setup();
    presenter.open('p1');
    await flush();
    presenter.queueAll();
    expect(queued).toEqual([[track('a'), track('c')]]);
    expect(toastStore.toasts).toEqual([]);
  });

  test('queueing a whole playlist says how many songs are still being matched', async () => {
    const matching: PlaylistEntry = { id: 'e-d', status: 'matching', track: null, origin: track('d') };
    const { presenter, queued } = setup({ get: async () => ({ ...ROAD_TRIP, entries: [readyEntry('a'), matching] }) });
    presenter.open('p1');
    await flush();
    presenter.queueAll();
    presenter.queueAll();
    expect(queued).toEqual([[track('a')], [track('a')]]);
    expect(toastStore.toasts.map((t) => t.message)).toEqual(['Left out 1 song still being matched.']);
  });

  test('a playlist changed elsewhere shows when open, and its count updates in the list', async () => {
    const { store, presenter } = setup();
    await presenter.load();
    presenter.open('p1');
    await flush();
    presenter.adopt({ ...renamed('Renamed', 2), entries: [readyEntry('a')] });
    expect(store.openPlaylist?.name).toBe('Renamed');
    expect(store.summaries.map((p) => [p.name, p.songCount])).toEqual([['Renamed', 1]]);
    presenter.forget('p1');
    expect(store.openId).toBeUndefined();
    expect(store.summaries).toEqual([]);
  });

  test('an answer older than what is showing changes nothing, whichever was asked for first', async () => {
    const get = heldCall<Playlist>();
    const sync = heldCall<Playlist>();
    const { store, presenter } = setup({ get: get.call, sync: sync.call });
    presenter.open('p1');
    get.answers[0].resolve(ROAD_TRIP);
    await flush();

    const syncing = presenter.sync();
    presenter.open('p1');
    get.answers[1].resolve(ROAD_TRIP);
    await flush();
    sync.answers[0].resolve(renamed('Synced', 3));
    await syncing;
    expect(store.openPlaylist?.name).toBe('Synced');

    presenter.adopt(renamed('Stale', 2));
    expect(store.openPlaylist?.name).toBe('Synced');
    expect(store.summaries.map((p) => p.name)).toEqual(['Synced']);
  });

  test('a list read while a playlist changed is read again', async () => {
    const list = heldCall<PlaylistSummary[]>();
    const { store, presenter } = setup({ list: list.call });
    const loading = presenter.load();
    presenter.adopt(renamed('Added meanwhile', 2));
    list.answers[0].resolve([]);
    await flush();
    expect(list.answers).toHaveLength(2);
    list.answers[1].resolve([summarize(renamed('Added meanwhile', 2))]);
    await loading;
    expect(store.summaries.map((p) => p.name)).toEqual(['Added meanwhile']);
  });

  test('a change made elsewhere reloads the list and the open playlist, once playlists were loaded', async () => {
    const elsewhere = observable.box<number | undefined>(1);
    const change = (value: number | undefined): void => runInAction(() => elsewhere.set(value));
    let current = ROAD_TRIP;
    let lists = 0;
    const { store, presenter } = setup(
      {
        list: async () => {
          lists++;
          return [summarize(current)];
        },
        get: async () => current,
      },
      () => elsewhere.get(),
    );
    presenter.init();
    change(2);
    expect(lists).toBe(0);

    await presenter.load();
    presenter.open('p1');
    await flush();
    current = renamed('Renamed', 2);
    change(3);
    await flush();
    expect(store.openPlaylist?.name).toBe('Renamed');

    change(undefined);
    expect(lists).toBe(2);
    presenter.dispose();
  });

  test('a playlist that will not open goes back to the list and says why', async () => {
    const { store, presenter } = setup({ get: () => Promise.reject(new Error('gone')) });
    presenter.open('p1');
    await flush();
    expect(store.openId).toBeUndefined();
    expect(toastStore.toasts.map((t) => t.message)).toEqual(['Could not open the playlist: gone']);
  });

  test('changing a song searches for it by its first artist and title, and the pick replaces it', async () => {
    const { store, presenter, calls } = setup();
    presenter.open('p1');
    await flush();
    presenter.startPick({ kind: 'replace', entryId: 'e-b' });
    await Promise.resolve();
    expect(store.picker?.query).toBe('Band Bravo');

    await presenter.pick(track('found'));

    expect(calls).toEqual(['search Band Bravo', 'replace p1 e-b found']);
    expect(store.picker).toBeUndefined();
    expect(store.openPlaylist?.entries[1]).toEqual({
      id: 'e-b',
      status: 'ready',
      track: track('found'),
      origin: track('b', 'Bravo'),
    });
  });

  test('a second pick while the first is saving adds nothing, and a failed one can be retried', async () => {
    const addTrack = heldCall<Playlist>();
    const { store, presenter } = setup({ addTrack: addTrack.call });
    presenter.open('p1');
    await flush();
    presenter.startPick({ kind: 'add' });
    const first = presenter.pick(track('x'));
    await presenter.pick(track('x'));
    expect(addTrack.answers).toHaveLength(1);

    addTrack.answers[0].reject(new Error('nope'));
    await first;
    expect(store.picker?.saving).toBe(false);
    void presenter.pick(track('x'));
    expect(addTrack.answers).toHaveLength(2);
  });
});
