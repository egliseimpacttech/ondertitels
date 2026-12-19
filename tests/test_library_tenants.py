import json

import pytest
from google.api_core.exceptions import Forbidden

from backend import library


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


def test_gcs_failure_falls_back_to_tenant_local_storage(local_library, monkeypatch):
    class UnavailableBlob:
        def exists(self):
            raise Forbidden("bucket billing disabled")

    class UnavailableBucket:
        def blob(self, name):
            return UnavailableBlob()

    monkeypatch.setattr(library, "GCS_BUCKET_NAME", "temporary-placeholder")
    monkeypatch.setattr(library, "_get_bucket", lambda: UnavailableBucket())

    with library.tenant_scope("church-a", 100):
        assert library.list_folder()["files"] == []
        assert library.get_storage_status()["backend"] == "local_fallback"
        uploaded = library.upload_file(b"local copy", "sermon.vtt")
        downloaded = library.get_file(uploaded["id"])

    assert downloaded == (b"local copy", "sermon.vtt")
    assert (library.LIBRARY_DIR / "church-a" / uploaded["id"]).read_bytes() == b"local copy"


def test_gcs_write_failure_saves_file_and_index_locally(local_library, monkeypatch):
    class Blob:
        def __init__(self, name):
            self.name = name

        def exists(self):
            return self.name.endswith("/index.json")

        def download_as_text(self, encoding):
            return '{"folders": {}, "files": {}}'

        def upload_from_string(self, *args, **kwargs):
            raise Forbidden("bucket billing disabled")

    class Bucket:
        def blob(self, name):
            return Blob(name)

    monkeypatch.setattr(library, "GCS_BUCKET_NAME", "temporary-placeholder")
    monkeypatch.setattr(library, "_get_bucket", lambda: Bucket())

    with library.tenant_scope("church-a", 100):
        uploaded = library.upload_file(b"local copy", "sermon.vtt")
        assert library.get_file(uploaded["id"]) == (b"local copy", "sermon.vtt")

    assert (library.LIBRARY_DIR / "church-a" / "index.json").exists()


def test_tenant_libraries_are_isolated(local_library):
    with library.tenant_scope("church-a", 100):
        library.upload_file(b"first church", "sermon.vtt")

    with library.tenant_scope("church-b", 100):
        assert library.list_folder()["files"] == []
        library.upload_file(b"second church", "sermon.vtt")
        assert library.get_storage_usage_bytes() == len(b"second church")

    with library.tenant_scope("church-a", 100):
        assert library.get_storage_usage_bytes() == len(b"first church")
        files = library.list_folder()["files"]
        assert library.get_file(files[0]["id"])[0] == b"first church"


def test_cinema_share_tokens_are_persistent_tenant_scoped_and_revocable(local_library):
    with library.tenant_scope("church-a", 100):
        token = library.get_or_create_cinema_share_token()
        assert token == library.get_or_create_cinema_share_token()
        assert library.get_cinema_share_token() == token
        assert library.cinema_share_token_is_valid(token)

    with library.tenant_scope("church-b", 100):
        assert not library.cinema_share_token_is_valid(token)

    with library.tenant_scope("church-a", 100):
        assert library.revoke_cinema_share_token()
        assert not library.cinema_share_token_is_valid(token)
        assert not library.revoke_cinema_share_token()


def test_upload_that_exceeds_storage_limit_is_rejected_without_overwriting(local_library):
    with library.tenant_scope("church-a", 4):
        library.upload_file(b"safe", "sermon.txt")

        with pytest.raises(library.StorageLimitExceeded):
            library.upload_file(b"larger", "sermon.txt")

        stored = library.list_folder()["files"]
        assert stored[0]["size"] == 4
        assert library.get_file(stored[0]["id"])[0] == b"safe"
        assert library.get_storage_usage_bytes() == 4


def test_folder_duplicate_checks_the_total_required_storage_first(local_library):
    with library.tenant_scope("church-a", 5):
        folder = library.create_folder("sermons")
        library.upload_file(b"large", "sermon.txt", "sermons")

        with pytest.raises(library.StorageLimitExceeded):
            library.duplicate_folder(folder["id"])

        assert [item["name"] for item in library.list_folder()["folders"]] == ["sermons"]
        assert library.get_storage_usage_bytes() == 5


