import type { Playlist } from 'src/net/playlists_client';
import type { PlaylistsApi } from 'src/playlists/playlists_presenter';
import { type HostReply, MAX_SEARCH_QUERY_CHARS, type PlaylistRequest, type RemoteCommand } from '../session_protocol';

type Request = (
  command: (requestId: number) => RemoteCommand,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<HostReply>;

const SOURCE_READ_TIMEOUT_MS = 120_000;

export function hostPlaylistsApi(request: Request): PlaylistsApi {
  const call = async (req: PlaylistRequest): Promise<HostReply> => {
    const readsSource = req.kind === 'import' || req.kind === 'sync';
    const reply = await request(
      (requestId) => ({ kind: 'playlistRequest', requestId, request: req }),
      readsSource ? { timeoutMs: SOURCE_READ_TIMEOUT_MS } : undefined,
    );
    if (reply.kind === 'playlistError') throw new Error(reply.message);
    return reply;
  };
  const playlist = async (req: PlaylistRequest): Promise<Playlist> => {
    const reply = await call(req);
    if (reply.kind !== 'playlist') throw new Error(`The host answered ${reply.kind}.`);
    return reply.playlist;
  };
  return {
    list: async () => {
      const reply = await call({ kind: 'list' });
      if (reply.kind !== 'playlists') throw new Error(`The host answered ${reply.kind}.`);
      return reply.playlists;
    },
    get: (id) => playlist({ kind: 'get', id }),
    create: (name) => playlist({ kind: 'create', name }),
    importUrl: (url) => playlist({ kind: 'import', url }),
    rename: (id, name) => playlist({ kind: 'rename', id, name }),
    delete: async (id) => {
      await call({ kind: 'delete', id });
    },
    sync: (id) => playlist({ kind: 'sync', id }),
    addTrack: (id, track) => playlist({ kind: 'addTrack', id, track }),
    removeEntry: (id, entryId) => playlist({ kind: 'removeEntry', id, entryId }),
    replaceTrack: (id, entryId, track) => playlist({ kind: 'replaceTrack', id, entryId, track }),
    moveEntry: (id, entryId, index) => playlist({ kind: 'moveEntry', id, entryId, index }),
    search: async (query, signal) => {
      const reply = await request(
        (requestId) => ({ kind: 'search', requestId, query: query.slice(0, MAX_SEARCH_QUERY_CHARS) }),
        { signal },
      );
      if (reply.kind === 'searchError') throw new Error(reply.message);
      if (reply.kind !== 'searchResults') throw new Error(`The host answered ${reply.kind}.`);
      return reply.results;
    },
  };
}
