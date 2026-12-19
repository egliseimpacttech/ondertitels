from io import BytesIO
from pathlib import Path

import pytest
from starlette.datastructures import UploadFile
from starlette.requests import Request

from backend import library, main


@pytest.fixture
def local_library(tmp_path, monkeypatch):
    monkeypatch.setattr(library, "GCS_BUCKET_NAME", "")
    monkeypatch.setattr(library, "LIBRARY_DIR", tmp_path / "library")
    monkeypatch.setattr(library, "LIBRARY_INDEX", tmp_path / "library_index.json")
    monkeypatch.setattr(library, "LIBRARY_CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(library, "OUTPUT_DIR", tmp_path / "output")
    monkeypatch.setattr(library, "_gcs_fallback_reason", None)
    monkeypatch.setattr(library, "_gcs_client", None)
    monkeypatch.setattr(library, "_gcs_bucket", None)


def test_public_cinema_catalog_contains_only_published_videos_and_linked_subtitles(local_library):
    with library.tenant_scope("church-a", None):
        published_video = library.upload_file(b"video", "public.mp4")
        private_video = library.upload_file(b"private", "private.mp4")
        published_audio = library.upload_file(b"audio", "public.mp3")
        published_text = library.upload_file(b"book", "public.txt")
        subtitles = library.upload_file(
            b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n",
            "public-en.vtt",
        )
        index = library._load_index()
        index["files"][published_video["id"]].update(
            {
                "cinema_public": True,
                "cinema_title": "Published sermon",
                "cinema_subtitles": {"en": subtitles["id"]},
                "cinema_has_cover": True,
                "cinema_updated_at": 1_700_000_000.123,
            }
        )
        index["files"][published_audio["id"]]["cinema_public"] = True
        index["files"][published_text["id"]]["cinema_public"] = True
        library._save_index(index)
        token = library.get_or_create_cinema_share_token()

    rows = main._public_cinema_video_rows("church-a", token)

    assert [row["id"] for row in rows] == [published_video["id"]]
    assert rows[0]["title"] == "Published sermon"
    assert rows[0]["cover_url"] == (
        f"/api/public/cinema/church-a/{token}/cover/{published_video['id']}?v=1700000000123"
    )
    assert rows[0]["languages"] == [{"code": "en", "name": "English"}]
    assert "vtt_id" not in rows[0]["languages"][0]
    assert main._public_cinema_vtt_text("church-a", token, published_video["id"], "en") == (
        "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n"
    )
    with pytest.raises(main.HTTPException) as exc_info:
        main._public_cinema_vtt_text("church-a", token, private_video["id"], "en")
    assert exc_info.value.status_code == 404
    with pytest.raises(main.HTTPException) as exc_info:
        main._public_cinema_video_rows("church-a", "invalid-token")
    assert exc_info.value.status_code == 404

    with library.tenant_scope("church-a", None):
        assert library.get_file_entry(private_video["id"]).get("cinema_public") is not True


def test_public_cinema_catalog_exposes_only_linked_dub_languages(local_library):
    with library.tenant_scope("church-a", None):
        video = library.upload_file(b"video", "sermon.mp4")
        audio = library.upload_file(b"audio", "sermon_dub_fr.mp3")
        index = library._load_index()
        index["files"][video["id"]].update(
            {
                "cinema_public": True,
                "cinema_audio_dubs": {"fr": audio["id"]},
            }
        )
        library._save_index(index)

    row = main._cinema_catalog_row(
        video["id"],
        index["files"][video["id"]],
        set(),
    )

    assert row["audio_languages"] == [{"code": "fr", "name": "French"}]
    with library.tenant_scope("church-a", None):
        assert main._cinema_audio_dub_entry(video["id"], "fr")[0] == audio["id"]
        with pytest.raises(main.HTTPException) as exc_info:
            main._cinema_audio_dub_entry(video["id"], "nl")
        assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_public_cinema_audio_stream_requires_valid_link_and_serves_linked_file(local_library):
    with library.tenant_scope("church-a", None):
        video = library.upload_file(b"video", "sermon.mp4")
        audio = library.upload_file(b"audio bytes", "sermon_dub_fr.mp3")
        index = library._load_index()
        index["files"][video["id"]].update(
            {"cinema_public": True, "cinema_audio_dubs": {"fr": audio["id"]}}
        )
        library._save_index(index)
        token = library.get_or_create_cinema_share_token()

    response = await main.stream_public_cinema_audio_dub(
        "church-a",
        token,
        video["id"],
        "fr",
    )

    assert response.media_type == "audio/mpeg"
    assert Path(response.path).read_bytes() == b"audio bytes"
    with pytest.raises(main.HTTPException) as exc_info:
        await main.stream_public_cinema_audio_dub(
            "church-a",
            "invalid-token",
            video["id"],
            "fr",
        )
    assert exc_info.value.status_code == 404


def test_list_cinema_cover_ids_reads_local_covers_in_one_directory_listing(local_library):
    with library.tenant_scope("church-a", None):
        cover_dir = library._tenant_library_dir() / "covers"
        cover_dir.mkdir(parents=True)
        (cover_dir / "cinema_video-1.jpg").write_bytes(b"cover")
        (cover_dir / "other-image.jpg").write_bytes(b"other")

        assert library.list_cinema_cover_ids() == {"video-1"}


def test_legacy_cinema_cover_lookup_is_batched(monkeypatch):
    calls = []
    monkeypatch.setattr(
        library,
        "list_cinema_cover_ids",
        lambda: calls.append("list") or {"video-1"},
    )
    index = {
        "files": {
            "video-1": {"cinema_public": True, "type": "video"},
            "video-2": {"cinema_public": True, "type": "video"},
        }
    }

    assert main._cinema_cover_ids_for_index(index) == {"video-1"}
    assert calls == ["list"]


def test_cinema_catalog_row_uses_batched_cover_ids_without_gcs_checks(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "_cinema_cover_jpg_path", lambda _file_id: tmp_path / "missing.jpg")
    monkeypatch.setattr(
        library,
        "cinema_cover_exists_on_gcs",
        lambda _file_id: pytest.fail("catalog row must not check GCS per file"),
    )

    row = main._cinema_catalog_row(
        "video-1",
        {
            "cinema_public": True,
            "type": "video",
            "name": "sermon.mp4",
            "cinema_updated_at": 1_700_000_000.123,
        },
        {"video-1"},
    )

    assert row is not None
    assert row["cover_url"] == "/api/cinema/cover/video-1?v=1700000000123"


@pytest.mark.asyncio
async def test_cinema_update_with_uploaded_cover_does_not_download_video(monkeypatch, tmp_path):
    entries = {
        "video-1": {"type": "video", "name": "sermon.mp4"},
        "vtt-nl": {"type": "vtt"},
        "vtt-fr": {"type": "vtt"},
        "audio-fr": {"type": "audio"},
    }
    saved = {}
    cover_path = tmp_path / "cinema_cover_video-1.jpg"
    monkeypatch.setattr(main, "_require_cinema_publisher", lambda _request: "publisher")
    monkeypatch.setattr(library, "get_file_entry", lambda file_id: entries.get(file_id))
    monkeypatch.setattr(
        library,
        "get_file_path",
        lambda _file_id: pytest.fail("uploaded-cover update must not download the video"),
    )
    monkeypatch.setattr(main, "_cinema_cover_jpg_path", lambda _file_id: cover_path)
    monkeypatch.setattr(library, "upload_cinema_cover_from_path", lambda *_args: None)
    monkeypatch.setattr(
        library,
        "set_cinema_metadata",
        lambda _file_id, **metadata: saved.update(metadata) or True,
    )

    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []})
    result = await main.set_library_file_cinema(
        request,
        "video-1",
        public="true",
        title="Sermon",
        description="",
        cover_type="upload",
        cover_second="0",
        subtitles_json='{"nl":"vtt-nl","fr":"vtt-fr"}',
        audio_dubs_json='{"fr":"audio-fr"}',
        cover_file=UploadFile(filename="cover.jpg", file=BytesIO(b"cover")),
    )

    assert result == {"success": True, "cinema_public": True}
    assert saved["subtitles"] == {"nl": "vtt-nl", "fr": "vtt-fr"}
    assert saved["audio_dubs"] == {"fr": "audio-fr"}
    assert cover_path.read_bytes() == b"cover"