def test_ministry_keeps_access_to_the_legacy_library(local_library):
    legacy_file_id = "legacy-file-id"
    library.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    (library.LIBRARY_DIR / legacy_file_id).write_bytes(b"legacy")
    library.LIBRARY_INDEX.write_text(
        json.dumps(
            {
                "folders": {},
                "files": {
                    legacy_file_id: {
                        "name": "legacy.txt",
                        "type": "text",
                        "folder": "",
                        "size": 6,
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    with library.tenant_scope(library.LEGACY_TENANT_ID, None):
        assert library.get_file(legacy_file_id) == (b"legacy", "legacy.txt")
        library.upload_file(b"new", "new.txt")

    tenant_index_path = library.LIBRARY_DIR / library.LEGACY_TENANT_ID / "index.json"
    assert tenant_index_path.exists()
    tenant_index = json.loads(tenant_index_path.read_text(encoding="utf-8"))
    assert legacy_file_id in tenant_index["files"]
    assert tenant_index["_legacy_index_migrated"] is True
    assert any(info["name"] == "new.txt" for info in tenant_index["files"].values())

    tenant_index["files"].pop(legacy_file_id)
    tenant_index_path.write_text(json.dumps(tenant_index), encoding="utf-8")
    with library.tenant_scope(library.LEGACY_TENANT_ID, None):
        assert library.get_file(legacy_file_id) is None


def test_ministry_migrates_legacy_gcs_index_to_tenant_index(local_library, monkeypatch):
    legacy_index = json.dumps(
        {
            "folders": {},
            "files": {
                "legacy-file-id": {
                    "name": "legacy.txt",
                    "type": "text",
                    "folder": "",
                    "size": 6,
                }
            },
        }
    )
    tenant_index_name = "churches/ministere-apostolique-impact/library/index.json"
    tenant_only_index = {
        "folders": {},
        "files": {
            "tenant-file-id": {
                "name": "tenant.txt",
                "type": "text",
                "folder": "",
                "size": 6,
            }
        },
    }
    stored = {
        "library/index.json": legacy_index,
        tenant_index_name: json.dumps(tenant_only_index),
    }

    class Blob:
        def __init__(self, name):
            self.name = name

        def exists(self):
            return self.name in stored

        def download_as_text(self, encoding):
            return stored[self.name]

        def upload_from_string(self, content, content_type):
            stored[self.name] = content

    class Bucket:
        def blob(self, name):
            return Blob(name)

    monkeypatch.setattr(library, "GCS_BUCKET_NAME", "test-bucket")
    monkeypatch.setattr(library, "_get_bucket", lambda: Bucket())

    with library.tenant_scope(library.LEGACY_TENANT_ID, None):
        file_ids = {item["id"] for item in library.list_folder()["files"]}
        assert file_ids == {"legacy-file-id", "tenant-file-id"}

    migrated_index = json.loads(stored[tenant_index_name])
    assert set(migrated_index["files"]) == {"legacy-file-id", "tenant-file-id"}
    assert migrated_index["_legacy_index_migrated"] is True
    assert stored["library/index.json"] == legacy_index


def test_generated_subtitle_keeps_existing_video_language_link(local_library):
    video = library.upload_file(b"video", "sermon.mp4")
    original = library.upload_file(b"original subtitle", "sermon_sub_fr.vtt")
    assert library.attach_generated_subtitle(video["id"], original["id"], ["fr"])
    assert library.preserve_linked_subtitle_filename("sermon_sub_fr.vtt") == "sermon_sub_fr (2).vtt"
    generated = library.upload_file(b"new subtitle", "sermon_sub_fr (2).vtt")

    assert library.attach_generated_subtitle(video["id"], generated["id"], ["fr"])

    video_entry = library.get_file_entry(video["id"])
    assert video_entry["cinema_subtitles"]["fr"] == original["id"]
    assert library.get_file_entry(generated["id"])["linked_video_id"] == video["id"]
    generated_listing = next(
        item for item in library.list_folder()["files"] if item["id"] == generated["id"]
    )
    assert generated_listing["linked_video_id"] == video["id"]


def test_subtitle_filename_links_unique_video_in_same_folder(local_library):
    video = library.upload_file(b"video", "sermon.mp4", "sermons")
    subtitle = library.upload_file(b"subtitle", "sermon_sub_nl.vtt", "sermons")

    assert library.link_subtitle_by_filename(subtitle["id"])
    assert library.get_file_entry(video["id"])["cinema_subtitles"]["nl"] == subtitle["id"]

    unrelated = library.upload_file(b"subtitle", "another_sub_en.vtt", "sermons")
    assert not library.link_subtitle_by_filename(unrelated["id"])
