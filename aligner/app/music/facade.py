"""Transport-agnostic music-source core.

Wraps OnTheSpot with the behaviour its raw HTTP API doesn't provide:

- cross-service search that merges results in the user's priority order
  (OnTheSpot searches one *active* account at a time, so we switch + query per
  service and merge);
- a fetch state machine over OnTheSpot's download queue (enqueue -> poll status
  -> stream the finished file);
- non-secret prefs (service priority) persisted separately from OnTheSpot's
  own config, which keeps the credentials.

The facade knows nothing about FastAPI; `routes.py` adapts it to HTTP. Its
collaborators are injected as Protocols so unit tests run without a live
OnTheSpot: `OnTheSpotApi` (actions), `AccountPool` (OnTheSpot's account list,
read from its config), and `YoutubeMusicSearch` (OnTheSpot's own YouTube Music
search is plain YouTube search, talk-show clips and all).
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import subprocess
import tempfile
import threading
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, Protocol

from app.backend_files import backend_file
from app.config import settings
from app.pipeline.audio_io import encode_transparent_opus
from app.song_cache import held_download, song_id_for_source, store_file, touch_song_dir

from .models import (
    AddAccountRequest,
    AddAccountResult,
    MusicConfig,
    MusicState,
    ServiceInfo,
    TrackResult,
)
from .onthespot_client import OnTheSpotApi
from .spotify_oauth import SpotifyOAuth, SpotifyOAuthUnavailable
from .youtube_music import SERVICE as YOUTUBE_MUSIC
from .youtube_music import YoutubeMusicSearch, rank_by_query

log = logging.getLogger(__name__)

# Music services we surface, with how each authenticates. OnTheSpot supports
# more (crunchyroll, etc.); this list is the music-relevant subset the settings
# dialog offers, ordered as a sensible default priority.
SERVICE_CATALOG: list[ServiceInfo] = [
    ServiceInfo(id="tidal", label="Tidal", authKind="interactive"),
    ServiceInfo(id="qobuz", label="Qobuz", authKind="credentials"),
    ServiceInfo(id="deezer", label="Deezer", authKind="token", tokenLabel="ARL"),
    ServiceInfo(id="spotify", label="Spotify", authKind="oauth"),
    ServiceInfo(
        id="apple_music", label="Apple Music", authKind="token",
        tokenLabel="media-user-token",
    ),
    ServiceInfo(id="soundcloud", label="SoundCloud", authKind="token", tokenLabel="OAuth token"),
    ServiceInfo(id="youtube_music", label="YouTube Music", authKind="anonymous"),
]
_CATALOG_BY_ID: dict[str, ServiceInfo] = {s.id: s for s in SERVICE_CATALOG}

# OnTheSpot download-queue `item_status` values (from downloader.py). A fetch
# ends when the item reaches one of these; anything else is an in-progress stage.
DONE_STATUSES = frozenset({"Downloaded", "Already Exists"})
FAIL_STATUSES = frozenset({"Failed", "Cancelled", "Unavailable"})

_UPLOADER_TITLED_SERVICES = frozenset({"soundcloud", YOUTUBE_MUSIC})

_YTDLP_ERROR_PREFIX = re.compile(r"^ERROR: (?:\[\S+\] \S+: )?")

_MAX_HELD_NAME_BYTES = 150
_LOSSLESS_SUFFIXES = frozenset({".flac", ".wav", ".aif", ".aiff"})

# Only whole tracks are fetchable song sources; albums / artists / playlists in
# the raw results are dropped from what we hand the UI.
_TRACK_TYPE = "track"

_CONTENT_TYPE_BY_FORMAT = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "flac": "audio/flac",
    "ogg": "audio/ogg",
    "opus": "audio/opus",
    "webm": "audio/webm",
    "wav": "audio/wav",
}


class AccountPool(Protocol):
    """OnTheSpot's configured accounts, in list order (order == the index
    `active_account_number` selects). Each entry is a dict with at least
    `service` and `uuid`."""

    def accounts(self) -> list[dict[str, Any]]: ...
    def append_account(self, entry: dict[str, Any]) -> None: ...


class SearchFailed(RuntimeError):
    pass


class MusicFacade:
    def __init__(
        self,
        client: OnTheSpotApi,
        pool: AccountPool,
        state_path: Path,
        youtube_music: YoutubeMusicSearch,
    ) -> None:
        self._client = client
        self._pool = pool
        self._youtube_music = youtube_music
        self._state_path = state_path
        self._state = self._load_state()
        self._spotify_oauth = SpotifyOAuth()
        # OnTheSpot searches / parses with a single active account, so switching
        # it (per-service search, fetch enqueue) is serialized to avoid two
        # requests racing the shared `active_account_number`.
        self._active_lock = asyncio.Lock()
        self._adopt_lock = threading.Lock()

    # --- services / config ------------------------------------------------

    def services(self) -> list[ServiceInfo]:
        """The service catalog with `configured` + the account `uuid` reflecting
        whether OnTheSpot has a REAL account for each. OnTheSpot seeds default
        no-login placeholder accounts (`public_deezer`, `public_soundcloud`, …)
        on a fresh install; those aren't user sign-ins, so they don't count as
        configured. Anonymous services (YouTube Music) need no login and are
        always available."""
        real = [acc for acc in self._pool.accounts() if not _is_placeholder(acc)]
        configured = {acc.get("service") for acc in real if isinstance(acc.get("service"), str)}
        uuid_by_service: dict[str, str] = {}
        for acc in real:
            svc, uid = acc.get("service"), acc.get("uuid")
            if isinstance(svc, str) and isinstance(uid, str) and svc not in uuid_by_service:
                uuid_by_service[svc] = uid
        return [
            s.model_copy(
                update={
                    "configured": s.authKind == "anonymous" or s.id in configured,
                    "accountUuid": uuid_by_service.get(s.id),
                }
            )
            for s in SERVICE_CATALOG
        ]

    def configured_services(self) -> set[str]:
        return {s.id for s in self.services() if s.configured}

    def get_config(self) -> MusicConfig:
        return self._effective_config()

    def set_config(
        self, *, priority: list[str] | None = None, include_youtube_search: bool | None = None
    ) -> MusicConfig:
        cfg = self._state.config
        if priority is not None:
            # Keep only known services; drop unknowns silently so a stale client
            # can't wedge the order.
            cfg.priority = [s for s in priority if s in _CATALOG_BY_ID]
        if include_youtube_search is not None:
            cfg.includeYoutubeSearch = include_youtube_search
        self._save_state()
        return self._effective_config()

    # --- accounts ---------------------------------------------------------

    async def add_account(self, req: AddAccountRequest) -> AddAccountResult:
        svc = _CATALOG_BY_ID.get(req.service)
        if svc is None:
            return AddAccountResult(status="error", message=f"Unknown service {req.service!r}.")

        # Spotify / Tidal use an OAuth / device login OnTheSpot's headless web
        # API doesn't expose; the user finishes it in OnTheSpot's own web UI,
        # which the dev harness serves on its own origin. The HTTP route fills in
        # the absolute `authUrl` (it needs the request host); the facade stays
        # transport-agnostic.
        if svc.authKind == "interactive":
            return AddAccountResult(
                status="interactive_required",
                message=(
                    f"{svc.label} needs an interactive login. Sign in in the OnTheSpot "
                    "tab that opens, then reload this dialog."
                ),
            )

        payload = self._add_account_payload(svc, req)
        if payload is None:
            return AddAccountResult(
                status="error", message=f"{svc.label} requires its credentials/token."
            )
        try:
            if svc.authKind == "anonymous":
                await self._seed_anonymous(svc.id)
            else:
                await self._client.add_account(payload)
        except Exception as exc:  # noqa: BLE001 - surface any OnTheSpot failure as a result
            log.warning("add_account(%s) failed: %s", svc.id, exc)
            return AddAccountResult(
                status="error",
                message=f"OnTheSpot rejected the {svc.label} account: {exc}",
            )
        return AddAccountResult(status="added")

    async def remove_account(self, uuid: str) -> None:
        await self._client.remove_account(uuid)

    def spotify_oauth_start(self) -> tuple[str, str]:
        """(session_id, auth_url) for the Spotify paste-a-code login. Raises
        SpotifyOAuthUnavailable if librespot isn't installed."""
        return self._spotify_oauth.start()

    async def spotify_oauth_complete(self, session_id: str, code: str) -> AddAccountResult:
        """Finish the Spotify login from a pasted code / redirect URL: exchange
        it, log in via librespot, and write the account into OnTheSpot's config."""
        try:
            account = await asyncio.to_thread(self._spotify_oauth.complete, session_id, code)
        except SpotifyOAuthUnavailable as exc:
            return AddAccountResult(status="error", message=str(exc))
        except Exception as exc:  # noqa: BLE001 - surface any librespot / Spotify failure as a result
            log.warning("spotify oauth complete failed: %s", exc)
            return AddAccountResult(status="error", message=f"Spotify sign-in failed: {exc}")
        self._pool.append_account(account)
        await self._client.restart()
        return AddAccountResult(status="added")

    # --- search -----------------------------------------------------------

    async def search(self, query: str) -> list[TrackResult]:
        """Query every configured service and merge, ranked by the user's
        priority order (then by each service's own result order)."""
        query = query.strip()
        if not query:
            return []
        services = self._search_services()
        await self._ensure_anonymous_seeded(services)
        merged: list[TrackResult] = []
        failures: list[Exception] = []
        for service in services:
            try:
                merged.extend(await self._search_service(service, query))
            except Exception as exc:  # noqa: BLE001 - one service failing must not sink the search
                log.warning("search on %s failed: %s", service, exc)
                failures.append(exc)
        if failures and len(failures) == len(services):
            raise SearchFailed(f"No music service could be searched: {failures[0]}")
        return merged

    async def _search_service(self, service: str, query: str) -> list[TrackResult]:
        if service != YOUTUBE_MUSIC:
            return await self._search_onthespot(service, query)
        results = await self._youtube_music.search(query)
        if self._state.config.includeYoutubeSearch:
            # OnTheSpot's own "YouTube Music" search is plain YouTube search.
            listed = {r.id for r in results}
            results += [r for r in await self._search_onthespot(service, query) if r.id not in listed]
        return rank_by_query(results, query)

    async def _search_onthespot(self, service: str, query: str) -> list[TrackResult]:
        index = self._index_for_service(service)
        if index is None:
            return []
        async with self._active_lock:
            await self._client.set_active_account(index)
            raw = await self._client.search(query)
        return _normalize_results(raw, service)

    # --- fetch ------------------------------------------------------------

    async def fetch(
        self, source_url: str, service: str | None = None, item_id: str | None = None
    ) -> AsyncIterator[dict[str, Any]]:
        """Enqueue `source_url` in OnTheSpot and stream progress events until the
        download finishes. Yields NDJSON-ready dicts: `running` (with a 0..1
        `frac`), then a terminal `result` (carrying the audio ref) or `error`.

        `item_id` (the search result's OnTheSpot id) is the stable key for
        finding the queue entry; `source_url` is the fallback.

        The active-account switch + enqueue are the only part that needs the
        lock; the poll loop runs unlocked so a search can proceed during a
        download."""
        song_id = song_id_for_source(source_url)
        held = held_download(song_id)
        if held is not None:
            yield _held_result(song_id, held)
            return

        try:
            async with self._active_lock:
                if service is not None:
                    index = self._index_for_service(service)
                    if index is not None:
                        await self._client.set_active_account(index)
                # Keep each service's original stream: OnTheSpot otherwise
                # re-encodes everything to its default mp3, lossy-on-lossy.
                await self._client.update_settings({"raw_media_download": True})
                # OnTheSpot keeps failed entries; an earlier try's isn't this one's answer.
                already_failed = {
                    local_id
                    for local_id, item in (await self._client.download_queue()).items()
                    if item.get("item_status") in FAIL_STATUSES
                }
                await self._client.parse_url(source_url)
        except Exception as exc:  # noqa: BLE001
            yield _error(f"Could not start the download: {exc}")
            return

        yield {"type": "running", "stage": "queued", "frac": 0.0}

        deadline = time.monotonic() + settings.music_fetch_timeout_sec
        while time.monotonic() < deadline:
            try:
                queue = await self._client.download_queue()
            except Exception as exc:  # noqa: BLE001
                yield _error(f"Lost contact with OnTheSpot: {exc}")
                return
            # A restart of OnTheSpot numbers its entries afresh, so an id counts only while it's still failed.
            already_failed = {k for k in already_failed if queue.get(k, {}).get("item_status") in FAIL_STATUSES}
            queue = {k: v for k, v in queue.items() if k not in already_failed}
            local_id, item = _find_queue_item(queue, source_url, item_id)
            if item is None:
                # A concurrent fetch of this track may have adopted its file already.
                held = held_download(song_id)
                if held is not None:
                    yield _held_result(song_id, held)
                    return
            else:
                status = str(item.get("item_status") or "")
                if status in DONE_STATUSES:
                    yield await self._finished_download(song_id, local_id, item)
                    return
                if status in FAIL_STATUSES:
                    reason = _YTDLP_ERROR_PREFIX.sub("", str(item.get("error") or ""))
                    yield _error(reason or f"Download {status.lower()}.")
                    return
                frac = _clamp_frac((item.get("progress") or 0) / 100.0)
                yield {"type": "running", "stage": status or "downloading", "frac": frac}
            await asyncio.sleep(settings.music_poll_interval_sec)

        yield _error("Timed out waiting for the download to finish.")

    def stream_download(self, local_id: str) -> Any:
        """Async context manager over OnTheSpot's file response, for the
        `/music/audio/<local_id>` proxy."""
        return self._client.stream_download(local_id)

    async def aclose(self) -> None:
        await self._client.aclose()

    # --- internals --------------------------------------------------------

    async def _finished_download(self, song_id: str, local_id: str, item: dict[str, Any]) -> dict[str, Any]:
        held = await asyncio.to_thread(self._adopt_download, song_id, item)
        return _result(local_id, item) if held is None else _held_result(song_id, held)

    def _adopt_download(self, song_id: str, item: dict[str, Any]) -> Path | None:
        """The track in its song's folder, moved there if this backend shares
        OnTheSpot's downloads; None if it stays with OnTheSpot."""
        # A thread's lock, not asyncio's: a cancelled fetch's move carries on, and the next must wait for it.
        with self._adopt_lock:
            held = held_download(song_id)
            if held is not None:
                return held
            src = _shared_download(item)
            if src is None:
                return None
            name = _download_filename(item).encode()[:_MAX_HELD_NAME_BYTES].decode(errors="ignore")
            folder = touch_song_dir(song_id) / "download"
            try:
                return _store_download(src, folder, name)
            except OSError:
                log.warning("could not move %s into its song's folder", src, exc_info=True)
                return None

    def _effective_config(self) -> MusicConfig:
        """The stored config with every catalog service present exactly once in
        `priority` (stored order first, then any catalog default not yet seen),
        so the UI always has a complete picture."""
        cfg = self._state.config
        seen = [s for s in cfg.priority if s in _CATALOG_BY_ID]
        for s in SERVICE_CATALOG:
            if s.id not in seen:
                seen.append(s.id)
        return cfg.model_copy(update={"priority": seen})

    def _search_services(self) -> list[str]:
        """Every connected (configured) service, in priority order, search
        queries them all, there's no per-service opt-out. A service without a
        usable account is dropped here; `_index_for_service` skips it too."""
        configured = self.configured_services()
        return [s for s in self._effective_config().priority if s in configured]

    async def _ensure_anonymous_seeded(self, services: list[str]) -> None:
        """Seed the public account for any anonymous service in `services` that
        lacks one, so search can select it. Anonymous services need no login but
        DO need an account row in OnTheSpot's pool; OnTheSpot may or may not ship
        one, so this makes them self-sufficient with no UI step. Idempotent (the
        row is keyed on uuid); restarts OnTheSpot once if it added anything."""
        added = False
        for svc_id in services:
            svc = _CATALOG_BY_ID.get(svc_id)
            if svc is None or svc.authKind != "anonymous":
                continue
            if self._index_for_service(svc_id) is None:
                self._pool.append_account(_anonymous_account(svc_id))
                added = True
        if added:
            await self._client.restart()

    async def _seed_anonymous(self, service: str) -> None:
        """Seed one anonymous service's public account + restart OnTheSpot to
        load it. OnTheSpot's headless web API has no add-route for these, so the
        account is written straight into its config."""
        self._pool.append_account(_anonymous_account(service))
        await self._client.restart()

    def _index_for_service(self, service: str) -> int | None:
        """The active-account index OnTheSpot should search/parse with for this
        service. Prefer a real user account over OnTheSpot's placeholder public
        one, falling back to the placeholder (YouTube Music only ever has it)."""
        fallback: int | None = None
        for i, acc in enumerate(self._pool.accounts()):
            if acc.get("service") != service:
                continue
            if _is_placeholder(acc):
                if fallback is None:
                    fallback = i
                continue
            return i
        return fallback

    def _add_account_payload(self, svc: ServiceInfo, req: AddAccountRequest) -> dict[str, Any] | None:
        if svc.authKind == "anonymous":
            return {"service": svc.id}
        if svc.authKind == "token":
            if not req.token:
                return None
            # OnTheSpot's add_account reads the single token from `password`.
            return {"service": svc.id, "password": req.token}
        if svc.authKind == "credentials":
            if not req.email or not req.password:
                return None
            return {"service": svc.id, "email": req.email, "password": req.password}
        return None

    def _load_state(self) -> MusicState:
        try:
            raw = self._state_path.read_text(encoding="utf-8")
        except OSError:
            return MusicState()
        try:
            return MusicState.model_validate_json(raw)
        except ValueError:
            log.warning("music state at %s is corrupt; starting fresh", self._state_path)
            return MusicState()

    def _save_state(self) -> None:
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            self._state_path.write_text(
                self._state.model_dump_json(indent=2), encoding="utf-8"
            )
        except OSError as exc:
            # Non-fatal: the in-memory state still serves the session.
            log.warning("could not persist music state to %s: %s", self._state_path, exc)


