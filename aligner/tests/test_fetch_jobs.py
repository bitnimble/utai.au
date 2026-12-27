"""The `/music/fetch` job endpoints: a queued song's audio and backing video
download on the backend while the client polls. OnTheSpot and yt-dlp are stubbed."""
from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import AsyncIterator, Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.music import fetch_jobs
from app.music import routes as music_routes
from app.music.fetch_jobs import ABANDONED_AFTER_SEC, FetchJobs
from app.music.youtube_gate import FIRST_PAUSE_SEC, SONG_INTERVAL_SEC, YoutubeGate
from app.pipeline.video import fetch as video_fetch
from app.request_context import check_cancelled
from app.video_routes import router as video_router

VIDEO_ID = "dQw4w9WgXcQ"
YOUTUBE_URL = f"https://music.youtube.com/watch?v={VIDEO_ID}"
AUDIO = {"path": "music/audio/1", "filename": "a.m4a"}
RESULT = {"type": "result", "audio": AUDIO}


class _Facade:
    """Streams `events`, then holds the audio open until `hold` is released, if given."""

    def __init__(self, *events: dict[str, Any], hold: asyncio.Event | None = None) -> None:
        self.events = events
        self.hold = hold
        self.cancelled = False

    async def fetch(self, *_: object) -> AsyncIterator[dict[str, Any]]:
        try:
            for event in self.events:
                yield event
            if self.hold is not None:
                await self.hold.wait()
        except asyncio.CancelledError:
            self.cancelled = True
            raise


class _Clock:
    now = 1000.0

    def __call__(self) -> float:
        return self.now

    async def sleep(self, sec: float) -> None:
        self.now += sec


@pytest.fixture
def clock() -> _Clock:
    return _Clock()


@pytest.fixture
def client(tmp_path: Path, monkeypatch, clock: _Clock) -> Iterator[TestClient]:
    monkeypatch.setattr(video_fetch.settings, "cache_dir", tmp_path)
    monkeypatch.setattr(music_routes, "fetch_jobs", FetchJobs(now=clock, youtube=YoutubeGate(clock, clock.sleep)))
    app = FastAPI()
    app.include_router(music_routes.router)
    app.include_router(video_router)
    # Entered, so a job's task survives between requests on one event loop.
    with TestClient(app) as test_client:
        yield test_client


def _writing_download(video_id: str, dest_dir: Path) -> Path:
    produced = dest_dir / f"{video_id}.mp4"
    produced.write_bytes(b"fake-mp4")
    return produced


def _start(client: TestClient, monkeypatch, facade: _Facade, source_url: str = YOUTUBE_URL) -> str:
    monkeypatch.setattr(music_routes, "get_facade", lambda: facade)
    res = client.post("/music/fetch", json={"sourceUrl": source_url})
    assert res.status_code == 200
    return res.json()["jobId"]


def _status(client: TestClient, job_id: str) -> dict[str, Any]:
    res = client.get(f"/music/fetch/{job_id}")
    assert res.status_code == 200
    return res.json()


def _wait_for(client: TestClient, job_id: str, done: Callable[[dict[str, Any]], bool]) -> dict[str, Any]:
    deadline = time.monotonic() + 5
    status = _status(client, job_id)
    while not done(status):
        assert time.monotonic() < deadline, f"job never got there: {status}"
        time.sleep(0.01)
        status = _status(client, job_id)
    return status


def test_downloads_audio_and_video_with_nothing_else_asked_of_the_client(client, monkeypatch):
    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    job_id = _start(client, monkeypatch, _Facade({"type": "running", "frac": 0.5}, RESULT))
    status = _wait_for(client, job_id, lambda s: s["audio"] is not None and s["videoDone"])
    assert status == {"frac": 0.5, "audio": AUDIO, "error": None, "retryInSec": None, "videoDone": True}
    assert client.get(f"/video/{VIDEO_ID}").status_code == 200


def test_audio_is_ready_while_the_video_still_downloads(client, monkeypatch):
    release = threading.Event()

    def slow_download(video_id: str, dest_dir: Path) -> Path:
        release.wait(5)
        return _writing_download(video_id, dest_dir)

    monkeypatch.setattr(video_fetch, "_download", slow_download)
    job_id = _start(client, monkeypatch, _Facade(RESULT))
    status = _wait_for(client, job_id, lambda s: s["audio"] is not None)
    assert status["videoDone"] is False
    assert client.get(f"/video/{VIDEO_ID}").status_code == 404
    release.set()
    _wait_for(client, job_id, lambda s: s["videoDone"])
    assert client.get(f"/video/{VIDEO_ID}").status_code == 200


def test_a_non_youtube_source_downloads_no_video(client, monkeypatch):
    calls: list[str] = []

    def download(video_id: str, dest_dir: Path) -> Path:
        calls.append(video_id)
        return _writing_download(video_id, dest_dir)

    monkeypatch.setattr(video_fetch, "_download", download)
    job_id = _start(client, monkeypatch, _Facade(RESULT), "https://www.deezer.com/track/1")
    assert _wait_for(client, job_id, lambda s: s["videoDone"])["audio"] == AUDIO
    assert calls == []


