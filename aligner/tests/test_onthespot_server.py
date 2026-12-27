from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from app.music.onthespot_server import PatchError, patch_downloader, patch_web, set_download_dir

# The shapes of OnTheSpot's downloader.py and web.py the patches target (see the pinned
# commit in pyproject's `onthespot` group).
DOWNLOADER = '''
class DownloadWorker:
    def run(self, item, downloaded, total_size, ydl_opts, item_service):
        for chunk in []:
            if self.gui:
                self.progress.emit(item, self.tr("Downloading"), int((downloaded / total_size) * 100))
        if item_service == "tidal":
            default_format = '.flac'
        elif item_service == "youtube_music":
            default_format = '.m4a'
            bitrate = "128k"
            ydl_opts['format'] = 'bestaudio[ext=m4a]'
        if self.gui:
            ydl_opts['progress_hooks'] = [lambda d: self.yt_dlp_progress_hook(item, d)]
        default_format = '.m4a'
        try:
            if item_service == "deezer":
                logger.info(f"Deezer download attempts failed: {file.status_code}")
                item['item_status'] = "Failed"
            raise RuntimeError("no formats")
        except RuntimeError as e:
            item['item_status'] = 'Failed'
'''

WEB = '''
import os, subprocess, sys, threading, time

pending_lock = download_queue_lock = threading.Lock()
pending, download_queue = {}, {}


class QueueWorker:
    def run(self):
        while True:
            try:
                if pending:
                    local_id = next(iter(pending))
                    with pending_lock:
                        item = pending.pop(local_id)
                    item_metadata = look_up(item)
                    if item_metadata:
                        with download_queue_lock:
                            download_queue[local_id] = {
                                'local_id': local_id,
                                'available': True,
                                'item_status': 'Waiting',
                            }
                else:
                    time.sleep(0.2)
            except Exception as e:
                with pending_lock:
                    pending[local_id] = item


def restart(path):
    with open(path, 'w') as file:
        for local_id, item in download_queue.items():
            file.write(item['item_url'] + '\\n')
    subprocess.Popen([sys.executable, '-m', 'onthespot.web'] + (sys.argv[1:]))
    os._exit(0)
'''


def _patched_web() -> dict[str, Any]:
    namespace: dict[str, Any] = {}
    exec(compile(patch_web(WEB), "web.py", "exec"), namespace)
    return namespace


def _refused(_item: object) -> None:
    raise RuntimeError("Sign in to confirm you’re not a bot.")


@pytest.mark.parametrize(
    ("look_up", "error"),
    [
        (_refused, "Sign in to confirm you’re not a bot."),
        (lambda _item: None, "The service has no such track."),
    ],
)
def test_a_failed_lookup_is_listed_as_failed_and_not_looked_up_again(look_up, error, monkeypatch):
    web = _patched_web()
    web["pending"]["v1-0"] = {
        "local_id": "v1-0",
        "item_service": "youtube_music",
        "item_type": "track",
        "item_id": "v1",
        "parent_category": "track",
    }

    class NothingPending(BaseException):
        pass

    def idle(_sec: float) -> None:
        raise NothingPending

    web["look_up"] = look_up
    monkeypatch.setattr(web["time"], "sleep", idle)
    with pytest.raises(NothingPending):
        web["QueueWorker"]().run()

    assert web["pending"] == {}
    entry = web["download_queue"]["v1-0"]
    assert (entry["item_id"], entry["item_status"], entry["error"]) == ("v1", "Failed", error)


def test_a_restart_queues_only_unfinished_items_and_leaves_starting_again_to_its_supervisor(tmp_path, monkeypatch):
    web = _patched_web()
    finished = ("Downloaded", "Already Exists", "Failed", "Cancelled", "Unavailable", "Deleted")
    for status in (*finished, "Waiting", "Downloading", "Converting"):
        web["download_queue"][status] = {"item_url": f"u-{status}", "item_status": status}
    calls: list[str] = []
    monkeypatch.setattr(web["subprocess"], "Popen", lambda *_: calls.append("spawn"))
    monkeypatch.setattr(web["os"], "_exit", lambda code: calls.append(f"exit {code}"))

    web["restart"](tmp_path / "queue.txt")

    assert (tmp_path / "queue.txt").read_text() == "u-Waiting\nu-Downloading\nu-Converting\n"
    assert calls == ["exit 0"]


@pytest.mark.parametrize(
    ("service", "error"), [("tidal", "no formats"), ("deezer", "Deezer answered HTTP 403")]
)
def test_a_failed_download_says_why(service: str, error: str):
    namespace: dict[str, Any] = {"file": SimpleNamespace(status_code=403)}
    exec(compile(patch_downloader(DOWNLOADER), "downloader.py", "exec"), namespace)
    item: dict[str, Any] = {}
    worker = namespace["DownloadWorker"]()
    worker.gui = False
    worker.run(item, 0, 0, {}, service)
    assert item == {"item_status": "Failed", "error": error}


def test_youtube_music_takes_best_audio_and_nothing_else_changes_format():
    patched = patch_downloader(DOWNLOADER)
    assert "default_format = '.webm'\n            bitrate" in patched
    assert "ydl_opts['format'] = 'bestaudio'\n" in patched
    assert patched.count("default_format = '.m4a'") == 1


def test_headless_worker_reports_progress():
    patched = patch_downloader(DOWNLOADER)
    assert "if total_size:\n                item['progress'] = min(98, int((downloaded / total_size) * 100))" in patched
    assert "self.yt_dlp_progress_hook(item, d) if self.gui else _headless_ytdlp_progress(item, d)" in patched
    assert "def _headless_ytdlp_progress(item, d):" in patched
    compile(patched, "downloader.py", "exec")


def test_an_upstream_change_fails_loudly():
    with pytest.raises(PatchError):
        patch_downloader(DOWNLOADER.replace("if self.gui:\n            ydl_opts", "if True:\n            ydl_opts"))
    with pytest.raises(PatchError):
        patch_downloader(DOWNLOADER.replace("'bestaudio[ext=m4a]'", "'bestaudio'"))
    with pytest.raises(PatchError):
        patch_web(WEB.replace("pending[local_id] = item", "pending.update({local_id: item})"))


@pytest.mark.skipif(importlib.util.find_spec("onthespot") is None, reason="onthespot group not installed")
def test_patches_apply_to_the_installed_onthespot():
    spec = importlib.util.find_spec("onthespot.downloader")
    assert spec is not None and spec.origin is not None
    patched = patch_downloader(Path(spec.origin).read_text(encoding="utf-8"))
    compile(patched, spec.origin, "exec")
    assert patched.count("default_format = '.webm'") == 1
    assert patched.count("def _headless_ytdlp_progress(") == 1
    assert "else _headless_ytdlp_progress(item, d)" in patched
    web = importlib.util.find_spec("onthespot.web")
    assert web is not None and web.origin is not None
    compile(patch_web(Path(web.origin).read_text(encoding="utf-8")), web.origin, "exec")


def test_download_dir_is_written_into_an_existing_config(tmp_path):
    (tmp_path / "otsconfig.json").write_text(json.dumps({"accounts": [{"uuid": "a"}]}))
    set_download_dir(tmp_path, tmp_path / "dl")
    config = json.loads((tmp_path / "otsconfig.json").read_text())
    assert config == {
        "accounts": [{"uuid": "a"}],
        "audio_download_path": str(tmp_path / "dl"),
        "video_download_path": str(tmp_path / "dl" / "video"),
    }
