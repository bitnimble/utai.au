"""When the backend may next ask YouTube for a song."""
from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager

log = logging.getLogger(__name__)

SONG_INTERVAL_SEC = 20.0
FIRST_PAUSE_SEC = 15 * 60.0
# YouTube's own message puts a rate limit at "up to an hour".
MAX_PAUSE_SEC = 60 * 60.0

_REFUSAL = re.compile(r"confirm you.{1,2}re not a bot|rate-limited|HTTP Error 429|Too Many Requests", re.I)


def is_refusal(message: str) -> bool:
    """Whether yt-dlp's `message` is YouTube turning us away, rather than one video failing."""
    return _REFUSAL.search(message) is not None


class YoutubePaused(RuntimeError):
    def __init__(self, retry_in_sec: float) -> None:
        super().__init__("YouTube is refusing downloads for now.")
        self.retry_in_sec = retry_in_sec


class YoutubeGate:
    def __init__(
        self,
        now: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._now = now
        self._sleep = sleep
        self._turns = asyncio.Lock()
        self._next_turn_at = 0.0
        self._paused_until = 0.0
        self._pause_sec = FIRST_PAUSE_SEC

    @asynccontextmanager
    async def turn(self) -> AsyncGenerator[None]:
        """Wait for a song's turn, and keep the next song from its own until this one's is left.
        Raises YoutubePaused if YouTube is refusing us, or starts to while waiting."""
        self.check()
        async with self._turns:
            self.check()
            wait_sec = self._next_turn_at - self._now()
            if wait_sec > 0:
                await self._sleep(wait_sec)
                self.check()
            # Only now, so that a song cancelled while waiting uses up no turn.
            self._next_turn_at = self._now() + SONG_INTERVAL_SEC
            yield

    def check(self) -> None:
        """Raises YoutubePaused if YouTube is refusing us."""
        if self._now() < self._paused_until:
            raise YoutubePaused(self._paused_until - self._now())

    def refused(self) -> YoutubePaused:
        # Songs already under way when the pause began are refused too, and mustn't lengthen it.
        if self._now() >= self._paused_until:
            self._paused_until = self._now() + self._pause_sec
            log.warning("YouTube is refusing downloads; asking again in %.0f min", self._pause_sec / 60)
            self._pause_sec = min(self._pause_sec * 2, MAX_PAUSE_SEC)
        return YoutubePaused(self._paused_until - self._now())

    def answered(self) -> None:
        # An answer during a pause is to a question asked before it.
        if self._now() >= self._paused_until:
            self._pause_sec = FIRST_PAUSE_SEC
