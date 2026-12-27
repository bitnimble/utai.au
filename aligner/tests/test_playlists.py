from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from app.music.models import PlaylistEntry, PlaylistSource, TrackResult
from app.music.playlists import (
    PlaylistImportError,
    Playlists,
    PlaylistSourceUnavailable,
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
    playlist = spotify_embed_playlist(_embed_page({"state": {"data": {"entity": entity}}}))

    assert playlist == SourcePlaylist(
        "Mix",
        [
            TrackResult(id="AAA", service="spotify", title="One", artists="X, Y", durationSec=200.0,
                        sourceUrl="https://open.spotify.com/track/AAA")
        ],
        truncated=False,
    )


def _embed_page(page_props: dict[str, Any]) -> str:
    data = json.dumps({"props": {"pageProps": page_props}})
    return f'<html><script id="__NEXT_DATA__" type="application/json">{data}</script></html>'


def test_a_full_spotify_embed_is_only_the_start_of_the_playlist() -> None:
    rows = [{"uri": f"spotify:track:{i}", "title": "T", "entityType": "track"} for i in range(100)]

    playlist = spotify_embed_playlist(_embed_page({"state": {"data": {"entity": {"name": "Long", "trackList": rows}}}}))

    assert len(playlist.tracks) == 100
    assert playlist.truncated


def test_a_missing_spotify_playlist_is_told_from_an_unreadable_page() -> None:
    with pytest.raises(PlaylistImportError):
        spotify_embed_playlist(_embed_page({"status": 404, "title": "Page not found"}))
    for page in ("<html></html>", _embed_page({"state": {"data": {"entity": {"name": "No track list"}}}})):
        with pytest.raises(PlaylistSourceUnavailable):
            spotify_embed_playlist(page)


def _merge(
    entries: list[PlaylistEntry], synced_ids: list[str], source_ids: list[str], truncated: bool = False
) -> tuple[list[str], list[str]]:
    source = SourcePlaylist("Mix", [_track(i) for i in source_ids], truncated)
    merged, synced = merge_sync(entries, synced_ids, source, lambda t: PlaylistEntry(id=f"e-{t.id}", origin=t))
    return _ids(merged), synced


def test_merge_sync_drops_removed_adds_new_and_keeps_local() -> None:
    entries = [_imported("a"), _local("mine"), _imported("b"), _imported("c")]

    assert _merge(entries, ["a", "b", "c"], ["a", "new1", "c", "new2"]) == (
        ["e-a", "e-new1", "e-mine", "e-c", "e-new2"],
        ["a", "new1", "c", "new2"],
    )


def test_merge_sync_keeps_a_song_removed_here_removed() -> None:
    assert _merge([_imported("a")], ["a", "b"], ["a", "b"])[0] == ["e-a"]


def test_merge_sync_puts_a_song_with_nothing_before_it_first() -> None:
    assert _merge([_imported("a")], ["a"], ["z", "a"])[0] == ["e-z", "e-a"]


def test_a_truncated_source_drops_only_songs_missing_from_between_visible_ones() -> None:
    entries = [_imported("a"), _imported("b"), _imported("c"), _imported("d")]

    # "b" is gone from the middle; "d" may only have been pushed past the end by "new".
    assert _merge(entries, ["a", "b", "c", "d"], ["new", "a", "c"], truncated=True) == (
        ["e-new", "e-a", "e-c", "e-d"],
        ["new", "a", "c", "d"],
    )


def test_a_song_removed_here_stays_removed_after_leaving_and_reentering_a_truncated_view() -> None:
    _, synced = _merge([_imported("a")], ["a", "b"], ["new", "a"], truncated=True)

    assert _merge([_imported("a")], synced, ["a", "b"], truncated=True)[0] == ["e-a"]


def test_best_match_wants_the_title_and_an_artist_preferring_the_same_length() -> None:
    wanted = _track("w", title="Blinding Lights (Remastered)", artists="The Weeknd", duration=200)
    cover = _track("1", "youtube_music", title="Blinding Lights", artists="Someone Else", duration=200)
    long_version = _track("2", "youtube_music", title="Blinding Lights", artists="The Weeknd", duration=260)
    album = _track("3", "youtube_music", title="Blinding Lights", artists="The Weeknd", duration=201)

    assert best_match([cover, long_version, album], wanted) == album
    assert best_match([cover, long_version], wanted) == long_version
    assert best_match([cover], wanted) is None
    assert match_query(_track("q", title="Song - 2011 Remaster", artists="A, B")) == "A Song"


@pytest.mark.parametrize(
    ("title", "artists", "candidate_title", "candidate_artists", "matches"),
    [
        ("Here Comes the Sun", "The Beatles", "Here Comes the Sun", "The Covers", False),
        ("Here Comes the Sun", "The Beatles", "The Beatles - Here Comes the Sun", "uploader", True),
        ("Duet", "First, Second", "Duet", "Second", True),
        ("Song (feat. Guest) [From the Film]", "Band", "Song", "Band", True),
        ("Song", "Band", "Song (Live at Wembley)", "Band", False),
        ("Song", "Band", "Song (Official Video)", "Band", True),
        ("Song - Some DJ Remix", "Band", "Song", "Band", False),
        ("Song - Some DJ Remix", "Band", "Song (Some DJ Remix)", "Band", True),
        ("黄色 - Yellow", "back number", "黄色 - Yellow", "back number", True),
        ("(((((ultraSOUND)))))", "Reol", "(((((ultraSOUND)))))", "Reol", True),
        ("???", "Band", "???", "Band", True),
        ("???", "Band", "Other", "Band", False),
    ],
)
def test_best_match_tells_the_recording_wanted_from_others(
    title: str, artists: str, candidate_title: str, candidate_artists: str, matches: bool
) -> None:
    candidate = _track("c", "youtube_music", title=candidate_title, artists=candidate_artists)

    assert (best_match([candidate], _track("w", title=title, artists=artists)) == candidate) is matches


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

    return Playlists(path, reader, search, lambda: usable, match_interval_sec=0)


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
        playlists = Playlists(
            tmp_path / "playlists.json", reader, flaky_search, lambda: set(), failed_match_retry_sec=0.05
        )
        imported = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        for _ in range(5):
            await asyncio.sleep(0)
            playlists.get(imported.id)
        assert len(searches) == 1
        assert [e.status for e in playlists.get(imported.id).entries] == ["matching"]
        await asyncio.sleep(0.1)
        await _matched(playlists, imported.id)
        assert [e.status for e in playlists.get(imported.id).entries] == ["ready"]
        assert len(searches) == 2

    asyncio.run(run())


def test_a_match_that_cannot_be_saved_is_not_searched_again_on_every_read(tmp_path: Path, monkeypatch) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))
    searches: list[str] = []

    async def search(query: str) -> list[TrackResult]:
        searches.append(query)
        return [_track("yt-a", "youtube_music", title="Song a")]

    def disk_full(_playlists: object) -> None:
        raise OSError("disk full")

    async def run() -> None:
        playlists = Playlists(tmp_path / "playlists.json", reader, search, lambda: set(), match_interval_sec=0)
        imported = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        monkeypatch.setattr(playlists, "_commit", disk_full)
        for _ in range(10):
            await asyncio.sleep(0)
            playlists.get(imported.id)
        assert len(searches) == 1

    asyncio.run(run())