@pytest.mark.asyncio
async def test_cinema_update_rejects_non_audio_dub_file(monkeypatch):
    monkeypatch.setattr(main, "_require_cinema_publisher", lambda _request: "publisher")
    monkeypatch.setattr(
        library,
        "get_file_entry",
        lambda file_id: {"type": "video" if file_id == "video-1" else "vtt"},
    )
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []})

    with pytest.raises(main.HTTPException) as exc_info:
        await main.set_library_file_cinema(
            request,
            "video-1",
            public="true",
            title="Sermon",
            description="",
            cover_type="frame",
            cover_second="0",
            subtitles_json="{}",
            audio_dubs_json='{"fr":"vtt-1"}',
        )

    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
async def test_cinema_unpublish_only_removes_video_from_public_link(monkeypatch):
    stored = {"cinema_public": True, "cinema_title": "Keep this title"}
    monkeypatch.setattr(main, "_require_cinema_publisher", lambda _request: "publisher")
    monkeypatch.setattr(
        library,
        "get_file_entry",
        lambda _file_id: {"type": "video", "name": "sermon.mp4"},
    )
    monkeypatch.setattr(
        library,
        "set_cinema_public",
        lambda file_id, public: stored.update(cinema_public=public) or True,
    )
    monkeypatch.setattr(
        library,
        "set_cinema_metadata",
        lambda *_args, **_kwargs: pytest.fail("unpublishing must preserve existing metadata"),
    )
    monkeypatch.setattr(
        library,
        "delete_cinema_cover_gcs",
        lambda *_args: pytest.fail("unpublishing must preserve the library cover"),
    )
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []})

    result = await main.set_library_file_cinema(
        request,
        "video-1",
        public="false",
    )

    assert result == {"success": True, "cinema_public": False}
    assert stored == {"cinema_public": False, "cinema_title": "Keep this title"}