# --- module helpers (pure, unit-tested directly) --------------------------


def _is_placeholder(acc: dict[str, Any]) -> bool:
    """OnTheSpot's default no-login accounts (uuid `public_*`), seeded on a fresh
    install, present but not a real user sign-in."""
    uuid = acc.get("uuid")
    return isinstance(uuid, str) and uuid.startswith("public_")


def _anonymous_account(service: str) -> dict[str, Any]:
    """OnTheSpot's no-login public account row for an anonymous service."""
    return {"uuid": f"public_{service}", "service": service, "active": True}


def _normalize_results(raw: list[dict[str, Any]], service_fallback: str) -> list[TrackResult]:
    out: list[TrackResult] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        if (item.get("item_type") or _TRACK_TYPE) != _TRACK_TYPE:
            continue
        track = _normalize_one(item, service_fallback)
        if track is not None:
            out.append(track)
    return out


def _normalize_one(item: dict[str, Any], service_fallback: str) -> TrackResult | None:
    item_id = item.get("item_id")
    source_url = item.get("item_url")
    if not item_id or not source_url:
        return None
    service = str(item.get("item_service") or service_fallback)
    return TrackResult(
        id=str(item_id),
        service=service,
        title=str(item.get("item_name") or "(unknown title)"),
        artists=str(item.get("item_by") or ""),
        album=_opt_str(item.get("item_album")),
        durationSec=_opt_seconds(item.get("item_duration")),
        coverUrl=_opt_str(item.get("item_thumbnail_url") or item.get("item_thumbnail")),
        sourceUrl=str(source_url),
        uploaderTitled=service in _UPLOADER_TITLED_SERVICES,
    )


