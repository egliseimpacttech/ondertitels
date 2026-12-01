from io import BytesIO
from pathlib import Path

import pytest
from fastapi import UploadFile

from backend import main
from backend import library


@pytest.mark.asyncio
async def test_library_upload_preserves_m4a_extension_for_custom_name(monkeypatch):
    uploaded = {}

    def fake_upload_file_from_file(source_file, filename, folder):
        uploaded.update(source_file=source_file, filename=filename, folder=folder)
        return {"id": "test-id", "name": filename}

    async def fail_if_read_into_memory(*args, **kwargs):
        raise AssertionError("large uploads must be streamed from the temporary file")

    upload = UploadFile(filename="Video Project.m4a", file=BytesIO(b"audio"))
    monkeypatch.setattr(upload, "read", fail_if_read_into_memory)
    monkeypatch.setattr(main.library, "upload_file_from_file", fake_upload_file_from_file)

    result = await main.upload_to_library(
        file=upload,
        folder="sermons",
        filename="Commentreussiertajeunesse",
        video_preset="",
    )

    assert uploaded["source_file"].read() == b"audio"
    assert uploaded["filename"] == "Commentreussiertajeunesse.m4a"
    assert uploaded["folder"] == "sermons"
    assert result["name"] == "Commentreussiertajeunesse.m4a"


def test_upload_file_from_file_streams_to_local_library(monkeypatch, tmp_path):
    index = {"files": {}, "folders": {}}
    monkeypatch.setattr(library, "_use_gcs", lambda: False)
    monkeypatch.setattr(library, "_tenant_library_dir", lambda: tmp_path)
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_save_index", lambda _: None)

    result = library.upload_file_from_file(BytesIO(b"video bytes"), "sermon.mp4", "sermons")

    assert result["storage_backend"] == "local"
    assert (tmp_path / result["id"]).read_bytes() == b"video bytes"
    assert index["files"][result["id"]] == {
        "name": "sermon.mp4",
        "type": "video",
        "folder": "sermons",
        "size": len(b"video bytes"),
    }


def test_import_gcs_object_copies_into_library_without_downloading(monkeypatch):
    class FakeBlob:
        def __init__(self, name, data=b""):
            self.name = name
            self.data = data
            self.size = len(data)

        def reload(self):
            return None

        def delete(self):
            return None

        def upload_from_string(self, data, **kwargs):
            self.data = data.encode() if isinstance(data, str) else data

        def rewrite(self, source, token=None):
            self.data = source.data
            return None, len(self.data), len(self.data)

    class FakeBucket:
        def __init__(self):
            self.blobs = {"processing/sermon.mp4": FakeBlob("processing/sermon.mp4", b"video bytes")}

        def blob(self, name):
            if name not in self.blobs:
                self.blobs[name] = FakeBlob(name)
            return self.blobs[name]

    index = {"files": {}, "folders": {}}
    bucket = FakeBucket()
    monkeypatch.setattr(library, "_use_gcs", lambda: True)
    monkeypatch.setattr(library, "_get_bucket", lambda: bucket)
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_ensure_storage_capacity", lambda _: None)

    result = library.import_gcs_object("processing/sermon.mp4", "sermon.mp4", "sermons")

    assert result["storage_backend"] == "gcs"
    assert bucket.blobs[f"library/files/{result['id']}"].data == b"video bytes"
    assert index["files"][result["id"]] == {
        "name": "sermon.mp4",
        "type": "video",
        "folder": "sermons",
        "size": len(b"video bytes"),
    }


def test_import_gcs_object_falls_back_to_local_after_cloud_copy_error(monkeypatch, tmp_path):
    class FakeBlob:
        size = len(b"video bytes")

        def reload(self):
            return None

        def download_to_filename(self, filename):
            Path(filename).write_bytes(b"video bytes")

        def rewrite(self, *_args, **_kwargs):
            raise RuntimeError("Cloud copy failed")

    class FakeBucket:
        def blob(self, _name):
            return FakeBlob()

    index = {"files": {}, "folders": {}}
    gcs_active = {"value": True}
    monkeypatch.setattr(library, "_use_gcs", lambda: gcs_active["value"])
    monkeypatch.setattr(library, "_get_bucket", lambda: FakeBucket())
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_save_index", lambda _: None)
    monkeypatch.setattr(library, "_tenant_library_dir", lambda: tmp_path)
    monkeypatch.setattr(library, "_ensure_storage_capacity", lambda _: None)
    monkeypatch.setattr(library, "_is_gcs_error", lambda _: True)
    monkeypatch.setattr(library, "_disable_gcs_fallback", lambda _: gcs_active.update(value=False))

    result = library.import_gcs_object("processing/sermon.mp4", "sermon.mp4", "sermons")

    assert result["storage_backend"] == "local"
    assert (tmp_path / result["id"]).read_bytes() == b"video bytes"
    assert index["files"][result["id"]]["name"] == "sermon.mp4"