def test_a_failed_video_does_not_fail_the_song(client, monkeypatch):
    def failing_download(video_id: str, dest_dir: Path) -> Path:
        raise RuntimeError("yt-dlp said no")

    monkeypatch.setattr(video_fetch, "_download", failing_download)
    job_id = _start(client, monkeypatch, _Facade(RESULT))
    status = _wait_for(client, job_id, lambda s: s["videoDone"] and s["audio"] is not None)
    assert status["error"] is None


def test_failed_audio_reports_its_message_and_stops_the_video(client, monkeypatch):
    download = _DownloadUntilCancelled()

    class FailingOnceVideoStarted(_Facade):
        async def fetch(self, *_: object) -> AsyncIterator[dict[str, Any]]:
            while not download.started.is_set():
                await asyncio.sleep(0.01)
            yield {"type": "error", "message": "Download failed."}

    monkeypatch.setattr(video_fetch, "_download", download)
    job_id = _start(client, monkeypatch, FailingOnceVideoStarted())
    status = _wait_for(client, job_id, lambda s: s["error"] is not None and s["videoDone"])
    assert status["error"] == "Download failed."
    assert download.stopped.is_set()


class _DownloadUntilCancelled:
    def __init__(self) -> None:
        self.started = threading.Event()
        self.stopped = threading.Event()

    def __call__(self, video_id: str, dest_dir: Path) -> Path:
        self.started.set()
        # Bounded: a thread still running at teardown would hang the suite, not fail it.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                check_cancelled()
            except BaseException:
                self.stopped.set()
                raise
            time.sleep(0.01)
        raise AssertionError("never cancelled")


def test_delete_cancels_the_downloads_and_forgets_the_job(client, monkeypatch):
    download = _DownloadUntilCancelled()
    monkeypatch.setattr(video_fetch, "_download", download)
    job_id = _start(client, monkeypatch, _Facade(hold=asyncio.Event()))
    assert download.started.wait(5)
    assert client.delete(f"/music/fetch/{job_id}").status_code == 200
    assert client.get(f"/music/fetch/{job_id}").status_code == 404
    assert download.stopped.wait(5)


def test_audio_stream_raising_fails_the_job(client, monkeypatch):
    class RaisingFacade(_Facade):
        async def fetch(self, *_: object) -> AsyncIterator[dict[str, Any]]:
            raise RuntimeError("OnTheSpot fell over")
            yield {}

    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    job_id = _start(client, monkeypatch, RaisingFacade())
    assert _wait_for(client, job_id, lambda s: s["error"] is not None)["error"] == "OnTheSpot fell over"


def test_a_cached_video_is_not_downloaded_again(client, monkeypatch):
    calls: list[str] = []

    def download(video_id: str, dest_dir: Path) -> Path:
        calls.append(video_id)
        return _writing_download(video_id, dest_dir)

    monkeypatch.setattr(video_fetch, "_download", download)
    video_fetch.fetch_video(VIDEO_ID)
    job_id = _start(client, monkeypatch, _Facade(RESULT))
    _wait_for(client, job_id, lambda s: s["videoDone"] and s["audio"] is not None)
    assert calls == [VIDEO_ID]


def test_a_broken_video_cache_does_not_fail_the_song(client, monkeypatch):
    def broken_cache(video_id: str) -> Path:
        raise OSError("cache dir unwritable")

    monkeypatch.setattr(fetch_jobs, "cached_video", broken_cache)
    job_id = _start(client, monkeypatch, _Facade(RESULT))
    status = _wait_for(client, job_id, lambda s: s["videoDone"] and s["audio"] is not None)
    assert status["error"] is None


def test_a_job_nobody_polls_is_cancelled(client, monkeypatch, clock: _Clock):
    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    facade = _Facade(hold=asyncio.Event())
    abandoned = _start(client, monkeypatch, facade)
    clock.now += ABANDONED_AFTER_SEC - 1
    _status(client, abandoned)
    clock.now += ABANDONED_AFTER_SEC - 1
    assert _status(client, abandoned)["error"] is None

    clock.now += ABANDONED_AFTER_SEC + 1
    other = _start(client, monkeypatch, _Facade(RESULT))
    assert client.get(f"/music/fetch/{abandoned}").status_code == 404
    _wait_for(client, other, lambda s: s["audio"] is not None)
    assert facade.cancelled


REFUSED = "Sign in to confirm you’re not a bot. This helps protect our community."