def _find_queue_item(
    queue: dict[str, dict[str, Any]], source_url: str, item_id: str | None = None
) -> tuple[str, dict[str, Any] | None]:
    """The queue entry for this fetch, matched by OnTheSpot item_id (stable) or,
    failing that, item_url (OnTheSpot may normalize the URL on enqueue, so the id
    is the primary key). If the same item was enqueued more than once, prefer the
    most recently added (largest local_id). Returns (local_id, item) or
    ("", None) when it hasn't appeared yet."""

    def is_match(item: dict[str, Any]) -> bool:
        if item.get("item_url") == source_url:
            return True
        return item_id is not None and str(item.get("item_id")) == item_id

    matches = [
        (local_id, item)
        for local_id, item in queue.items()
        if isinstance(item, dict) and is_match(item) and not _moved_away(item)
    ]
    if not matches:
        return "", None
    # OnTheSpot's ids are `<item_id>-<n>`, counting up per enqueue of that item.
    local_id, item = max(matches, key=lambda kv: _as_int(kv[0].rsplit("-", 1)[-1]))
    return local_id, item


def _moved_away(item: dict[str, Any]) -> bool:
    """A finished entry whose file has since been adopted (and maybe evicted): it
    stays in OnTheSpot's queue, and a re-download is a new entry."""
    path = item.get("file_path")
    downloads = settings.music_download_dir
    if not isinstance(path, str) or downloads is None or item.get("item_status") not in DONE_STATUSES:
        return False
    file = Path(path).resolve()
    return file.is_relative_to(downloads.resolve()) and not file.is_file()


