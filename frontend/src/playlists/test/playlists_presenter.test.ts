import { describe, expect, test } from 'bun:test';
import type { TrackResult } from 'src/net/music_source_client';
import { type Playlist, type PlaylistEntry, summarize } from 'src/net/playlists_client';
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
  source: null,
  entries: [
    readyEntry('a'),
    { id: 'e-b', status: 'unmatched', track: null, origin: track('b', 'Bravo') },
    readyEntry('c'),
  ],
};

function setup(): {
  store: PlaylistsStore;
  presenter: PlaylistsPresenter;
  queued: TrackResult[][];
  calls: string[];
} {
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
        entries: ROAD_TRIP.entries.map((e) =>
          e.id === entryId ? { id: e.id, status: 'ready', track: picked, origin: e.origin } : e,
        ),
      };
    },
    search: async (query) => {
      calls.push(`search ${query}`);
      return [track('found')];
    },
  };
  const presenter = new PlaylistsPresenter(store, api, (_playlist, entries) =>
    queued.push(entries.map((e) => e.track)),
  );
  return { store, presenter, queued, calls };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('PlaylistsPresenter', () => {
  test('queueing a whole playlist skips the songs with nothing to play', async () => {
    const { presenter, queued } = setup();
    presenter.open('p1');
    await flush();
    presenter.queueAll();
    expect(queued).toEqual([[track('a'), track('c')]]);
  });

  test('a playlist changed elsewhere shows when open, and its count updates in the list', async () => {
    const { store, presenter } = setup();
    await presenter.load();
    presenter.open('p1');
    await flush();
    presenter.adopt({ ...ROAD_TRIP, name: 'Renamed', entries: [readyEntry('a')] });
    expect(store.openPlaylist?.name).toBe('Renamed');
    expect(store.summaries).toEqual([{ id: 'p1', name: 'Renamed', source: null, songCount: 1 }]);
    presenter.forget('p1');
    expect(store.openId).toBeUndefined();
    expect(store.summaries).toEqual([]);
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
});
