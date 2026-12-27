import { MAX_SEARCH_QUERY_CHARS } from 'src/net/music_source_client';
import { MAX_PLAYLIST_NAME_CHARS, MAX_PLAYLIST_URL_CHARS } from 'src/net/playlists_client';
import { z } from 'zod';

export const MAX_REMOTE_QUEUE_LENGTH = 100;

const idSchema = z.string().max(100);

const trackResultSchema = z.object({
  id: z.string(),
  service: z.string(),
  title: z.string(),
  artists: z.string(),
  album: z.string().nullish(),
  durationSec: z.number().nullish(),
  coverUrl: z.string().nullish(),
  sourceUrl: z.string(),
  uploaderTitled: z.boolean(),
});

const playlistSourceSchema = z.object({ service: z.enum(['spotify', 'youtube']), id: z.string(), url: z.string() });

const playlistSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  source: playlistSourceSchema.nullable(),
  songCount: z.number(),
  revision: z.number(),
});

const playlistSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: playlistSourceSchema.nullable(),
  entries: z.array(
    z.discriminatedUnion('status', [
      z.object({ id: z.string(), status: z.literal('ready'), track: trackResultSchema, origin: trackResultSchema.nullable() }),
      z.object({ id: z.string(), status: z.enum(['matching', 'unmatched']), track: z.null(), origin: trackResultSchema }),
    ]),
  ),
  revision: z.number(),
});

const playlistRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list') }),
  z.object({ kind: z.literal('get'), id: idSchema }),
  z.object({ kind: z.literal('create'), name: z.string().max(MAX_PLAYLIST_NAME_CHARS) }),
  z.object({ kind: z.literal('import'), url: z.string().max(MAX_PLAYLIST_URL_CHARS) }),
  z.object({ kind: z.literal('rename'), id: idSchema, name: z.string().max(MAX_PLAYLIST_NAME_CHARS) }),
  z.object({ kind: z.literal('delete'), id: idSchema }),
  z.object({ kind: z.literal('sync'), id: idSchema }),
  z.object({ kind: z.literal('addTrack'), id: idSchema, track: trackResultSchema }),
  z.object({ kind: z.literal('removeEntry'), id: idSchema, entryId: idSchema }),
  z.object({ kind: z.literal('replaceTrack'), id: idSchema, entryId: idSchema, track: trackResultSchema }),
  z.object({ kind: z.literal('moveEntry'), id: idSchema, entryId: idSchema, index: z.number().int() }),
]);
export type PlaylistRequest = z.infer<typeof playlistRequestSchema>;

const remoteQueueStatusSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('waiting') }),
  z.object({ kind: z.literal('downloading'), frac: z.number() }),
  z.object({ kind: z.literal('loadingModels') }),
  z.object({ kind: z.literal('separating') }),
  z.object({ kind: z.literal('aligning') }),
  z.object({ kind: z.literal('downloadingVideo') }),
  z.object({ kind: z.literal('ready') }),
  z.object({ kind: z.literal('paused'), message: z.string(), retryAtMs: z.number() }),
  z.object({ kind: z.literal('failed'), message: z.string() }),
]);
export type RemoteQueueStatus = z.infer<typeof remoteQueueStatusSchema>;

const remoteQueueItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  artist: z.string(),
  status: remoteQueueStatusSchema,
  /** Streaming items only: lets a reloaded host re-queue them. */
  track: trackResultSchema.optional(),
});
export type RemoteQueueItem = z.infer<typeof remoteQueueItemSchema>;

const remotePlayedSongSchema = z.object({
  title: z.string(),
  artist: z.string(),
  /** Streaming songs only: what a remote re-adds, and a reloaded host restores. */
  track: trackResultSchema.optional(),
});
export type RemotePlayedSong = z.infer<typeof remotePlayedSongSchema>;

