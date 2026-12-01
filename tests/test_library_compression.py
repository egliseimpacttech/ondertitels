from io import StringIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend import library, main


def test_replace_file_from_path_preserves_library_metadata(monkeypatch, tmp_path):
    file_id = "video-id"
    target_path = tmp_path / file_id
    target_path.write_bytes(b"original video")
    compressed_path = tmp_path / "compressed.mp4"
    compressed_path.write_bytes(b"smaller")
    file_info = {
        "name": "sermon.mp4",
        "type": "video",
        "folder": "sermons",
        "size": len(b"original video"),
        "cinema_public": True,
        "cinema_title": "Sunday service",
    }
    index = {"files": {file_id: file_info}, "folders": {}}
    saved_indexes = []

    monkeypatch.setattr(library, "_use_gcs", lambda: False)
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_save_index", lambda saved: saved_indexes.append(saved.copy()))
    monkeypatch.setattr(library, "_local_file_path", lambda _file_id: target_path)
    monkeypatch.setattr(library, "_ensure_storage_capacity", lambda _size: None)

    size = library.replace_file_from_path(file_id, compressed_path, target_path)

    assert size == len(b"smaller")
    assert target_path.read_bytes() == b"smaller"
    assert not compressed_path.exists()
    assert file_info == {
        "name": "sermon.mp4",
        "type": "video",
        "folder": "sermons",
        "size": len(b"smaller"),
        "cinema_public": True,
        "cinema_title": "Sunday service",
    }
    assert saved_indexes


def test_replace_file_from_path_keeps_original_when_index_save_fails(monkeypatch, tmp_path):
    file_id = "video-id"
    target_path = tmp_path / file_id
    target_path.write_bytes(b"original")
    compressed_path = tmp_path / "compressed.mp4"
    compressed_path.write_bytes(b"small")
    file_info = {"name": "sermon.mp4", "type": "video", "size": len(b"original")}
    index = {"files": {file_id: file_info}, "folders": {}}
    save_count = {"value": 0}

    def fail_first_save(_index):
        save_count["value"] += 1
        if save_count["value"] == 1:
            raise OSError("index unavailable")

    monkeypatch.setattr(library, "_use_gcs", lambda: False)
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_save_index", fail_first_save)
    monkeypatch.setattr(library, "_local_file_path", lambda _file_id: target_path)
    monkeypatch.setattr(library, "_ensure_storage_capacity", lambda _size: None)

    with pytest.raises(OSError, match="index unavailable"):
        library.replace_file_from_path(file_id, compressed_path, target_path)

    assert target_path.read_bytes() == b"original"
    assert file_info["size"] == len(b"original")
    assert compressed_path.read_bytes() == b"small"
    assert save_count["value"] == 1


@pytest.mark.asyncio
async def test_compress_library_video_rejects_non_mp4(monkeypatch):
    monkeypatch.setattr(
        main.library,
        "get_file_entry",
        lambda _file_id: {"name": "sermon.mkv", "type": "video"},
    )

    with pytest.raises(HTTPException) as exc_info:
        await main.compress_library_video("video-id")

    assert exc_info.value.status_code == 400


@pytest.mark.parametrize(
    ("compressed_bytes", "should_replace"),
    [(b"small", True), (b"x" * 100, False)],
)
def test_compression_replaces_only_when_output_is_smaller(
    monkeypatch,
    tmp_path,
    compressed_bytes,
    should_replace,
):
    source_path = tmp_path / "original.mp4"
    source_path.write_bytes(b"x" * 100)
    replacements = []
    progress = []

    class FakeProcess:
        def __init__(self, command, **_kwargs):
            Path(command[-1]).write_bytes(compressed_bytes)
            self.stdout = StringIO("out_time_ms=10000000\n")

        def wait(self):
            return 0

        def poll(self):
            return 0

        def terminate(self):
            raise AssertionError("completed process should not be terminated")

    monkeypatch.setattr(
        main.library,
        "get_file_entry",
        lambda _file_id: {"name": "original.mp4", "type": "video", "size": 100},
    )
    monkeypatch.setattr(main.library, "is_gcs_active", lambda: False)
    monkeypatch.setattr(main.library, "get_file_path", lambda _file_id: (source_path, "original.mp4"))
    monkeypatch.setattr(main.library, "replace_file_from_path", lambda *args: replacements.append(args))
    monkeypatch.setattr(main.shutil, "disk_usage", lambda _path: SimpleNamespace(free=1000))
    monkeypatch.setattr(
        main.subprocess,
        "run",
        lambda *_args, **_kwargs: SimpleNamespace(returncode=0, stdout="10\n", stderr=""),
    )
    monkeypatch.setattr(main.subprocess, "Popen", FakeProcess)
    monkeypatch.setattr(main, "set_job_progress", lambda _job_id, value: progress.append(value))

    main._run_library_video_compression("job-id", "video-id")

    assert bool(replacements) is should_replace
    assert progress[-1]["done"] is True
    assert (progress[-1]["error"] is None) is should_replace
    assert source_path.read_bytes() == b"x" * 100
