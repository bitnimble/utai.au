"""Pydantic models for the music-source facade + its `/music/*` HTTP surface.

Wire fields are camelCase (durationSec, coverUrl, sourceUrl, ...), matching the
control-protocol convention where the field name IS the JSON key (no alias
layer). The frontend mirror lives in `frontend/src/net/music_source_client.ts`.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

# How a service is authenticated, which tells the settings dialog what input to
# render: anonymous (YouTube Music, no creds), credentials (email + password),
# token (a single pasted token, e.g. a Deezer ARL), oauth (Spotify's paste-a-code
# OAuth via librespot; see spotify_oauth.py), or interactive (a login the user
# finishes in OnTheSpot's own web UI, e.g. Tidal).
AuthKind = Literal["anonymous", "credentials", "token", "oauth", "interactive"]


class ServiceInfo(BaseModel):
    id: str
    label: str
    authKind: AuthKind
    configured: bool = False
    # Human label for the single-token services (e.g. "ARL" for Deezer) so the
    # dialog can name the input; None for anonymous / email+password services.
    tokenLabel: str | None = None
    # For a configured service, the OnTheSpot account uuid (first match), so the
    # settings UI can remove it. None when unconfigured.
    accountUuid: str | None = None


class MusicConfig(BaseModel):
    # Service ids in descending search priority (index 0 ranks highest in merged
    # results). Every connected (configured) service is searched; priority only
    # orders the merged results.
    priority: list[str] = Field(default_factory=list)
    # Also list plain YouTube search results (any upload, music or not) after
    # YouTube Music's own.
    includeYoutubeSearch: bool = False


class MusicState(BaseModel):
    """The persisted facade state (music_config.json): non-secret prefs only.
    Credentials live in OnTheSpot's own config, never here."""

    config: MusicConfig = Field(default_factory=MusicConfig)


class TrackResult(BaseModel):
    id: str
    service: str
    title: str
    # A display string (OnTheSpot returns a single `item_by` name, not a list).
    artists: str
    album: str | None = None
    durationSec: float | None = None
    coverUrl: str | None = None
    # The service URL OnTheSpot parses to enqueue the download.
    sourceUrl: str
    # `title` is an upload's own title and `artists` its uploader, not the
    # song's catalogue metadata ("Artist - Song (Official Video)" by a channel).
    uploaderTitled: bool = False


class SearchResponse(BaseModel):
    results: list[TrackResult]


class ServicesResponse(BaseModel):
    services: list[ServiceInfo]


class AddAccountRequest(BaseModel):
    service: str
    email: str | None = None
    password: str | None = None
    # A single opaque token (Deezer ARL, Apple Music media-user-token, ...).
    token: str | None = None


class AddAccountResult(BaseModel):
    status: Literal["added", "interactive_required", "error"]
    message: str | None = None
    # For interactive services, a URL the user must visit to finish login, when
    # OnTheSpot surfaces one.
    authUrl: str | None = None


class SpotifyOAuthStart(BaseModel):
    # Opaque handle tying the pasted code back to this login's PKCE verifier.
    sessionId: str
    # Spotify authorize URL to open; after approving, the user pastes the code
    # (or the redirect URL) back to /music/spotify/oauth/complete.
    authUrl: str


class PlaylistSource(BaseModel):
    service: Literal["spotify", "youtube"]
    id: str
    url: str


EntryStatus = Literal["ready", "matching", "unmatched"]


class PlaylistEntry(BaseModel):
    id: str
    # Set iff `status` is "ready".
    track: TrackResult | None = None
    # The source playlist's own track (its `id` keys sync); None for a song added here.
    origin: TrackResult | None = None
    status: EntryStatus = "ready"


class Playlist(BaseModel):
    id: str
    name: str
    source: PlaylistSource | None = None
    entries: list[PlaylistEntry] = Field(default_factory=list)
    # The source's track ids as of the last import / sync: one that's still there
    # but missing here was removed here, so a sync doesn't bring it back.
    syncedIds: list[str] = Field(default_factory=list)
    # Goes up with every change, so clients can tell which of two responses is newer.
    revision: int = 0


class PlaylistsFile(BaseModel):
    playlists: list[Playlist] = Field(default_factory=list)


class PlaylistSummary(BaseModel):
    id: str
    name: str
    source: PlaylistSource | None = None
    songCount: int
    revision: int


class PlaylistsResponse(BaseModel):
    playlists: list[PlaylistSummary]


class AudioRef(BaseModel):
    # Path relative to the frontend's apiBase (`<origin>/api`), e.g.
    # "music/songs/<song_id>/download"; the frontend GETs `${apiBase}/${path}`
    # to download the finished audio into a File.
    path: str
    filename: str
    contentType: str