def test_once_youtube_refuses_a_song_nothing_more_is_asked_of_it_until_the_pause_ends(client, monkeypatch, clock):
    asked: list[str] = []

    class CountingFacade(_Facade):
        async def fetch(self, *args: object) -> AsyncIterator[dict[str, Any]]:
            asked.append(str(args[0]))
            for event in self.events:
                yield event

    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    refusing = CountingFacade({"type": "error", "message": REFUSED})
    status = _wait_for(client, _start(client, monkeypatch, refusing), lambda s: s["error"] is not None)
    assert status["retryInSec"] == FIRST_PAUSE_SEC

    other = "https://music.youtube.com/watch?v=abcdefghijk"
    status = _wait_for(client, _start(client, monkeypatch, refusing, other), lambda s: s["error"] is not None)
    assert status["retryInSec"] == FIRST_PAUSE_SEC
    assert asked == [YOUTUBE_URL]

    deezer = _start(client, monkeypatch, _Facade(RESULT), "https://www.deezer.com/track/1")
    _wait_for(client, deezer, lambda s: s["audio"] is not None)

    clock.now += FIRST_PAUSE_SEC
    _wait_for(client, _start(client, monkeypatch, _Facade(RESULT), other), lambda s: s["audio"] is not None)


def test_a_refused_video_pauses_the_next_song_but_not_its_own(client, monkeypatch):
    def refused_download(video_id: str, dest_dir: Path) -> Path:
        raise RuntimeError(REFUSED)

    monkeypatch.setattr(video_fetch, "_download", refused_download)
    first = _start(client, monkeypatch, _Facade(RESULT))
    assert _wait_for(client, first, lambda s: s["videoDone"] and s["audio"] is not None)["error"] is None
    second = _start(client, monkeypatch, _Facade(RESULT), "https://music.youtube.com/watch?v=abcdefghijk")
    assert _wait_for(client, second, lambda s: s["error"] is not None)["retryInSec"] is not None


def test_a_song_already_held_plays_while_youtube_is_refusing(client, monkeypatch, tmp_path):
    refusing = _Facade({"type": "error", "message": REFUSED})
    other = "https://music.youtube.com/watch?v=abcdefghijk"
    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    _wait_for(client, _start(client, monkeypatch, refusing, other), lambda s: s["error"] is not None)

    monkeypatch.setattr(fetch_jobs, "held_download", lambda song_id: tmp_path / "a.webm")
    status = _wait_for(client, _start(client, monkeypatch, _Facade(RESULT)), lambda s: s["videoDone"])
    assert (status["audio"], status["error"]) == (AUDIO, None)


OTHER_URL = "https://music.youtube.com/watch?v=abcdefghijk"


def test_the_next_song_asks_youtube_only_once_the_one_before_has_its_audio_or_is_cancelled(client, monkeypatch, clock):
    monkeypatch.setattr(video_fetch, "_download", _writing_download)
    first = _start(client, monkeypatch, _Facade({"type": "running", "frac": 0.5}, hold=asyncio.Event()))
    _wait_for(client, first, lambda s: s["frac"] == 0.5)
    second = _start(client, monkeypatch, _Facade(RESULT), OTHER_URL)
    time.sleep(0.05)
    assert _status(client, second)["audio"] is None

    before = clock.now
    client.delete(f"/music/fetch/{first}")
    _wait_for(client, second, lambda s: s["audio"] is not None)
    assert clock.now - before == SONG_INTERVAL_SEC


def test_a_video_waiting_for_a_slot_is_not_asked_for_once_youtube_refuses(client, monkeypatch, clock):
    monkeypatch.setattr(fetch_jobs, "MAX_CONCURRENT_VIDEO_DOWNLOADS", 1)
    monkeypatch.setattr(music_routes, "fetch_jobs", FetchJobs(now=clock, youtube=YoutubeGate(clock, clock.sleep)))
    release = threading.Event()
    asked: list[str] = []

    def slow_download(video_id: str, dest_dir: Path) -> Path:
        asked.append(video_id)
        release.wait(5)
        return _writing_download(video_id, dest_dir)

    monkeypatch.setattr(video_fetch, "_download", slow_download)
    first = _start(client, monkeypatch, _Facade(RESULT))
    _wait_for(client, first, lambda _: asked == [VIDEO_ID])
    second = _start(client, monkeypatch, _Facade(RESULT), OTHER_URL)
    _wait_for(client, second, lambda s: s["audio"] is not None)
    third = _start(
        client,
        monkeypatch,
        _Facade({"type": "error", "message": REFUSED}),
        "https://music.youtube.com/watch?v=ABCDEFGHIJK",
    )
    _wait_for(client, third, lambda s: s["retryInSec"] is not None)
    release.set()
    _wait_for(client, second, lambda s: s["videoDone"])
    assert OTHER_URL.rsplit("=", 1)[-1] not in asked


def test_an_unreadable_song_cache_fails_the_job_rather_than_leaving_it_hanging(client, monkeypatch):
    def unreadable(song_id: str) -> Path:
        raise OSError("cache dir unreadable")

    monkeypatch.setattr(fetch_jobs, "held_download", unreadable)
    status = _wait_for(client, _start(client, monkeypatch, _Facade(RESULT)), lambda s: s["error"] is not None)
    assert (status["error"], status["retryInSec"]) == ("cache dir unreadable", None)


def test_an_unknown_job_is_a_404(client):
    assert client.get("/music/fetch/nope").status_code == 404