def _store_download(src: Path, folder: Path, name: str) -> Path:
    if src.suffix.lower() in _LOSSLESS_SUFFIXES:
        with tempfile.TemporaryDirectory(prefix="utai_download_") as scratch:
            encoded = Path(scratch) / "track.opus"
            try:
                encode_transparent_opus(src, encoded)
            except (subprocess.CalledProcessError, OSError, RuntimeError):
                log.warning("could not compress %s", src, exc_info=True)
            else:
                dest = folder / f"{name}.opus"
                store_file(dest, encoded)
                # Still open on Windows: the track is held by now, so this mustn't fail the fetch.
                with contextlib.suppress(OSError):
                    src.unlink()
                return dest
    dest = folder / f"{name}{src.suffix}"
    store_file(dest, src)
    return dest


def _shared_download(item: dict[str, Any]) -> Path | None:
    """The finished item's file, if it's in OnTheSpot's downloads as this process sees them."""
    path = item.get("file_path")
    downloads = settings.music_download_dir
    if not isinstance(path, str) or downloads is None:
        return None
    file = backend_file(path)
    return file if file is not None and file.is_relative_to(downloads.resolve()) else None


def _held_result(song_id: str, path: Path) -> dict[str, Any]:
    return {
        "type": "result",
        "audio": {
            "path": f"music/songs/{song_id}/download",
            "serverPath": str(path),
            "filename": path.stem,
            "contentType": content_type_for_path(str(path)),
        },
    }