@pytest.mark.asyncio
async def test_cinema_watch_page_does_not_load_video_before_playback(monkeypatch):
    monkeypatch.setattr(
        library,
        "get_file_entry",
        lambda _file_id: {
            "type": "video",
            "name": "sermon.mp4",
            "cinema_public": True,
            "cinema_subtitles": {},
            "cinema_audio_dubs": {"fr": "audio-fr"},
        },
    )
    monkeypatch.setattr(
        library,
        "get_file",
        lambda _file_id: pytest.fail("the watch page must not read the entire video"),
    )
    monkeypatch.setattr(library, "is_gcs_active", lambda: False)

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/cinema/watch/video-1",
            "query_string": b"token=test-token&aud=fr",
            "headers": [],
        }
    )
    response = await main.watch_video_with_subtitles(request, "video-1", lang="none")

    assert response.status_code == 200
    assert b'<source src="/api/cinema/video/video-1?token=test-token"' in response.body
    assert b'<audio id="dubAudio" src="/api/cinema/dub/video-1/fr?token=test-token"' in response.body
    assert b'<video id="videoPlayer" controls muted>' in response.body
    assert b'<div class="cinema-watch-ripple" aria-hidden="true">' in response.body
    assert b"@keyframes cinema-watch-ripple" in response.body


@pytest.mark.asyncio
async def test_cinema_watch_page_renders_multiple_selected_subtitles(monkeypatch):
    monkeypatch.setattr(
        library,
        "get_file_entry",
        lambda _file_id: {
            "type": "video",
            "name": "sermon.mp4",
            "cinema_public": True,
            "cinema_subtitles": {"fr": "vtt-fr", "en": "vtt-en"},
            "cinema_audio_dubs": {},
        },
    )
    monkeypatch.setattr(library, "is_gcs_active", lambda: False)

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/cinema/watch/video-1",
            "query_string": b"token=test-token&lang=fr&lang2=en",
            "headers": [],
        }
    )
    response = await main.watch_video_with_subtitles(request, "video-1", lang="fr")

    assert response.status_code == 200
    assert b"vtt-fr?token=test-token&line=-2" in response.body
    assert b"vtt-en?token=test-token&line=-1" in response.body
    assert b"value='fr' onchange='updateSubtitleChoices(event)' checked" in response.body
    assert b"value='en' onchange='updateSubtitleChoices(event)' checked" in response.body
    assert b"updateSubtitleChoices(event)" in response.body


@pytest.mark.asyncio
async def test_cinema_vtt_can_position_subtitles_for_simultaneous_tracks(monkeypatch):
    monkeypatch.setattr(main, "_cinema_vtt_allowed", lambda _vtt_id: True)
    monkeypatch.setattr(
        library,
        "get_file",
        lambda _vtt_id: (
            b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000 align:start\nBonjour\n",
            "bonjour.vtt",
        ),
    )

    response = await main.stream_cinema_vtt("vtt-fr", line=-2)

    assert response.media_type == "text/vtt"
    body = response.body.decode()
    assert "00:00:01.000 --> 00:00:02.000 align:start line:-2" in body
    assert "Bonjour" in body


def test_signed_gcs_url_uses_refreshed_credentials_service_account(monkeypatch):
    class Credentials:
        token = "access-token"
        service_account_email = "runtime@example.iam.gserviceaccount.com"

        def refresh(self, _request):
            pass

    class Blob:
        def __init__(self):
            self.calls = []

        def exists(self):
            return True

        def generate_signed_url(self, **kwargs):
            self.calls.append(kwargs)
            if len(self.calls) == 1:
                raise ValueError("Credentials do not contain a private key")
            return "https://storage.example/signed"

    class Bucket:
        def __init__(self):
            self.blob_instance = Blob()

        def blob(self, _name):
            return self.blob_instance

    credentials = Credentials()
    bucket = Bucket()
    monkeypatch.setattr(main, "_get_gcs_bucket", lambda: bucket)
    monkeypatch.setattr(main.google.auth, "default", lambda **_kwargs: (credentials, None))
    monkeypatch.setattr(
        main,
        "_metadata_service_account_email",
        lambda: pytest.fail("refreshed credentials already include the service account email"),
    )

    signed_url = main._signed_gcs_get_url("churches/church-a/files/video-1")

    assert signed_url == "https://storage.example/signed"
    assert bucket.blob_instance.calls[1]["service_account_email"] == credentials.service_account_email
    assert bucket.blob_instance.calls[1]["access_token"] == credentials.token


def test_configured_gcs_signing_service_account_takes_precedence(monkeypatch):
    configured_email = "runtime@example.iam.gserviceaccount.com"
    monkeypatch.setattr(main.config, "GCS_SIGNING_SERVICE_ACCOUNT_EMAIL", configured_email)

    assert main._signing_service_account_email(object()) == configured_email
