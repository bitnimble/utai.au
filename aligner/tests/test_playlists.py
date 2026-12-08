from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from app.music.models import PlaylistEntry, PlaylistSource, TrackResult
from app.music.playlists import (
    PlaylistImportError,
    Playlists,
    SourcePlaylist,
    best_match,
    match_query,
    merge_sync,
    parse_source_url,
    spotify_embed_playlist,
)


def _track(track_id: str, service: str = "spotify", title: str | None = None, artists: str = "Artist",
           duration: float | None = None) -> TrackResult:
    return TrackResult(
        id=track_id,
        service=service,
        title=title or f"Song {track_id}",
        artists=artists,
        durationSec=duration,
        sourceUrl=f"https://example.com/{service}/{track_id}",
    )


def _imported(track_id: str) -> PlaylistEntry:
    return PlaylistEntry(id=f"e-{track_id}", track=_track(track_id), origin=_track(track_id))


def _local(track_id: str) -> PlaylistEntry:
    return PlaylistEntry(id=f"e-{track_id}", track=_track(track_id, "youtube_music"))


def _ids(entries: list[PlaylistEntry]) -> list[str]:
    return [e.id for e in entries]


def test_parse_source_url() -> None:
    spotify = parse_source_url("https://open.spotify.com/intl-ja/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc")
    assert spotify == PlaylistSource(
        service="spotify", id="37i9dQZF1DXcBWIGoYBM5M", url="https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"
    )
    assert parse_source_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M") == spotify
    youtube = parse_source_url("https://music.youtube.com/playlist?list=PLCD0445C57F2B7F41&si=x")
    assert youtube == PlaylistSource(
        service="youtube", id="PLCD0445C57F2B7F41", url="https://www.youtube.com/playlist?list=PLCD0445C57F2B7F41"
    )
    assert parse_source_url("https://www.youtube.com/watch?v=abc&list=PLx-1_y") is not None
    assert parse_source_url("https://open.spotify.com/track/3sK8wGT43QFpWrvNQsrQya") is None
    assert parse_source_url("hello") is None


def test_spotify_embed_playlist() -> None:
    entity = {
        "name": "Mix",
        "trackList": [
            {"uri": "spotify:track:AAA", "title": "One", "subtitle": "X,\xa0Y", "duration": 200000, "entityType": "track"},
            {"uri": "spotify:episode:BBB", "title": "Podcast", "entityType": "episode"},
        ],
    }
    data = {"props": {"pageProps": {"state": {"data": {"entity": entity}}}}}
    html = f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script></html>'

    playlist = spotify_embed_playlist(html)

    assert playlist.name == "Mix"
    assert playlist.tracks == [
        TrackResult(id="AAA", service="spotify", title="One", artists="X, Y", durationSec=200.0,
                    sourceUrl="https://open.spotify.com/track/AAA")
    ]
    with pytest.raises(PlaylistImportError):
        spotify_embed_playlist("<html></html>")


def test_merge_sync_drops_removed_adds_new_and_keeps_local() -> None:
    entries = [_imported("a"), _local("mine"), _imported("b"), _imported("c")]
    source = [_track("a"), _track("new1"), _track("c"), _track("new2")]

    merged = merge_sync(entries, ["a", "b", "c"], source, lambda t: PlaylistEntry(id=f"e-{t.id}", origin=t))

    assert _ids(merged) == ["e-a", "e-new1", "e-mine", "e-c", "e-new2"]


def test_merge_sync_keeps_a_song_removed_here_removed() -> None:
    entries = [_imported("a")]

    merged = merge_sync(entries, ["a", "b"], [_track("a"), _track("b")], lambda t: PlaylistEntry(id=f"e-{t.id}", origin=t))

    assert _ids(merged) == ["e-a"]


def test_merge_sync_puts_a_song_with_nothing_before_it_first() -> None:
    merged = merge_sync([_imported("a")], ["a"], [_track("z"), _track("a")], lambda t: PlaylistEntry(id=f"e-{t.id}", origin=t))

    assert _ids(merged) == ["e-z", "e-a"]