def _result(local_id: str, item: dict[str, Any]) -> dict[str, Any]:
    audio: dict[str, Any] = {
        "path": f"music/audio/{local_id}",
        "filename": _download_filename(item),
        "contentType": _content_type_for(item),
    }
    file_path = item.get("file_path")
    server_path = backend_file(file_path) if isinstance(file_path, str) else None
    if server_path is not None:
        audio["serverPath"] = str(server_path)
    return {
        "type": "result",
        "audio": audio,
        "meta": {
            "title": item.get("item_name"),
            "artists": item.get("item_by"),
            "service": item.get("item_service"),
        },
    }


def _download_filename(item: dict[str, Any]) -> str:
    name = str(item.get("item_name") or "track").strip() or "track"
    safe = "".join(c if c.isalnum() or c in " ._-" else "_" for c in name).strip()
    return safe or "track"


def _content_type_for(item: dict[str, Any]) -> str:
    path = item.get("file_path")
    return content_type_for_path(path) if isinstance(path, str) else "application/octet-stream"


def content_type_for_path(path: str) -> str:
    if "." in path:
        ext = path.rsplit(".", 1)[-1].lower()
        if ext in _CONTENT_TYPE_BY_FORMAT:
            return _CONTENT_TYPE_BY_FORMAT[ext]
    return "application/octet-stream"


def _error(message: str) -> dict[str, Any]:
    return {"type": "error", "message": message}


def _clamp_frac(value: float) -> float:
    if value != value:  # NaN
        return 0.0
    return min(1.0, max(0.0, value))


def _opt_str(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _opt_seconds(value: Any) -> float | None:
    """OnTheSpot durations are usually milliseconds (ints) for the lossless
    services; fall back to None on anything non-numeric. Values under 1000 are
    treated as already-seconds (some services report seconds)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value <= 0:
        return None
    return float(value) / 1000.0 if value >= 1000 else float(value)


def _as_int(value: str) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
