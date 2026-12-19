from io import BytesIO
from pathlib import Path

import pytest
from fastapi import UploadFile
from starlette.datastructures import Headers
from starlette.requests import Request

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


@pytest.mark.asyncio
async def test_linked_vtt_upload_adds_video_and_language_metadata(monkeypatch):
    stored = {}
    monkeypatch.setattr(
        main.library,
        "get_file_entry",
        lambda file_id: {"type": "video"} if file_id == "video-id" else None,
    )
    monkeypatch.setattr(
        main.library,
        "preserve_linked_subtitle_filename",
        lambda filename, _folder: filename,
    )

    def fake_upload(source_file, filename, folder):
        stored.update(source_file=source_file, filename=filename, folder=folder)
        return {"id": "vtt-id", "name": filename, "type": "vtt"}

    linked = []
    monkeypatch.setattr(main.library, "upload_file_from_file", fake_upload)
    monkeypatch.setattr(
        main.library,
        "attach_generated_subtitle",
        lambda video_id, vtt_id, languages: linked.append((video_id, vtt_id, languages)) or True,
    )

    result = await main.upload_to_library(
        file=UploadFile(filename="sermon_sub_fr.vtt", file=BytesIO(b"WEBVTT")),
        folder="",
        filename="sermon_sub_fr.vtt",
        video_preset="",
        linked_video_id="video-id",
        language_codes="fr",
    )

    assert result["subtitle_linked"] is True
    assert linked == [("video-id", "vtt-id", ["fr"])]


@pytest.mark.asyncio
async def test_webm_audio_upload_is_classified_as_audio(monkeypatch):
    uploaded = {}

    def fake_upload_file_from_file(source_file, filename, folder, **kwargs):
        uploaded.update(source_file=source_file, filename=filename, folder=folder, **kwargs)
        return {"id": "audio-id", "name": filename, "type": kwargs.get("file_type")}

    monkeypatch.setattr(main.library, "upload_file_from_file", fake_upload_file_from_file)
    upload = UploadFile(
        filename="sermon_audio_doublage.webm",
        file=BytesIO(b"audio"),
        headers=Headers({"content-type": "audio/webm"}),
    )

    result = await main.upload_to_library(
        file=upload,
        folder="sermons",
        filename="sermon_audio_doublage.webm",
        video_preset="",
    )

    assert uploaded["file_type"] == "audio"
    assert result["type"] == "audio"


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


def test_upload_file_from_file_classifies_recorded_webm_as_audio(monkeypatch, tmp_path):
    index = {"files": {}, "folders": {}}
    monkeypatch.setattr(library, "_use_gcs", lambda: False)
    monkeypatch.setattr(library, "_tenant_library_dir", lambda: tmp_path)
    monkeypatch.setattr(library, "_load_index", lambda: index)
    monkeypatch.setattr(library, "_save_index", lambda _: None)

    result = library.upload_file_from_file(
        BytesIO(b"audio bytes"),
        "sermon_audio_doublage.webm",
        "sermons",
        file_type="audio",
    )

    assert result["type"] == "audio"
    assert index["files"][result["id"]]["type"] == "audio"


@pytest.mark.asyncio
async def test_gcs_library_video_playback_redirects_without_downloading(monkeypatch):
    class Blob:
        name = "churches/church-a/files/video-id"

    monkeypatch.setattr(library, "is_gcs_active", lambda: True)
    monkeypatch.setattr(
        library,
        "get_file_blob_for_processing",
        lambda _file_id: (Blob(), {"name": "sermon.mp4", "type": "video"}),
    )
    monkeypatch.setattr(
        library,
        "get_file_path",
        lambda _file_id: pytest.fail("GCS playback must not download the full video"),
    )
    signed = {}
    monkeypatch.setattr(
        main,
        "_signed_gcs_get_url",
        lambda blob_name, **kwargs: signed.update(blob_name=blob_name, **kwargs)
        or "https://storage.example/sermon",
    )
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/library/file/video-id",
            "query_string": b"token=editor-token",
            "headers": [],
        }
    )

    response = await main.download_library_file(request, "video-id")

    assert response.status_code == 307
    assert response.headers["location"] == "https://storage.example/sermon"
    assert signed == {
        "blob_name": "churches/church-a/files/video-id",
        "expires_seconds": 1800,
        "response_type": "video/mp4",
        "response_disposition": "inline; filename*=UTF-8''sermon.mp4",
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