export const hostStateSchema = z.object({
  nowPlaying: z
    .object({
      title: z.string(),
      artist: z.string(),
      albumArtUrl: z.string().optional(),
      durationSec: z.number(),
    })
    .nullable(),
  playback: z.enum(['idle', 'playing', 'paused']),
  positionSec: z.number(),
  speed: z.number().default(1),
  outputVolume: z.number(),
  /** The current song's audio tracks, as the host's mixer shows them. */
  tracks: z
    .array(z.object({ id: z.string(), label: z.string(), volume: z.number(), muted: z.boolean() }))
    .default([]),
  surroundReverb: z.boolean().default(false),
  queue: z.array(remoteQueueItemSchema),
  history: z.array(remotePlayedSongSchema).default([]),
  waitingForId: z.string().optional(),
  canSkip: z.boolean(),
  /** Changes whenever a playlist does. */
  playlistsRevision: z.number().default(0),
});
export type HostState = z.infer<typeof hostStateSchema>;

export const remoteCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('play') }),
  z.object({ kind: z.literal('pause') }),
  z.object({ kind: z.literal('seek'), sec: z.number() }),
  z.object({ kind: z.literal('skip') }),
  z.object({ kind: z.literal('setVolume'), volume: z.number() }),
  z.object({ kind: z.literal('setTrackVolume'), id: z.string(), volume: z.number() }),
  z.object({ kind: z.literal('setTrackMuted'), id: z.string(), muted: z.boolean() }),
  z.object({ kind: z.literal('setSpeed'), speed: z.number() }),
  z.object({ kind: z.literal('setSurroundReverb'), on: z.boolean() }),
  z.object({ kind: z.literal('add'), track: trackResultSchema }),
  z.object({ kind: z.literal('remove'), id: z.string() }),
  z.object({ kind: z.literal('move'), id: z.string(), toIndex: z.number().int() }),
  z.object({ kind: z.literal('playNext'), id: z.string() }),
  z.object({ kind: z.literal('search'), requestId: z.number(), query: z.string().max(MAX_SEARCH_QUERY_CHARS) }),
  z.object({ kind: z.literal('playlistRequest'), requestId: z.number(), request: playlistRequestSchema }),
  /** Queues these songs of the host's playlist, in its order. */
  z.object({
    kind: z.literal('addFromPlaylist'),
    requestId: z.number(),
    playlistId: idSchema,
    entryIds: z.array(idSchema),
  }),
]);
export type RemoteCommand = z.infer<typeof remoteCommandSchema>;

/** What's left to go by in a command `remoteCommandSchema` refuses. */
export const answerableCommandSchema = z.object({ requestId: z.number() });

export const hostReplySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('error'), requestId: z.number(), message: z.string() }),
  z.object({ kind: z.literal('searchResults'), requestId: z.number(), results: z.array(trackResultSchema) }),
  z.object({ kind: z.literal('playlists'), requestId: z.number(), playlists: z.array(playlistSummarySchema) }),
  z.object({ kind: z.literal('playlist'), requestId: z.number(), playlist: playlistSchema }),
  z.object({ kind: z.literal('playlistDeleted'), requestId: z.number() }),
  /** How many of the songs asked for went into the queue. */
  z.object({ kind: z.literal('queued'), requestId: z.number(), count: z.number() }),
]);
export type HostReply = z.infer<typeof hostReplySchema>;

export const relayFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    clientId: z.string(),
    hostConnected: z.boolean(),
    state: z.unknown(),
  }),
  z.object({ type: z.literal('state'), state: z.unknown() }),
  z.object({ type: z.literal('host'), connected: z.boolean() }),
  z.object({ type: z.literal('command'), from: z.string(), command: z.unknown() }),
  z.object({ type: z.literal('reply'), reply: z.unknown() }),
  z.object({ type: z.literal('replaced') }),
]);
export type RelayFrame = z.infer<typeof relayFrameSchema>;

export const CLOSE_NO_SESSION = 4404;
export const CLOSE_BAD_TOKEN = 4403;
export const CLOSE_REPLACED = 4000;
