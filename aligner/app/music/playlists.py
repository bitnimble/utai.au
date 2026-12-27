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
from .youtube_music import OTHER_RECORDING_WORDS, YtMusicSearch, matched_count, tokens

log = logging.getLogger(__name__)

_MATCH_DURATION_TOLERANCE_SEC = 10.0
_SPOTIFY_EMBED_MAX_TRACKS = 100
_SPOTIFY_PLAYLIST = re.compile(r"(?:open\.spotify\.com/(?:[\w-]+/)?playlist/|spotify:playlist:)([A-Za-z0-9]{22})")
_YOUTUBE_PLAYLIST = re.compile(r"(?:youtube\.com|youtu\.be)/.*[?&]list=([\w-]+)")
_NEXT_DATA = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', re.S)
_TITLE_DECORATION = re.compile(r"\s*(?:\([^()]*\)|\[[^\[\]]*\])|\s+-\s.*")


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
    # `tracks` is only the start of the playlist.
    truncated: bool = False


class SourceReader(Protocol):
    async def read(self, source: PlaylistSource) -> SourcePlaylist: ...


class WebSourceReader:
    def __init__(self, youtube: YtMusicSearch) -> None:
        self._youtube = youtube

    async def read(self, source: PlaylistSource) -> SourcePlaylist:
        if source.service == "youtube":
            try:
                name, tracks, truncated = await self._youtube.playlist(source.id)
            except KeyError as exc:
                # What ytmusicapi raises for a page with no playlist in it.
                raise PlaylistImportError("That YouTube playlist doesn't exist or isn't public.") from exc
            return SourcePlaylist(name, tracks, truncated)
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
            resp = await client.get(
                f"https://open.spotify.com/embed/playlist/{source.id}",
                headers={"User-Agent": "Mozilla/5.0"},
            )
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
    m = _NEXT_DATA.search(html)
    try:
        page = json.loads(m.group(1))["props"]["pageProps"] if m else {}
        # The page itself is a 200.
        if page.get("status") == 404:
            raise PlaylistImportError("That Spotify playlist doesn't exist or isn't public.")
        entity = page["state"]["data"]["entity"]
        rows = entity["trackList"]
        tracks = [t for row in rows if (t := _spotify_track(row)) is not None]
    except (json.JSONDecodeError, KeyError, TypeError, AttributeError) as exc:
        raise PlaylistSourceUnavailable("Spotify's playlist page didn't have the playlist in it.") from exc
    return SourcePlaylist(
        str(entity.get("name") or "Spotify playlist"), tracks, truncated=len(rows) >= _SPOTIFY_EMBED_MAX_TRACKS
    )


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
    source: SourcePlaylist,
    new_entry: Callable[[TrackResult], PlaylistEntry],
) -> tuple[list[PlaylistEntry], list[str]]:
    """The entries after a sync, and the synced ids to store with them."""
    source_ids = list(dict.fromkeys(t.id for t in source.tracks))
    out_of_view = _after_last_in(synced_ids, set(source_ids)) if source.truncated else []
    in_source = {*source_ids, *out_of_view}
    previously = set(synced_ids)
    merged = [e for e in entries if e.origin is None or e.origin.id in in_source]
    present = {e.origin.id for e in merged if e.origin is not None}
    for i, track in enumerate(source.tracks):
        if track.id in present or track.id in previously:
            continue
        merged.insert(_after_preceding(merged, [t.id for t in source.tracks[:i]]), new_entry(track))
        present.add(track.id)
    return merged, [*source_ids, *out_of_view]


def _after_last_in(synced_ids: list[str], visible: set[str]) -> list[str]:
    """The synced songs after the last visible one: pushed out of a truncated
    view, for all we can tell, where one missing from between visible songs was removed."""
    last = max((i for i, source_id in enumerate(synced_ids) if source_id in visible), default=-1)
    return synced_ids[last + 1 :]


def _after_preceding(entries: list[PlaylistEntry], preceding_ids: list[str]) -> int:
    position = {e.origin.id: i for i, e in enumerate(entries) if e.origin is not None}
    for source_id in reversed(preceding_ids):
        if source_id in position:
            return position[source_id] + 1
    return 0


