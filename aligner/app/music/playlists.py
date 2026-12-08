"""Our own playlists: songs from any service, persisted to one JSON file.

Spotify and YouTube playlists are imported as copies that stay editable here; a
sync pulls in the source's changes without undoing local ones. A song whose
service has no usable account here is matched to a search result in the
background.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any, Protocol

import httpx

from .models import Playlist, PlaylistEntry, PlaylistsFile, PlaylistSource, TrackResult
from .youtube_music import matched_count, tokens

log = logging.getLogger(__name__)

_MATCH_DURATION_TOLERANCE_SEC = 10.0
_SPOTIFY_PLAYLIST = re.compile(r"(?:open\.spotify\.com/(?:[\w-]+/)?playlist/|spotify:playlist:)([A-Za-z0-9]{22})")
_YOUTUBE_PLAYLIST = re.compile(r"(?:youtube\.com|youtu\.be)/.*[?&]list=([\w-]+)")
_NEXT_DATA = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', re.S)
_TITLE_DECORATION = re.compile(r"\s*(?:[(\[].*?[)\]]|\s-\s.*)")


class PlaylistNotFound(KeyError):
    pass


class PlaylistImportError(ValueError):
    pass


class PlaylistSourceUnavailable(RuntimeError):
    pass


@dataclass(frozen=True)
class SourcePlaylist:
    name: str
    tracks: list[TrackResult]


class SourceReader(Protocol):
    async def read(self, source: PlaylistSource) -> SourcePlaylist: ...


class YoutubePlaylists(Protocol):
    async def playlist(self, playlist_id: str) -> tuple[str, list[TrackResult]]: ...


class WebSourceReader:
    def __init__(self, youtube: YoutubePlaylists) -> None:
        self._youtube = youtube

    async def read(self, source: PlaylistSource) -> SourcePlaylist:
        if source.service == "youtube":
            name, tracks = await self._youtube.playlist(source.id)
            return SourcePlaylist(name, tracks)
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
            resp = await client.get(
                f"https://open.spotify.com/embed/playlist/{source.id}",
                headers={"User-Agent": "Mozilla/5.0"},
            )
        if resp.status_code == 404:
            raise PlaylistImportError("That Spotify playlist doesn't exist or isn't public.")
        resp.raise_for_status()
        return spotify_embed_playlist(resp.text)


def parse_source_url(url: str) -> PlaylistSource | None:
    url = url.strip()
    if m := _SPOTIFY_PLAYLIST.search(url):
        return PlaylistSource(service="spotify", id=m.group(1), url=f"https://open.spotify.com/playlist/{m.group(1)}")
    if m := _YOUTUBE_PLAYLIST.search(url):
        return PlaylistSource(service="youtube", id=m.group(1), url=f"https://www.youtube.com/playlist?list={m.group(1)}")
    return None


def spotify_embed_playlist(html: str) -> SourcePlaylist:
    """The playlist in Spotify's embed page. The embed lists at most its first 100 tracks."""
    m = _NEXT_DATA.search(html)
    if m is None:
        raise PlaylistImportError("Spotify's playlist page didn't have the playlist in it.")
    try:
        entity = json.loads(m.group(1))["props"]["pageProps"]["state"]["data"]["entity"]
    except (ValueError, KeyError, TypeError) as exc:
        raise PlaylistImportError("Spotify's playlist page didn't have the playlist in it.") from exc
    tracks = [t for row in entity.get("trackList") or [] if (t := _spotify_track(row)) is not None]
    return SourcePlaylist(str(entity.get("name") or "Spotify playlist"), tracks)


def _spotify_track(row: Any) -> TrackResult | None:
    if not isinstance(row, dict) or row.get("entityType") != "track":
        return None
    uri, title = row.get("uri"), row.get("title")
    if not isinstance(uri, str) or not uri.startswith("spotify:track:") or not isinstance(title, str):
        return None
    track_id = uri.removeprefix("spotify:track:")
    duration = row.get("duration")
    return TrackResult(
        id=track_id,
        service="spotify",
        title=title,
        artists=", ".join(a.strip() for a in str(row.get("subtitle") or "").split(",") if a.strip()),
        durationSec=duration / 1000.0 if isinstance(duration, int | float) and duration > 0 else None,
        sourceUrl=f"https://open.spotify.com/track/{track_id}",
    )