def test_importing_several_playlists_still_searches_for_one_song_at_a_time(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))
    searching: list[str] = []

    async def never_answers(query: str) -> list[TrackResult]:
        searching.append(query)
        await asyncio.Event().wait()
        return []

    async def run() -> None:
        playlists = Playlists(tmp_path / "playlists.json", reader, never_answers, lambda: set(), match_interval_sec=0)
        for _ in range(3):
            await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        for _ in range(10):
            await asyncio.sleep(0)
        assert len(searching) == 1

    asyncio.run(run())


def test_a_failed_search_does_not_hold_up_other_playlists(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))
    searches: list[str] = []

    async def failing_once(query: str) -> list[TrackResult]:
        searches.append(query)
        if len(searches) == 1:
            raise ConnectionError("offline")
        return [_track("yt-a", "youtube_music", title="Song a")]

    async def run() -> None:
        playlists = Playlists(tmp_path / "playlists.json", reader, failing_once, lambda: set(), match_interval_sec=0)
        failed = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        other = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        await _matched(playlists, other.id)
        assert playlists.get(failed.id).entries[0].status == "matching"

    asyncio.run(run())


def test_a_song_picked_or_deleted_while_its_search_runs_is_left_alone(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))

    async def run() -> None:
        searching, finish = asyncio.Event(), asyncio.Event()

        async def held_search(query: str) -> list[TrackResult]:
            searching.set()
            await finish.wait()
            return [_track("late", "youtube_music", title="Song a")]

        playlists = Playlists(tmp_path / "playlists.json", reader, held_search, lambda: set(), match_interval_sec=0)
        picked = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        deleted = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        await searching.wait()
        await playlists.replace_track(picked.id, picked.entries[0].id, _track("mine", "youtube_music"))
        await playlists.delete(deleted.id)
        finish.set()
        for _ in range(10):
            await asyncio.sleep(0)

        [left] = playlists.all()
        assert [e.track and e.track.id for e in left.entries] == ["mine"]

    asyncio.run(run())