def best_match(candidates: list[TrackResult], wanted: TrackResult) -> TrackResult | None:
    fitting = [c for c in candidates if _is_same_song(c, wanted)]
    if wanted.durationSec is not None:
        for c in fitting:
            if c.durationSec is not None and abs(c.durationSec - wanted.durationSec) <= _MATCH_DURATION_TOLERANCE_SEC:
                return c
    return fitting[0] if fitting else None


def _is_same_song(candidate: TrackResult, wanted: TrackResult) -> bool:
    words = tokens(f"{candidate.title} {candidate.artists}")
    title_words = tokens(_main_title(wanted.title))
    if title_words:
        names_title = matched_count(title_words, words) == len(title_words)
    else:
        names_title = candidate.title.strip().casefold() == wanted.title.strip().casefold()
    other_recording = OTHER_RECORDING_WORDS & (set(tokens(candidate.title)) - set(tokens(wanted.title)))
    return names_title and not other_recording and _names_an_artist(words, wanted.artists)


def _names_an_artist(words: list[str], artists: str) -> bool:
    wanted = [name_words for name in artists.split(",") if (name_words := tokens(name))]
    return not wanted or any(matched_count(name, words) == len(name) for name in wanted)


def match_query(track: TrackResult) -> str:
    first_artist = track.artists.split(",")[0].strip()
    return f"{first_artist} {_main_title(track.title)}".strip()


def _main_title(title: str) -> str:
    """`title` without its "(feat. X)" or "- 2011 Remaster", but with its "(X Remix)": that's another recording."""

    def keep_other_recording(decoration: re.Match[str]) -> str:
        return decoration.group() if OTHER_RECORDING_WORDS & set(tokens(decoration.group())) else ""

    main = _TITLE_DECORATION.sub(keep_other_recording, title).strip()
    return main if tokens(main) else title


