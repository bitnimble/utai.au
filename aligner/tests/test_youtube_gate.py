from __future__ import annotations

import asyncio

import pytest

from app.music.youtube_gate import (
    FIRST_PAUSE_SEC,
    MAX_PAUSE_SEC,
    SONG_INTERVAL_SEC,
    YoutubeGate,
    YoutubePaused,
    is_refusal,
)


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, sec: float) -> None:
        self.slept.append(sec)
        await asyncio.sleep(0)
        self.now += sec


def test_songs_asked_for_together_start_in_order_and_spaced_out() -> None:
    clock = _Clock()
    gate = YoutubeGate(clock, clock.sleep)
    started: list[tuple[str, float]] = []

    async def start(song: str) -> None:
        async with gate.turn():
            started.append((song, clock.now - 1000.0))

    async def run() -> None:
        await asyncio.gather(*(start(song) for song in "abc"))

    asyncio.run(run())
    assert started == [("a", 0), ("b", SONG_INTERVAL_SEC), ("c", 2 * SONG_INTERVAL_SEC)]


async def _take_turn(gate: YoutubeGate) -> None:
    async with gate.turn():
        pass


def test_songs_cancelled_while_waiting_use_up_no_turn() -> None:
    clock = _Clock()
    gate = YoutubeGate(clock, clock.sleep)

    async def run() -> None:
        await _take_turn(gate)
        waiting = [asyncio.create_task(_take_turn(gate)) for _ in range(4)]
        await asyncio.sleep(0)
        for task in waiting:
            task.cancel()
        await asyncio.gather(*waiting, return_exceptions=True)
        await _take_turn(gate)

    asyncio.run(run())
    assert clock.now - 1000.0 == SONG_INTERVAL_SEC


def test_a_refusal_turns_away_songs_already_waiting() -> None:
    clock = _Clock()

    async def refused_meanwhile(_: float) -> None:
        gate.refused()

    gate = YoutubeGate(clock, refused_meanwhile)

    async def run() -> None:
        await _take_turn(gate)
        with pytest.raises(YoutubePaused):
            await _take_turn(gate)

    asyncio.run(run())


def test_pauses_grow_while_refused_and_start_over_once_answered() -> None:
    clock = _Clock()
    gate = YoutubeGate(clock, clock.sleep)
    pauses = []
    for _ in range(4):
        pauses.append(gate.refused().retry_in_sec)
        assert gate.refused().retry_in_sec == pauses[-1]
        # A song that was under way when the pause began.
        gate.answered()
        clock.now += pauses[-1]
    assert pauses == [FIRST_PAUSE_SEC, 2 * FIRST_PAUSE_SEC, MAX_PAUSE_SEC, MAX_PAUSE_SEC]
    gate.answered()
    assert gate.refused().retry_in_sec == FIRST_PAUSE_SEC


@pytest.mark.parametrize(
    ("message", "refusal"),
    [
        ("Sign in to confirm you’re not a bot. This helps protect our community.", True),
        ("Sign in to confirm you're not a bot.", True),
        ("The current session has been rate-limited by YouTube for up to an hour.", True),
        ("unable to download webpage: HTTP Error 429: Too Many Requests", True),
        ("Video unavailable. This video is private", False),
        ("Sign in to confirm your age.", False),
    ],
)
def test_tells_a_refusal_from_a_video_that_fails(message: str, refusal: bool) -> None:
    assert is_refusal(message) is refusal