def test_sync_retries_unmatched_songs(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))
    found: list[TrackResult] = []

    async def search(query: str) -> list[TrackResult]:
        return found

    async def run() -> None:
        playlists = Playlists(tmp_path / "playlists.json", reader, search, lambda: set(), match_interval_sec=0)
        imported = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        await _matched(playlists, imported.id)
        assert playlists.get(imported.id).entries[0].status == "unmatched"

        found.append(_track("yt-a", "youtube_music", title="Song a"))
        await playlists.sync(imported.id)
        await _matched(playlists, imported.id)
        assert playlists.get(imported.id).entries[0].status == "ready"

    asyncio.run(run())


def test_a_source_that_comes_back_empty_changes_nothing(tmp_path: Path) -> None:
    reader = FakeReader(SourcePlaylist("Mix", [_track("a")]))

    async def run() -> None:
        playlists = _playlists(tmp_path / "playlists.json", reader, {"spotify"})
        imported = await playlists.import_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")
        reader.playlist = SourcePlaylist("Mix", [])
        with pytest.raises(PlaylistSourceUnavailable):
            await playlists.sync(imported.id)
        assert playlists.get(imported.id) == imported

    asyncio.run(run())


def test_every_change_raises_the_revision(tmp_path: Path) -> None:
    async def run() -> None:
        playlists = _playlists(tmp_path / "playlists.json", FakeReader(SourcePlaylist("x", [])), set())
        created = await playlists.create("One")
        renamed = await playlists.rename(created.id, "Two")
        added = await playlists.add_track(created.id, _track("a"))
        assert created.revision < renamed.revision < added.revision

    asyncio.run(run())


def test_a_change_that_cannot_be_saved_is_not_shown(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def full_disk(*_: object) -> None:
        raise OSError("disk full")

    async def run() -> None:
        playlists = _playlists(tmp_path / "playlists.json", FakeReader(SourcePlaylist("x", [])), set())
        kept = await playlists.create("Kept")
        monkeypatch.setattr("app.music.playlists.os.replace", full_disk)
        for change in (playlists.create("Lost"), playlists.rename(kept.id, "Lost"), playlists.delete(kept.id)):
            with pytest.raises(OSError, match="disk full"):
                await change
        assert [p.name for p in playlists.all()] == ["Kept"]

    asyncio.run(run())


@pytest.mark.parametrize("content", [b'{"playlists": [{"id": 1}]}', b"\xff\xfe not utf-8"])
def test_an_unreadable_file_is_kept_aside_not_overwritten(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "playlists.json"
    path.write_bytes(content)

    async def run() -> None:
        playlists = _playlists(path, FakeReader(SourcePlaylist("x", [])), set())
        assert playlists.all() == []
        await playlists.create("Fresh")

    asyncio.run(run())
    assert (tmp_path / "playlists.corrupt.json").read_bytes() == content


def test_a_file_that_cannot_be_opened_is_an_error_not_an_empty_list(tmp_path: Path) -> None:
    path = tmp_path / "playlists.json"
    path.mkdir()

    with pytest.raises(OSError):
        _playlists(path, FakeReader(SourcePlaylist("x", [])), set())


def test_import_rejects_other_links(tmp_path: Path) -> None:
    playlists = _playlists(tmp_path / "playlists.json", FakeReader(SourcePlaylist("x", [])), set())

    with pytest.raises(PlaylistImportError):
        asyncio.run(playlists.import_url("https://example.com"))