class Playlists:
    def __init__(
        self,
        path: Path,
        reader: SourceReader,
        search: Callable[[str], Awaitable[list[TrackResult]]],
        usable_services: Callable[[], set[str]],
        match_interval_sec: float = 3.0,
        failed_match_retry_sec: float = 60.0,
    ) -> None:
        self._path = path
        self._reader = reader
        self._search = search
        self._usable_services = usable_services
        self._match_interval_sec = match_interval_sec
        self._failed_match_retry_sec = failed_match_retry_sec
        self._lock = asyncio.Lock()
        self._matching = asyncio.Lock()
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
        await self._add(playlist)
        return playlist

    async def import_url(self, url: str) -> Playlist:
        source = parse_source_url(url)
        if source is None:
            raise PlaylistImportError("That isn't a Spotify or YouTube playlist link.")
        fetched = await self._read(source)
        playlist = Playlist(id=uuid.uuid4().hex, name=fetched.name, source=source)
        self._apply_source(playlist, fetched)
        await self._add(playlist)
        self._resume_matching(playlist)
        return playlist

    async def sync(self, playlist_id: str) -> Playlist:
        source = self._find(playlist_id).source
        if source is None:
            raise PlaylistImportError("This playlist wasn't imported, so there's nothing to sync with.")
        fetched = await self._read(source)

        def apply(p: Playlist) -> None:
            if not fetched.tracks and p.syncedIds:
                raise PlaylistSourceUnavailable("The original playlist came back empty, so nothing was changed.")
            self._apply_source(p, fetched)

        playlist = await self._edit(playlist_id, apply)
        self._resume_matching(playlist)
        return playlist

    async def rename(self, playlist_id: str, name: str) -> Playlist:
        def rename(p: Playlist) -> None:
            p.name = name.strip() or p.name

        return await self._edit(playlist_id, rename)

    async def delete(self, playlist_id: str) -> None:
        async with self._lock:
            self._commit([p for p in self._playlists if p.id != playlist_id])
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
        except (PlaylistImportError, PlaylistSourceUnavailable):
            raise
        except Exception as exc:  # noqa: BLE001 - any fetch / parse failure is the source being unreadable
            log.warning("reading playlist %s failed: %s", source.url, exc)
            raise PlaylistSourceUnavailable(f"Couldn't read that playlist: {exc}") from exc

    def _apply_source(self, playlist: Playlist, source: SourcePlaylist) -> None:
        usable = self._usable_services()

        def new_entry(origin: TrackResult) -> PlaylistEntry:
            entry = PlaylistEntry(id=uuid.uuid4().hex, origin=origin)
            _start_matching(entry, origin, usable)
            return entry

        playlist.entries, playlist.syncedIds = merge_sync(playlist.entries, playlist.syncedIds, source, new_entry)
        for entry in playlist.entries:
            if entry.status == "unmatched" and entry.origin is not None:
                _start_matching(entry, entry.origin, usable)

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
        try:
            while True:
                # One search at a time over all playlists, so that importing several doesn't multiply the rate.
                async with self._matching:
                    if not await self._match_next(playlist_id):
                        return
                    await asyncio.sleep(self._match_interval_sec)
        except Exception as exc:  # noqa: BLE001 - the next read of this playlist retries it
            log.warning("matching playlist %s failed: %s", playlist_id, exc)
            # Every read, and an open playlist is polled, would otherwise search again at once.
            await asyncio.sleep(self._failed_match_retry_sec)

    async def _match_next(self, playlist_id: str) -> bool:
        """Match one song; False once there are none left. Raises if the search or the save fails."""
        try:
            playlist = self._find(playlist_id)
        except PlaylistNotFound:
            return False
        pending = next((e for e in playlist.entries if e.status == "matching" and e.origin is not None), None)
        if pending is None or pending.origin is None:
            return False
        entry_id, wanted = pending.id, pending.origin
        match = best_match(await self._search(match_query(wanted)), wanted)
        try:
            await self._edit(playlist_id, partial(_settle_match, entry_id=entry_id, match=match))
        except PlaylistNotFound:
            return False
        return True

    async def _add(self, playlist: Playlist) -> None:
        async with self._lock:
            self._commit([*self._playlists, playlist])

    async def _edit(self, playlist_id: str, change: Callable[[Playlist], None]) -> Playlist:
        async with self._lock:
            edited = self._find(playlist_id).model_copy(deep=True)
            change(edited)
            edited.revision += 1
            self._commit([edited if p.id == playlist_id else p for p in self._playlists])
        return edited

    def _find(self, playlist_id: str) -> Playlist:
        for playlist in self._playlists:
            if playlist.id == playlist_id:
                return playlist
        raise PlaylistNotFound(playlist_id)

    def _load(self) -> list[Playlist]:
        try:
            raw = self._path.read_bytes()
        except FileNotFoundError:
            return []
        try:
            return PlaylistsFile.model_validate_json(raw).playlists
        except ValueError:
            corrupt = self._path.with_suffix(".corrupt.json")
            log.warning("playlists at %s are unreadable; moved them to %s and starting fresh", self._path, corrupt)
            os.replace(self._path, corrupt)
            return []

    def _commit(self, playlists: list[Playlist]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        scratch = self._path.with_suffix(".tmp")
        scratch.write_text(PlaylistsFile(playlists=playlists).model_dump_json(indent=2), encoding="utf-8")
        os.replace(scratch, self._path)
        self._playlists = playlists


def _entry(playlist: Playlist, entry_id: str) -> PlaylistEntry:
    for entry in playlist.entries:
        if entry.id == entry_id:
            return entry
    raise PlaylistNotFound(entry_id)


def _start_matching(entry: PlaylistEntry, origin: TrackResult, usable_services: set[str]) -> None:
    if origin.service in usable_services:
        entry.track, entry.status = origin, "ready"
    else:
        entry.track, entry.status = None, "matching"


def _settle_match(playlist: Playlist, entry_id: str, match: TrackResult | None) -> None:
    entry = next((e for e in playlist.entries if e.id == entry_id), None)
    # Removed or picked by hand meanwhile.
    if entry is None or entry.status != "matching":
        return
    entry.track = match
    entry.status = "ready" if match is not None else "unmatched"