def merge_sync(
    entries: list[PlaylistEntry],
    synced_ids: list[str],
    source_tracks: list[TrackResult],
    new_entry: Callable[[TrackResult], PlaylistEntry],
) -> list[PlaylistEntry]:
    """`entries` brought up to date with the source: songs gone from it are
    dropped, songs new to it since `synced_ids` are added after the song they
    follow there, and songs added here are kept. One removed here stays removed."""
    source_ids = [t.id for t in source_tracks]
    in_source = set(source_ids)
    previously = set(synced_ids)
    merged = [e for e in entries if e.origin is None or e.origin.id in in_source]
    present = {e.origin.id for e in merged if e.origin is not None}
    for i, track in enumerate(source_tracks):
        if track.id in present or track.id in previously:
            continue
        merged.insert(_after_preceding(merged, source_ids[:i]), new_entry(track))
        present.add(track.id)
    return merged


def _after_preceding(entries: list[PlaylistEntry], preceding_ids: list[str]) -> int:
    position = {e.origin.id: i for i, e in enumerate(entries) if e.origin is not None}
    for source_id in reversed(preceding_ids):
        if source_id in position:
            return position[source_id] + 1
    return 0


def best_match(candidates: list[TrackResult], wanted: TrackResult) -> TrackResult | None:
    """The first candidate naming every word of `wanted`'s title and one of its
    artists, preferring one of about the same length."""
    title_words = tokens(_main_title(wanted.title))
    if not title_words:
        return None
    artist_words = tokens(wanted.artists)

    def names_it(candidate: TrackResult) -> bool:
        words = tokens(f"{candidate.title} {candidate.artists}")
        return matched_count(title_words, words) == len(title_words) and (
            not artist_words or matched_count(artist_words, words) > 0
        )

    fitting = [c for c in candidates if names_it(c)]
    if wanted.durationSec is not None:
        for c in fitting:
            if c.durationSec is not None and abs(c.durationSec - wanted.durationSec) <= _MATCH_DURATION_TOLERANCE_SEC:
                return c
    return fitting[0] if fitting else None


def match_query(track: TrackResult) -> str:
    first_artist = track.artists.split(",")[0].strip()
    return f"{first_artist} {_main_title(track.title)}".strip()


def _main_title(title: str) -> str:
    return _TITLE_DECORATION.sub("", title).strip() or title