def test_best_match_wants_the_title_and_an_artist_preferring_the_same_length() -> None:
    wanted = _track("w", title="Blinding Lights (Remastered)", artists="The Weeknd", duration=200)
    cover = _track("1", "youtube_music", title="Blinding Lights", artists="Someone Else", duration=200)
    long_version = _track("2", "youtube_music", title="Blinding Lights", artists="The Weeknd", duration=260)
    album = _track("3", "youtube_music", title="Blinding Lights", artists="The Weeknd", duration=201)

    assert best_match([cover, long_version, album], wanted) == album
    assert best_match([cover, long_version], wanted) == long_version
    assert best_match([cover], wanted) is None
    assert match_query(_track("q", title="Song - 2011 Remaster", artists="A, B")) == "A Song"


class FakeReader:
    def __init__(self, playlist: SourcePlaylist) -> None:
        self.playlist = playlist

    async def read(self, source: PlaylistSource) -> SourcePlaylist:
        return self.playlist


def _playlists(path: Path, reader: FakeReader, usable: set[str]) -> Playlists:
    async def search(query: str) -> list[TrackResult]:
        title = query.split(" ", 1)[1]
        if title == "Song nomatch":
            return []
        return [_track(f"yt-{title}", "youtube_music", title=title)]

    return Playlists(path, reader, search, lambda: usable)


def test_import_matches_unusable_songs_and_persists(tmp_path: Path) -> None:
    path = tmp_path / "playlists.json"
    reader = FakeReader(SourcePlaylist("Mix", [_track("a"), _track("nomatch"), _track("a")]))

    async def run() -> None:
        playlists = _playlists(path, reader, {"youtube_music"})
        imported = await playlists.import_url("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
        assert [e.status for e in imported.entries] == ["matching", "matching"]
        await _matched(playlists, imported.id)

        reloaded = _playlists(path, reader, {"youtube_music"}).get(imported.id)
        assert reloaded.name == "Mix"
        assert [(e.status, e.track and e.track.id) for e in reloaded.entries] == [
            ("ready", "yt-Song a"),
            ("unmatched", None),
        ]

    asyncio.run(run())


def test_sync_keeps_local_edits(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a"), _track("b")]))

    async def run() -> None:
        playlists = _playlists(tmp_path / "playlists.json", reader, {"spotify"})
        playlist = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        a, b = playlist.entries
        await playlists.remove_entry(playlist.id, b.id)
        await playlists.add_track(playlist.id, _track("mine", "youtube_music"))
        await playlists.replace_track(playlist.id, a.id, _track("fixed", "youtube_music"))
        reader.playlist = SourcePlaylist("Mix", [_track("a"), _track("b"), _track("c")])

        synced = await playlists.sync(playlist.id)

        assert [e.track and e.track.id for e in synced.entries] == ["fixed", "c", "mine"]

    asyncio.run(run())


async def _matched(playlists: Playlists, playlist_id: str) -> None:
    for _ in range(100):
        if all(e.status != "matching" for e in playlists.get(playlist_id).entries):
            return
        await asyncio.sleep(0)
    raise AssertionError("matching never finished")


def test_a_failed_search_leaves_the_song_to_match_on_the_next_read(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))
    searches: list[str] = []

    async def flaky_search(query: str) -> list[TrackResult]:
        searches.append(query)
        if len(searches) == 1:
            raise ConnectionError("offline")
        return [_track("yt-a", "youtube_music", title="Song a")]

    async def run() -> None:
        playlists = Playlists(tmp_path / "playlists.json", reader, flaky_search, lambda: set())
        imported = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        for _ in range(5):
            await asyncio.sleep(0)
        assert [e.status for e in playlists.get(imported.id).entries] == ["matching"]
        await _matched(playlists, imported.id)
        assert [e.status for e in playlists.get(imported.id).entries] == ["ready"]
        assert len(searches) == 2

    asyncio.run(run())


def test_an_unreadable_file_is_kept_aside_not_overwritten(tmp_path: Path) -> None:
    path = tmp_path / "playlists.json"
    path.write_text('{"playlists": [{"id": 1}]}', encoding="utf-8")

    async def run() -> None:
        playlists = _playlists(path, FakeReader(SourcePlaylist("x", [])), set())
        assert playlists.all() == []
        await playlists.create("Fresh")

    asyncio.run(run())
    assert (tmp_path / "playlists.corrupt.json").read_text(encoding="utf-8") == '{"playlists": [{"id": 1}]}'


def test_import_rejects_other_links(tmp_path: Path) -> None:
    playlists = _playlists(tmp_path / "playlists.json", FakeReader(SourcePlaylist("x", [])), set())

    with pytest.raises(PlaylistImportError):
        asyncio.run(playlists.import_url("https://example.com"))
