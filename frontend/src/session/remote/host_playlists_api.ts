import type { Playlist } from 'src/net/playlists_client';
import type { PlaylistsApi } from 'src/playlists/playlists_presenter';
import type { PlaylistRequest } from '../session_protocol';
import type { RemotePresenter } from './remote_presenter';

const SOURCE_READ_TIMEOUT_MS = 120_000;

export function hostPlaylistsApi(remote: Pick<RemotePresenter, 'request' | 'searchHost'>): PlaylistsApi {
  const playlist = async (request: PlaylistRequest, timeoutMs?: number): Promise<Playlist> => {
    const reply = await remote.request(
      'playlist',
      (requestId) => ({ kind: 'playlistRequest', requestId, request }),
      { timeoutMs },
    );
    return reply.playlist;
  };
  return {
    list: async () => {
      const reply = await remote.request('playlists', (requestId) => ({
        kind: 'playlistRequest',
        requestId,
        request: { kind: 'list' },
      }));
      return reply.playlists;
    },
    get: (id) => playlist({ kind: 'get', id }),
    create: (name) => playlist({ kind: 'create', name }),
    importUrl: (url) => playlist({ kind: 'import', url }, SOURCE_READ_TIMEOUT_MS),
    rename: (id, name) => playlist({ kind: 'rename', id, name }),
    delete: async (id) => {
      await remote.request('playlistDeleted', (requestId) => ({
        kind: 'playlistRequest',
        requestId,
        request: { kind: 'delete', id },
      }));
    },
    sync: (id) => playlist({ kind: 'sync', id }, SOURCE_READ_TIMEOUT_MS),
    addTrack: (id, track) => playlist({ kind: 'addTrack', id, track }),
    removeEntry: (id, entryId) => playlist({ kind: 'removeEntry', id, entryId }),
    replaceTrack: (id, entryId, track) => playlist({ kind: 'replaceTrack', id, entryId, track }),
    moveEntry: (id, entryId, index) => playlist({ kind: 'moveEntry', id, entryId, index }),
    search: (query, signal) => remote.searchHost(query, signal),
  };
}