class Playlists:
    def __init__(
        self,
        path: Path,
        reader: SourceReader,
        search: Callable[[str], Awaitable[list[TrackResult]]],
        usable_services: Callable[[], set[str]],
    ) -> None:
        self._path = path
        self._reader = reader
        self._search = search
        self._usable_services = usable_services
        self._lock = asyncio.Lock()
        self._playlists = self._load()
        self._matchers: dict[str, asyncio.Task[None]] = {}

    def all(self) -> list[Playlist]:
        for playlist in self._playlists:
            self._resume_matching(playlist)
        return self._playlists

    def get(self, playlist_id: str) -> Playlist:
        playlist = self._find(playlist_id)
        self._resume_matching(playlist)
        return playlist

    async def create(self, name: str) -> Playlist:
        playlist = Playlist(id=uuid.uuid4().hex, name=name.strip() or "New playlist")
        async with self._lock:
            self._playlists.append(playlist)
            self._save()
        return playlist

    async def import_url(self, url: str) -> Playlist:
        source = parse_source_url(url)
        if source is None:
            raise PlaylistImportError("That isn't a Spotify or YouTube playlist link.")
        fetched = await self._read(source)
        playlist = Playlist(id=uuid.uuid4().hex, name=fetched.name, source=source)
        self._apply_source(playlist, fetched.tracks)
        async with self._lock:
            self._playlists.append(playlist)
            self._save()
        self._resume_matching(playlist)
        return playlist

    async def sync(self, playlist_id: str) -> Playlist:
        source = self._find(playlist_id).source
        if source is None:
            raise PlaylistImportError("This playlist wasn't imported, so there's nothing to sync with.")
        fetched = await self._read(source)
        playlist = await self._edit(playlist_id, lambda p: self._apply_source(p, fetched.tracks))
        self._resume_matching(playlist)
        return playlist

    async def rename(self, playlist_id: str, name: str) -> Playlist:
        def rename(p: Playlist) -> None:
            p.name = name.strip() or p.name

        return await self._edit(playlist_id, rename)

    async def delete(self, playlist_id: str) -> None:
        async with self._lock:
            self._playlists = [p for p in self._playlists if p.id != playlist_id]
            self._save()
        matcher = self._matchers.pop(playlist_id, None)
        if matcher is not None:
            matcher.cancel()

    async def add_track(self, playlist_id: str, track: TrackResult) -> Playlist:
        return await self._edit(
            playlist_id, lambda p: p.entries.append(PlaylistEntry(id=uuid.uuid4().hex, track=track))
        )

    async def remove_entry(self, playlist_id: str, entry_id: str) -> Playlist:
        def remove(p: Playlist) -> None:
            p.entries = [e for e in p.entries if e.id != entry_id]

        return await self._edit(playlist_id, remove)

    async def move_entry(self, playlist_id: str, entry_id: str, to_index: int) -> Playlist:
        def move(p: Playlist) -> None:
            entry = _entry(p, entry_id)
            p.entries.remove(entry)
            p.entries.insert(max(0, min(to_index, len(p.entries))), entry)

        return await self._edit(playlist_id, move)

    async def replace_track(self, playlist_id: str, entry_id: str, track: TrackResult) -> Playlist:
        def replace(p: Playlist) -> None:
            entry = _entry(p, entry_id)
            entry.track = track
            entry.status = "ready"

        return await self._edit(playlist_id, replace)

    async def aclose(self) -> None:
        for matcher in self._matchers.values():
            matcher.cancel()
        self._matchers.clear()

    async def _read(self, source: PlaylistSource) -> SourcePlaylist:
        try:
            return await self._reader.read(source)
        except PlaylistImportError:
            raise
        except Exception as exc:  # noqa: BLE001 - any fetch / parse failure is the source being unreadable
            log.warning("reading playlist %s failed: %s", source.url, exc)
            raise PlaylistSourceUnavailable(f"Couldn't read that playlist: {exc}") from exc

    def _apply_source(self, playlist: Playlist, tracks: list[TrackResult]) -> None:
        unique = list({t.id: t for t in tracks}.values())
        usable = self._usable_services()

        def new_entry(origin: TrackResult) -> PlaylistEntry:
            if origin.service in usable:
                return PlaylistEntry(id=uuid.uuid4().hex, track=origin, origin=origin)
            return PlaylistEntry(id=uuid.uuid4().hex, origin=origin, status="matching")

        playlist.entries = merge_sync(playlist.entries, playlist.syncedIds, unique, new_entry)
        playlist.syncedIds = [t.id for t in unique]

    def _resume_matching(self, playlist: Playlist) -> None:
        if playlist.id in self._matchers or not any(e.status == "matching" for e in playlist.entries):
            return
        task = asyncio.get_running_loop().create_task(self._match_all(playlist.id))
        self._matchers[playlist.id] = task

        def forget(done: asyncio.Task[None]) -> None:
            if self._matchers.get(playlist.id) is done:
                del self._matchers[playlist.id]

        task.add_done_callback(forget)

    async def _match_all(self, playlist_id: str) -> None:
        while True:
            try:
                playlist = self._find(playlist_id)
            except PlaylistNotFound:
                return
            pending = next((e for e in playlist.entries if e.status == "matching" and e.origin is not None), None)
            if pending is None or pending.origin is None:
                return
            entry_id, wanted = pending.id, pending.origin
            try:
                match = best_match(await self._search(match_query(wanted)), wanted)
            except Exception as exc:  # noqa: BLE001 - the next read of this playlist retries it
                log.warning("matching %r failed: %s", wanted.title, exc)
                return
            try:
                await self._edit(playlist_id, partial(_settle_match, entry_id=entry_id, match=match))
            except PlaylistNotFound:
                return
            except OSError:
                log.warning("could not save playlist %s", playlist_id, exc_info=True)
                return

    async def _edit(self, playlist_id: str, change: Callable[[Playlist], None]) -> Playlist:
        async with self._lock:
            playlist = self._find(playlist_id)
            change(playlist)
            self._save()
        return playlist

    def _find(self, playlist_id: str) -> Playlist:
        for playlist in self._playlists:
            if playlist.id == playlist_id:
                return playlist
        raise PlaylistNotFound(playlist_id)

    def _load(self) -> list[Playlist]:
        try:
            raw = self._path.read_text(encoding="utf-8")
        except OSError:
            return []
        try:
            return PlaylistsFile.model_validate_json(raw).playlists
        except ValueError:
            corrupt = self._path.with_suffix(".corrupt.json")
            log.warning("playlists at %s are unreadable; moved them to %s and starting fresh", self._path, corrupt)
            os.replace(self._path, corrupt)
            return []

    def _save(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        scratch = self._path.with_suffix(".tmp")
        scratch.write_text(PlaylistsFile(playlists=self._playlists).model_dump_json(indent=2), encoding="utf-8")
        os.replace(scratch, self._path)


def _entry(playlist: Playlist, entry_id: str) -> PlaylistEntry:
    for entry in playlist.entries:
        if entry.id == entry_id:
            return entry
    raise PlaylistNotFound(entry_id)


def _settle_match(playlist: Playlist, entry_id: str, match: TrackResult | None) -> None:
    entry = next((e for e in playlist.entries if e.id == entry_id), None)
    # Removed or picked by hand meanwhile.
    if entry is None or entry.status != "matching":
        return
    entry.track = match
    entry.status = "ready" if match is not None else "unmatched"
