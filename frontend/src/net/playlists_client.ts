import { backendFetch, errorDetail, okJson } from 'src/net/backend_fetch';
import { isPresent, musicUrl, parseTrack, type TrackResult } from 'src/net/music_source_client';

export type PlaylistSource = { service: 'spotify' | 'youtube'; id: string; url: string };

/** `origin` is the source playlist's own track, for an imported song. */
export type PlaylistEntry =
  | { id: string; status: 'ready'; track: TrackResult; origin: TrackResult | null }
  | { id: string; status: 'matching' | 'unmatched'; track: null; origin: TrackResult };

export type ReadyEntry = Extract<PlaylistEntry, { status: 'ready' }>;

export type Playlist = {
  id: string;
  name: string;
  source: PlaylistSource | null;
  entries: PlaylistEntry[];
  /** Goes up with every change. */
  revision: number;
};

export type PlaylistSummary = Omit<Playlist, 'entries'> & { songCount: number };

export const MAX_PLAYLIST_NAME_CHARS = 200;
export const MAX_PLAYLIST_URL_CHARS = 2000;

export function readyEntries(playlist: Playlist): ReadyEntry[] {
  return playlist.entries.filter((e): e is ReadyEntry => e.status === 'ready');
}

/** What an entry is listed as: the source's own song where there is one, whatever it's matched to. */
export function entrySong(entry: PlaylistEntry): TrackResult {
  return entry.status === 'ready' ? (entry.origin ?? entry.track) : entry.origin;
}

export function summarize({ entries, ...playlist }: Playlist): PlaylistSummary {
  return { ...playlist, songCount: entries.length };
}

export async function listPlaylists(): Promise<PlaylistSummary[]> {
  const body = await okJson(await backendFetch(musicUrl('playlists')), 'playlists');
  const playlists = (body as { playlists?: unknown })?.playlists;
  return Array.isArray(playlists) ? playlists.map(parseSummary).filter(isPresent) : [];
}

export async function getPlaylist(id: string): Promise<Playlist> {
  return playlistFrom(await backendFetch(playlistUrl(id)));
}

export async function createPlaylist(name: string): Promise<Playlist> {
  return playlistFrom(await send(musicUrl('playlists'), 'POST', { name }));
}

export async function importPlaylist(url: string): Promise<Playlist> {
  return playlistFrom(await send(musicUrl('playlists/import'), 'POST', { url }));
}

export async function renamePlaylist(id: string, name: string): Promise<Playlist> {
  return playlistFrom(await send(playlistUrl(id), 'PATCH', { name }));
}

export async function deletePlaylist(id: string): Promise<void> {
  const res = await backendFetch(playlistUrl(id), { method: 'DELETE' });
  if (!res.ok) throw new Error(await errorDetail(res, 'delete playlist'));
}

export async function syncPlaylist(id: string): Promise<Playlist> {
  return playlistFrom(await send(playlistUrl(id, 'sync'), 'POST'));
}

export async function addPlaylistTrack(id: string, track: TrackResult): Promise<Playlist> {
  return playlistFrom(await send(playlistUrl(id, 'entries'), 'POST', { track }));
}

export async function removePlaylistEntry(id: string, entryId: string): Promise<Playlist> {
  return playlistFrom(await send(entryUrl(id, entryId), 'DELETE'));
}

export async function replacePlaylistTrack(id: string, entryId: string, track: TrackResult): Promise<Playlist> {
  return playlistFrom(await send(entryUrl(id, entryId, 'track'), 'PUT', { track }));
}

export async function movePlaylistEntry(id: string, entryId: string, index: number): Promise<Playlist> {
  return playlistFrom(await send(entryUrl(id, entryId, 'move'), 'POST', { index }));
}

function playlistUrl(id: string, ...rest: string[]): string {
  return musicUrl(['playlists', encodeURIComponent(id), ...rest].join('/'));
}

function entryUrl(id: string, entryId: string, ...rest: string[]): string {
  return playlistUrl(id, 'entries', encodeURIComponent(entryId), ...rest);
}

function send(url: string, method: string, body?: unknown): Promise<Response> {
  return backendFetch(url, {
    method,
    headers: body == null ? undefined : { 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
}

async function playlistFrom(res: Response): Promise<Playlist> {
  const playlist = parsePlaylist(await okJson(res, 'playlist'));
  if (playlist == null) throw new Error('Malformed playlist response');
  return playlist;
}

function parseSummary(raw: unknown): PlaylistSummary | undefined {
  if (raw == null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.name !== 'string') return undefined;
  return {
    id: r.id,
    name: r.name,
    source: parseSource(r.source),
    songCount: typeof r.songCount === 'number' ? r.songCount : 0,
    revision: typeof r.revision === 'number' ? r.revision : 0,
  };
}

function parsePlaylist(raw: unknown): Playlist | undefined {
  if (raw == null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.name !== 'string') return undefined;
  return {
    id: r.id,
    name: r.name,
    source: parseSource(r.source),
    entries: Array.isArray(r.entries) ? r.entries.map(parseEntry).filter(isPresent) : [],
    revision: typeof r.revision === 'number' ? r.revision : 0,
  };
}

function parseSource(raw: unknown): PlaylistSource | null {
  if (raw == null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if ((r.service !== 'spotify' && r.service !== 'youtube') || typeof r.id !== 'string' || typeof r.url !== 'string') {
    return null;
  }
  return { service: r.service, id: r.id, url: r.url };
}

function parseEntry(raw: unknown): PlaylistEntry | undefined {
  if (raw == null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return undefined;
  const track = parseTrack(r.track);
  const origin = parseTrack(r.origin);
  if (r.status === 'ready' && track != null) return { id: r.id, status: 'ready', track, origin: origin ?? null };
  if ((r.status === 'matching' || r.status === 'unmatched') && origin != null) {
    return { id: r.id, status: r.status, track: null, origin };
  }
  return undefined;
}
