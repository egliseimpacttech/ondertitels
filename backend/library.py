"""Library: store and organize files (VTT, MP3, MP4) with folders."""
import hmac
import json
import logging
import secrets
import shutil
import time
import uuid
from contextlib import contextmanager
from contextvars import ContextVar, Token
from pathlib import Path
from typing import BinaryIO, List, Dict, Any, Optional

from google.api_core.exceptions import GoogleAPIError
from google.auth.exceptions import GoogleAuthError
from google.cloud import storage

from .config import BASE_DIR, GCS_BUCKET_NAME, OUTPUT_DIR, UPLOAD_DIR

LIBRARY_DIR = BASE_DIR / "library"
LIBRARY_DIR.mkdir(exist_ok=True)
LIBRARY_INDEX = BASE_DIR / "library_index.json"
LIBRARY_CACHE_DIR = UPLOAD_DIR / "library_cache"
LIBRARY_CACHE_DIR.mkdir(parents=True, exist_ok=True)
LEGACY_TENANT_ID = "ministere-apostolique-impact"

_tenant_id: ContextVar[str | None] = ContextVar("library_tenant_id", default=None)
_storage_limit: ContextVar[int | None] = ContextVar("library_storage_limit", default=None)

_gcs_client: storage.Client | None = None
_gcs_bucket: storage.Bucket | None = None
_gcs_fallback_reason: str | None = None
logger = logging.getLogger("ondertitels.library")
_CINEMA_SHARE_TOKEN_KEY = "_cinema_share_token"


class StorageLimitExceeded(Exception):
    def __init__(self, used_bytes: int, limit_bytes: int) -> None:
        self.used_bytes = used_bytes
        self.limit_bytes = limit_bytes
        super().__init__("The church storage limit would be exceeded.")


@contextmanager
def tenant_scope(tenant_id: str | None, storage_limit_bytes: int | None):
    tenant_token: Token[str | None] = _tenant_id.set(tenant_id)
    limit_token: Token[int | None] = _storage_limit.set(storage_limit_bytes)
    try:
        yield
    finally:
        _storage_limit.reset(limit_token)
        _tenant_id.reset(tenant_token)


def _tenant_library_prefix() -> str:
    tenant_id = _tenant_id.get()
    return f"churches/{tenant_id}/library" if tenant_id else "library"


def _tenant_library_dir() -> Path:
    tenant_id = _tenant_id.get()
    return LIBRARY_DIR / tenant_id if tenant_id else LIBRARY_DIR


def _legacy_ministry_scope() -> bool:
    return _tenant_id.get() == LEGACY_TENANT_ID


def _gcs_configured() -> bool:
    return bool((GCS_BUCKET_NAME or "").strip())


def _use_gcs() -> bool:
    return _gcs_configured() and _gcs_fallback_reason is None


def _disable_gcs_fallback(exc: Exception) -> None:
    global _gcs_fallback_reason
    if _gcs_fallback_reason is not None:
        return
    _gcs_fallback_reason = f"{type(exc).__name__}: {exc}"
    logger.warning(
        "Google Cloud Storage is unavailable; using local library storage for this process (%s).",
        _gcs_fallback_reason,
    )


def get_storage_status() -> dict[str, str]:
    if _gcs_fallback_reason is not None:
        return {
            "backend": "local_fallback",
            "warning": (
                "Google Cloud Storage is unavailable. New and updated library files are being "
                "saved only on this server; files stored only in the cloud may be unavailable."
            ),
        }
    if _gcs_configured():
        return {"backend": "gcs", "warning": ""}
    return {"backend": "local", "warning": ""}


def is_gcs_active() -> bool:
    return _use_gcs()


def reset_gcs_fallback() -> None:
    global _gcs_fallback_reason
    _gcs_fallback_reason = None


def _local_file_path(file_id: str) -> Path:
    file_path = _tenant_library_dir() / file_id
    if not file_path.exists() and _legacy_ministry_scope():
        return LIBRARY_DIR / file_id
    return file_path


def _is_gcs_error(exc: Exception) -> bool:
    return isinstance(exc, (GoogleAPIError, GoogleAuthError))


def _merge_legacy_index(index: Dict[str, Any], legacy_index: Dict[str, Any]) -> Dict[str, Any]:
    """Copy missing legacy entries into the per-church index without replacing newer entries."""
    for collection in ("folders", "files"):
        target = index.setdefault(collection, {})
        for item_id, item in legacy_index.get(collection, {}).items():
            target.setdefault(item_id, item)
    index["_legacy_index_migrated"] = True
    return index


def _get_bucket() -> storage.Bucket:
    global _gcs_client, _gcs_bucket
    if _gcs_bucket is not None:
        return _gcs_bucket
    if _gcs_client is None:
        _gcs_client = storage.Client()
    _gcs_bucket = _gcs_client.bucket((GCS_BUCKET_NAME or "").strip())
    return _gcs_bucket


def _index_blob_name() -> str:
    return f"{_tenant_library_prefix()}/index.json"


def _file_blob_name(file_id: str) -> str:
    return f"{_tenant_library_prefix()}/files/{file_id}"


def file_storage_blob_name(file_id: str) -> str:
    blob_name = _file_blob_name(file_id)
    if _use_gcs() and _legacy_ministry_scope():
        try:
            bucket = _get_bucket()
            if not bucket.blob(blob_name).exists():
                legacy_name = f"library/files/{file_id}"
                if bucket.blob(legacy_name).exists():
                    return legacy_name
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    return blob_name


def _cinema_cover_blob_name(file_id: str) -> str:
    return f"{_tenant_library_prefix()}/covers/cinema_{file_id}.jpg"


def upload_cinema_cover_from_path(file_id: str, jpeg_path: Path) -> None:
    """Persist Cinema cover JPEG to GCS when configured."""
    if _use_gcs():
        try:
            blob = _get_bucket().blob(_cinema_cover_blob_name(file_id))
            blob.upload_from_filename(str(jpeg_path), content_type="image/jpeg")
            return
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    local_path = _tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg"
    local_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(jpeg_path, local_path)


def download_cinema_cover_bytes(file_id: str) -> bytes | None:
    if not _use_gcs():
        local_path = _tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg"
        return local_path.read_bytes() if local_path.is_file() else None
    try:
        bucket = _get_bucket()
        blob = bucket.blob(_cinema_cover_blob_name(file_id))
        if not blob.exists() and _legacy_ministry_scope():
            blob = bucket.blob(f"library/covers/cinema_{file_id}.jpg")
        if not blob.exists():
            return None
        return blob.download_as_bytes()
    except Exception as exc:
        if not _is_gcs_error(exc):
            raise
        _disable_gcs_fallback(exc)
        local_path = _tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg"
        return local_path.read_bytes() if local_path.is_file() else None


def delete_cinema_cover_gcs(file_id: str) -> None:
    if not _use_gcs():
        local_path = _tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg"
        if local_path.exists():
            local_path.unlink()
        return
    try:
        bucket = _get_bucket()
        blob = bucket.blob(_cinema_cover_blob_name(file_id))
        if not blob.exists() and _legacy_ministry_scope():
            blob = bucket.blob(f"library/covers/cinema_{file_id}.jpg")
        if blob.exists():
            blob.delete()
    except Exception as exc:
        if not _is_gcs_error(exc):
            raise
        _disable_gcs_fallback(exc)
        local_path = _tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg"
        if local_path.exists():
            local_path.unlink()


def cinema_cover_exists_on_gcs(file_id: str) -> bool:
    if not _use_gcs():
        return (_tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg").is_file()
    try:
        bucket = _get_bucket()
        if bucket.blob(_cinema_cover_blob_name(file_id)).exists():
            return True
        return _legacy_ministry_scope() and bucket.blob(f"library/covers/cinema_{file_id}.jpg").exists()
    except Exception as exc:
        if not _is_gcs_error(exc):
            raise
        _disable_gcs_fallback(exc)
        return (_tenant_library_dir() / "covers" / f"cinema_{file_id}.jpg").is_file()


def list_cinema_cover_ids() -> set[str]:
    """List Cinema cover IDs in one storage listing instead of checking each object."""
    if not _use_gcs():
        cover_dir = _tenant_library_dir() / "covers"
        if not cover_dir.is_dir():
            return set()
        return {
            path.name[len("cinema_"):-len(".jpg")]
            for path in cover_dir.iterdir()
            if path.is_file()
            and path.name.startswith("cinema_")
            and path.name.endswith(".jpg")
        }

    prefixes = [f"{_tenant_library_prefix()}/covers/cinema_"]
    if _legacy_ministry_scope():
        prefixes.append("library/covers/cinema_")
    try:
        bucket = _get_bucket()
        cover_ids = set()
        for prefix in prefixes:
            for blob in bucket.list_blobs(prefix=prefix):
                name = blob.name.rsplit("/", 1)[-1]
                if name.startswith("cinema_") and name.endswith(".jpg"):
                    file_id = name[len("cinema_"):-len(".jpg")]
                    if file_id:
                        cover_ids.add(file_id)
        return cover_ids
    except Exception as exc:
        if not _is_gcs_error(exc):
            raise
        _disable_gcs_fallback(exc)
        cover_dir = _tenant_library_dir() / "covers"
        if not cover_dir.is_dir():
            return set()
        return {
            path.name[len("cinema_"):-len(".jpg")]
            for path in cover_dir.iterdir()
            if path.is_file()
            and path.name.startswith("cinema_")
            and path.name.endswith(".jpg")
        }


def _read_file_bytes(file_id: str) -> bytes | None:
    if _use_gcs():
        try:
            bucket = _get_bucket()
            blob = bucket.blob(_file_blob_name(file_id))
            if not blob.exists() and _legacy_ministry_scope():
                blob = bucket.blob(f"library/files/{file_id}")
            if not blob.exists():
                return None
            return blob.download_as_bytes()
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    file_path = _local_file_path(file_id)
    if not file_path.exists():
        return None
    return file_path.read_bytes()


def _write_file_bytes(file_id: str, data: bytes) -> None:
    if _use_gcs():
        try:
            _get_bucket().blob(_file_blob_name(file_id)).upload_from_string(data)
            return
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    folder = _tenant_library_dir()
    folder.mkdir(parents=True, exist_ok=True)
    (folder / file_id).write_bytes(data)


def _write_file_from_path(file_id: str, source_path: Path) -> None:
    if _use_gcs():
        try:
            _get_bucket().blob(_file_blob_name(file_id)).upload_from_filename(str(source_path))
            return
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    folder = _tenant_library_dir()
    folder.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(str(source_path), str(folder / file_id))


def _write_file_from_file(file_id: str, source_file: BinaryIO, size: int) -> bool:
    if _use_gcs():
        try:
            _get_bucket().blob(_file_blob_name(file_id)).upload_from_file(
                source_file,
                rewind=True,
                size=size,
            )
            return True
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    source_file.seek(0)
    folder = _tenant_library_dir()
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / file_id).open("wb") as destination:
        shutil.copyfileobj(source_file, destination)
    return False


def _delete_file_storage(file_id: str) -> None:
    """Remove file bytes from GCS or disk, plus Cinema cover and local caches."""
    if _use_gcs():
        try:
            bucket = _get_bucket()
            blob = bucket.blob(_file_blob_name(file_id))
            if not blob.exists() and _legacy_ministry_scope():
                blob = bucket.blob(f"library/files/{file_id}")
            if blob.exists():
                blob.delete()
            delete_cinema_cover_gcs(file_id)
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    if not _use_gcs():
        p = _local_file_path(file_id)
        if p.exists():
            p.unlink()
    cache_path = LIBRARY_CACHE_DIR / (_tenant_id.get() or "default") / file_id
    if not cache_path.exists() and not _tenant_id.get():
        cache_path = LIBRARY_CACHE_DIR / file_id
    if cache_path.exists():
        try:
            cache_path.unlink()
        except OSError:
            pass
    # Local temp cover from ffmpeg extract (used before upload to GCS)
    cover_local = OUTPUT_DIR / f"cinema_cover_{file_id}.jpg"
    if cover_local.exists():
        try:
            cover_local.unlink()
        except OSError:
            pass


def _load_index() -> Dict[str, Any]:
    """Load the library index (folder structure and file metadata)."""
    if _use_gcs():
        try:
            bucket = _get_bucket()
            blob = bucket.blob(_index_blob_name())
            index = (
                json.loads(blob.download_as_text(encoding="utf-8"))
                if blob.exists()
                else {"folders": {}, "files": {}}
            )
            if _legacy_ministry_scope() and not index.get("_legacy_index_migrated"):
                legacy_blob = bucket.blob("library/index.json")
                legacy_index = (
                    json.loads(legacy_blob.download_as_text(encoding="utf-8"))
                    if legacy_blob.exists()
                    else {"folders": {}, "files": {}}
                )
                index = _merge_legacy_index(index, legacy_index)
                blob.upload_from_string(
                    json.dumps(index, indent=2, ensure_ascii=False),
                    content_type="application/json; charset=utf-8",
                )
            return index
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    if _legacy_ministry_scope():
        tenant_index = _tenant_library_dir() / "index.json"
        index = (
            json.loads(tenant_index.read_text(encoding="utf-8"))
            if tenant_index.exists()
            else {"folders": {}, "files": {}}
        )
        if index.get("_legacy_index_migrated"):
            return index
        legacy_index = (
            json.loads(LIBRARY_INDEX.read_text(encoding="utf-8"))
            if LIBRARY_INDEX.exists()
            else {"folders": {}, "files": {}}
        )
        index = _merge_legacy_index(index, legacy_index)
        _save_index(index)
        return index
    tenant_index = _tenant_library_dir() / "index.json"
    if tenant_index.exists():
        return json.loads(tenant_index.read_text(encoding="utf-8"))
    if not _tenant_id.get() and LIBRARY_INDEX.exists():
        return json.loads(LIBRARY_INDEX.read_text(encoding="utf-8"))
    return {"folders": {}, "files": {}}


def _save_index(index: Dict[str, Any]) -> None:
    """Save the library index."""
    payload = json.dumps(index, indent=2, ensure_ascii=False)
    if _use_gcs():
        try:
            _get_bucket().blob(_index_blob_name()).upload_from_string(
                payload,
                content_type="application/json; charset=utf-8",
            )
            return
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    if not _tenant_id.get():
        LIBRARY_INDEX.write_text(payload, encoding="utf-8")
        return
    tenant_index = _tenant_library_dir() / "index.json"
    tenant_index.parent.mkdir(parents=True, exist_ok=True)
    tenant_index.write_text(payload, encoding="utf-8")


def get_storage_usage_bytes() -> int:
    return sum(
        max(0, int(info.get("size", 0) or 0))
        for info in _load_index().get("files", {}).values()
    )


def _ensure_storage_capacity(additional_bytes: int) -> None:
    limit_bytes = _storage_limit.get()
    if limit_bytes is None or additional_bytes <= 0:
        return
    used_bytes = get_storage_usage_bytes()
    if used_bytes + additional_bytes > limit_bytes:
        raise StorageLimitExceeded(used_bytes, limit_bytes)


def _library_file_type(filename: str, file_type: str | None = None) -> str:
    suffix = Path(filename).suffix.lower()
    if suffix == ".webm" and file_type in ("audio", "video"):
        return file_type
    return {
        ".vtt": "vtt",
        ".txt": "text",
        ".mp3": "audio",
        ".mp4": "video",
        ".webm": "video",
        ".wav": "audio",
        ".m4a": "audio",
        ".ogg": "audio",
    }.get(suffix, "other")


def list_folder(folder_path: str = "", user_email: str = "") -> Dict[str, Any]:
    index = _load_index()
    folder_path = folder_path.strip("/")
    folders = []
    files = []
    user_email = (user_email or "").strip().lower()
    subtitle_video_links: dict[str, tuple[str, list[str]]] = {}
    for video_id, video_info in index.get("files", {}).items():
        if video_info.get("type") != "video":
            continue
        for language, subtitle_id in (video_info.get("cinema_subtitles") or {}).items():
            subtitle_video_links.setdefault(subtitle_id, (video_id, []))[1].append(language)
    
    for folder_id, folder_info in index.get("folders", {}).items():
        if folder_info.get("parent", "") == folder_path:
            # Check access control
            allowed_emails = folder_info.get("allowed_emails", [])
            if allowed_emails and user_email not in [e.strip().lower() for e in allowed_emails]:
                continue
            folders.append({
                "id": folder_id, 
                "name": folder_info["name"], 
                "path": f"{folder_path}/{folder_info['name']}".strip("/"),
                "allowed_emails": allowed_emails
            })
    
    for file_id, file_info in index.get("files", {}).items():
        if file_info.get("folder", "") == folder_path:
            files.append({
                "id": file_id,
                "name": file_info["name"],
                "type": file_info["type"],
                "size": file_info.get("size", 0),
                "cinema_public": bool(file_info.get("cinema_public", False)),
                "cinema_title": file_info.get("cinema_title") or "",
                "linked_video_id": file_info.get("linked_video_id")
                or subtitle_video_links.get(file_id, (None, []))[0],
                "language": file_info.get("language")
                or (subtitle_video_links.get(file_id, (None, []))[1][0]
                    if subtitle_video_links.get(file_id, (None, []))[1]
                    else None),
                "languages": file_info.get("languages")
                or subtitle_video_links.get(file_id, (None, []))[1],
            })
    return {"path": folder_path, "folders": sorted(folders, key=lambda x: x["name"].lower()), "files": sorted(files, key=lambda x: x["name"].lower())}


def create_folder(name: str, parent_path: str = "", allowed_emails: List[str] = None) -> Dict[str, Any]:
    index = _load_index()
    folder_id = str(uuid.uuid4())
    parent_path = parent_path.strip("/")
    folder_data = {"name": name, "parent": parent_path}
    if allowed_emails:
        folder_data["allowed_emails"] = [e.strip().lower() for e in allowed_emails if e.strip()]
    index.setdefault("folders", {})[folder_id] = folder_data
    _save_index(index)
    return {"id": folder_id, "name": name, "path": f"{parent_path}/{name}".strip("/")}


def delete_folder(folder_id: str) -> bool:
    index = _load_index()
    if folder_id not in index.get("folders", {}):
        return False
    folder_info = index["folders"][folder_id]
    folder_path = f"{folder_info.get('parent', '')}/{folder_info['name']}".strip("/")
    files_to_delete = [fid for fid, finfo in index.get("files", {}).items() if finfo.get("folder", "").startswith(folder_path)]
    for fid in files_to_delete:
        try:
            _delete_file_storage(fid)
        except Exception:
            pass
        del index["files"][fid]
    folders_to_delete = [fid for fid, finfo in index.get("folders", {}).items() if finfo.get("parent", "").startswith(folder_path) or fid == folder_id]
    for fid in folders_to_delete:
        if fid in index["folders"]:
            del index["folders"][fid]
    _save_index(index)
    return True


def update_folder_permissions(folder_id: str, allowed_emails: List[str]) -> bool:
    index = _load_index()
    if folder_id not in index.get("folders", {}):
        return False
    index["folders"][folder_id]["allowed_emails"] = [e.strip().lower() for e in allowed_emails if e.strip()]
    _save_index(index)
    return True


def upload_file(file_data: bytes, filename: str, folder_path: str = "", overwrite: bool = True) -> Dict[str, Any]:
    index = _load_index()
    folder_path = folder_path.strip("/")
    if overwrite:
        for existing_id, existing_info in index.get("files", {}).items():
            if existing_info.get("folder", "") == folder_path and existing_info.get("name") == filename:
                _ensure_storage_capacity(len(file_data) - int(existing_info.get("size", 0) or 0))
                _write_file_bytes(existing_id, file_data)
                existing_info["size"] = len(file_data)
                _save_index(index)
                return {"id": existing_id, "name": filename, "type": existing_info.get("type", "other"), "overwritten": True}
    _ensure_storage_capacity(len(file_data))
    file_id = str(uuid.uuid4())
    file_type = _library_file_type(filename)
    _write_file_bytes(file_id, file_data)
    index.setdefault("files", {})[file_id] = {"name": filename, "type": file_type, "folder": folder_path, "size": len(file_data)}
    _save_index(index)
    return {"id": file_id, "name": filename, "type": file_type, "overwritten": False}


def upload_file_from_path(source_path: Path, filename: str, folder_path: str = "", overwrite: bool = True) -> Dict[str, Any]:
    index = _load_index()
    folder_path = folder_path.strip("/")
    size = source_path.stat().st_size
    if overwrite:
        for existing_id, existing_info in index.get("files", {}).items():
            if existing_info.get("folder", "") == folder_path and existing_info.get("name") == filename:
                _ensure_storage_capacity(size - int(existing_info.get("size", 0) or 0))
                _write_file_from_path(existing_id, source_path)
                existing_info["size"] = size
                _save_index(index)
                return {"id": existing_id, "name": filename, "type": existing_info.get("type", "other"), "overwritten": True}
    _ensure_storage_capacity(size)
    file_id = str(uuid.uuid4())
    file_type = _library_file_type(filename)
    _write_file_from_path(file_id, source_path)
    index.setdefault("files", {})[file_id] = {"name": filename, "type": file_type, "folder": folder_path, "size": size}
    _save_index(index)
    return {"id": file_id, "name": filename, "type": file_type, "overwritten": False}


def upload_file_from_file(
    source_file: BinaryIO,
    filename: str,
    folder_path: str = "",
    overwrite: bool = True,
    file_type: str | None = None,
) -> Dict[str, Any]:
    source_file.seek(0, 2)
    size = source_file.tell()
    source_file.seek(0)

    index = _load_index()
    folder_path = folder_path.strip("/")
    if overwrite:
        for existing_id, existing_info in index.get("files", {}).items():
            if existing_info.get("folder", "") == folder_path and existing_info.get("name") == filename:
                _ensure_storage_capacity(size - int(existing_info.get("size", 0) or 0))
                stored_in_gcs = _write_file_from_file(existing_id, source_file, size)
                existing_info["size"] = size
                _save_index(index)
                if stored_in_gcs and not _use_gcs():
                    _write_file_from_file(existing_id, source_file, size)
                return {
                    "id": existing_id,
                    "name": filename,
                    "type": existing_info.get("type", "other"),
                    "overwritten": True,
                    "storage_backend": "gcs" if stored_in_gcs and _use_gcs() else "local",
                }
    _ensure_storage_capacity(size)
    file_id = str(uuid.uuid4())
    stored_type = _library_file_type(filename, file_type)
    stored_in_gcs = _write_file_from_file(file_id, source_file, size)
    index.setdefault("files", {})[file_id] = {"name": filename, "type": stored_type, "folder": folder_path, "size": size}
    _save_index(index)
    if stored_in_gcs and not _use_gcs():
        _write_file_from_file(file_id, source_file, size)
    return {
        "id": file_id,
        "name": filename,
        "type": stored_type,
        "overwritten": False,
        "storage_backend": "gcs" if stored_in_gcs and _use_gcs() else "local",
    }


def import_gcs_object(
    object_name: str,
    filename: str,
    folder_path: str = "",
    overwrite: bool = True,
    file_type: str | None = None,
) -> Dict[str, Any]:
    bucket = _get_bucket()
    source_blob = bucket.blob(object_name)
    source_blob.reload()
    size = int(source_blob.size or 0)

    index = _load_index()
    folder_path = folder_path.strip("/")
    existing_id = None
    existing_info = None
    if overwrite:
        for item_id, item_info in index.get("files", {}).items():
            if item_info.get("folder", "") == folder_path and item_info.get("name") == filename:
                existing_id = item_id
                existing_info = item_info
                break

    if existing_id is not None:
        file_id = existing_id
        _ensure_storage_capacity(size - int(existing_info.get("size", 0) or 0))
        overwritten = True
    else:
        file_id = str(uuid.uuid4())
        _ensure_storage_capacity(size)
        overwritten = False

    stored_type = _library_file_type(filename, file_type)
    file_info = {"name": filename, "type": stored_type, "folder": folder_path, "size": size}
    destination_name = _file_blob_name(file_id)
    stored_in_gcs = False

    if _use_gcs():
        try:
            destination_blob = bucket.blob(destination_name)
            rewrite_token = None
            while True:
                rewrite_token, _, _ = destination_blob.rewrite(
                    source_blob,
                    token=rewrite_token,
                )
                if rewrite_token is None:
                    break
            index.setdefault("files", {})[file_id] = file_info
            bucket.blob(_index_blob_name()).upload_from_string(
                json.dumps(index, indent=2, ensure_ascii=False),
                content_type="application/json; charset=utf-8",
            )
            stored_in_gcs = True
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)

    if not stored_in_gcs:
        folder = _tenant_library_dir()
        folder.mkdir(parents=True, exist_ok=True)
        source_blob.download_to_filename(str(folder / file_id))
        index.setdefault("files", {})[file_id] = file_info
        _save_index(index)

    if stored_in_gcs:
        try:
            source_blob.delete()
        except (GoogleAPIError, GoogleAuthError) as exc:
            logger.warning("Could not remove temporary GCS upload %s: %s", object_name, exc)

    return {
        "id": file_id,
        "name": filename,
        "type": file_type,
        "overwritten": overwritten,
        "storage_backend": "gcs" if stored_in_gcs else "local",
    }


def get_file(file_id: str) -> Optional[tuple]:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return None
    data = _read_file_bytes(file_id)
    if data is None:
        return None
    file_info = index["files"][file_id]
    return data, file_info["name"]


def get_file_path(file_id: str) -> Optional[tuple[Path, str]]:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return None
    file_info = index["files"][file_id]
    if _use_gcs():
        try:
            blob = _get_bucket().blob(_file_blob_name(file_id))
            if not blob.exists() and _legacy_ministry_scope():
                blob = _get_bucket().blob(f"library/files/{file_id}")
            if not blob.exists():
                return None
            cache_dir = LIBRARY_CACHE_DIR / (_tenant_id.get() or "default")
            cache_dir.mkdir(parents=True, exist_ok=True)
            local_path = cache_dir / file_id
            blob.download_to_filename(str(local_path))
            return local_path, file_info["name"]
        except Exception as exc:
            if not _is_gcs_error(exc):
                raise
            _disable_gcs_fallback(exc)
    file_path = _local_file_path(file_id)
    if not file_path.exists():
        return None
    return file_path, file_info["name"]


def get_file_blob_for_processing(file_id: str) -> tuple[storage.Blob, Dict[str, Any]] | None:
    """Return a GCS blob and its metadata for streamed server-side processing."""
    was_using_gcs = _use_gcs()
    index = _load_index()
    if was_using_gcs and not _use_gcs():
        raise RuntimeError("Google Cloud Storage became unavailable while loading the library.")

    file_info = index.get("files", {}).get(file_id)
    if file_info is None or not _use_gcs():
        return None

    blob_name = file_storage_blob_name(file_id)
    if not _use_gcs():
        raise RuntimeError("Google Cloud Storage became unavailable while locating the file.")
    blob = _get_bucket().blob(blob_name)
    if not blob.exists():
        return None
    blob.reload()
    return blob, dict(file_info)


def replace_file_from_path(
    file_id: str,
    source_path: Path,
    original_path: Path,
) -> int:
    """Replace a library file only after its new contents have been produced."""
    index = _load_index()
    file_info = index.get("files", {}).get(file_id)
    if file_info is None:
        raise FileNotFoundError("File not found in the library.")

    new_size = source_path.stat().st_size
    old_size = int(file_info.get("size", 0) or 0)
    _ensure_storage_capacity(new_size - old_size)

    if _use_gcs():
        blob_name = file_storage_blob_name(file_id)
        if not _use_gcs():
            raise RuntimeError("Google Cloud Storage became unavailable; the original was not changed.")
        blob = _get_bucket().blob(blob_name)
        try:
            blob.upload_from_filename(str(source_path), content_type="video/mp4")
        except Exception as upload_error:
            try:
                blob.upload_from_filename(str(original_path), content_type="video/mp4")
            except Exception as rollback_error:
                logger.exception("Could not restore the original GCS file after replacement failed.")
                raise RuntimeError(
                    "Replacing the video failed, and the original could not be restored automatically."
                ) from rollback_error
            raise RuntimeError("Could not replace the GCS video; the original was restored.") from upload_error

        file_info["size"] = new_size
        try:
            _get_bucket().blob(_index_blob_name()).upload_from_string(
                json.dumps(index, indent=2, ensure_ascii=False),
                content_type="application/json; charset=utf-8",
            )
        except Exception as index_error:
            rollback_errors = []
            try:
                blob.upload_from_filename(str(original_path), content_type="video/mp4")
            except Exception as rollback_error:
                rollback_errors.append(rollback_error)
            file_info["size"] = old_size
            try:
                _get_bucket().blob(_index_blob_name()).upload_from_string(
                    json.dumps(index, indent=2, ensure_ascii=False),
                    content_type="application/json; charset=utf-8",
                )
            except Exception as rollback_error:
                rollback_errors.append(rollback_error)
            if rollback_errors:
                logger.error(
                    "Could not fully restore GCS library state after compression failure: %s",
                    "; ".join(str(error) for error in rollback_errors),
                )
                raise RuntimeError(
                    "The library update failed and could not be fully rolled back automatically. "
                    "Do not retry or delete the file until its storage state is checked."
                ) from rollback_errors[0]
            raise RuntimeError("The library index could not be updated; the original video was restored.") from index_error
        return new_size

    target_path = _local_file_path(file_id)
    file_info["size"] = new_size
    try:
        _save_index(index)
    except Exception:
        file_info["size"] = old_size
        raise

    try:
        source_path.replace(target_path)
    except Exception as replace_error:
        file_info["size"] = old_size
        try:
            _save_index(index)
        except Exception as rollback_error:
            logger.exception("Could not restore local library metadata for %s after compression failure.", file_id)
            raise RuntimeError(
                "The video was not replaced, but its library metadata could not be restored automatically."
            ) from rollback_error
        raise replace_error

    return new_size


def delete_file(file_id: str) -> bool:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False
    try:
        _delete_file_storage(file_id)
    except Exception:
        pass
    del index["files"][file_id]
    for file_info in index.get("files", {}).values():
        audio_dubs = file_info.get("cinema_audio_dubs")
        if isinstance(audio_dubs, dict):
            file_info["cinema_audio_dubs"] = {
                language: audio_id
                for language, audio_id in audio_dubs.items()
                if audio_id != file_id
            }
    _save_index(index)
    return True


def rename_file(file_id: str, new_name: str) -> bool:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False
    index["files"][file_id]["name"] = new_name
    _save_index(index)
    return True


def set_cinema_public(file_id: str, is_public: bool) -> bool:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False
    index["files"][file_id]["cinema_public"] = bool(is_public)
    _save_index(index)
    return True


def get_file_entry(file_id: str) -> Optional[Dict[str, Any]]:
    index = _load_index()
    return index.get("files", {}).get(file_id)


def get_cinema_share_token() -> str | None:
    token = _load_index().get(_CINEMA_SHARE_TOKEN_KEY)
    return token if isinstance(token, str) and token else None


def get_or_create_cinema_share_token() -> str:
    index = _load_index()
    token = index.get(_CINEMA_SHARE_TOKEN_KEY)
    if isinstance(token, str) and token:
        return token

    token = secrets.token_urlsafe(32)
    # The tenant index is private; only the admin sharing endpoint returns this bearer token.
    index[_CINEMA_SHARE_TOKEN_KEY] = token
    _save_index(index)
    return token


def cinema_share_token_is_valid(candidate: str) -> bool:
    stored = get_cinema_share_token()
    return bool(stored and candidate) and hmac.compare_digest(stored, candidate)


def revoke_cinema_share_token() -> bool:
    index = _load_index()
    if not index.pop(_CINEMA_SHARE_TOKEN_KEY, None):
        return False
    _save_index(index)
    return True


def list_all_vtt_files() -> List[Dict[str, Any]]:
    index = _load_index()
    out: List[Dict[str, Any]] = []
    for f_id, finfo in index.get("files", {}).items():
        if finfo.get("type") != "vtt":
            continue
        out.append({"id": f_id, "name": finfo.get("name", ""), "folder": finfo.get("folder", "")})
    out.sort(key=lambda x: (x["folder"].lower(), x["name"].lower()))
    return out


def list_all_audio_files() -> List[Dict[str, Any]]:
    index = _load_index()
    out = [
        {"id": file_id, "name": file_info.get("name", ""), "folder": file_info.get("folder", "")}
        for file_id, file_info in index.get("files", {}).items()
        if file_info.get("type") == "audio"
    ]
    out.sort(key=lambda item: (item["folder"].lower(), item["name"].lower()))
    return out


def set_cinema_metadata(
    file_id: str,
    *,
    public: bool,
    title: str,
    description: str,
    cover_type: str,
    cover_second: float,
    subtitles: Dict[str, str],
    audio_dubs: Dict[str, str] | None = None,
    has_cinema_cover: bool | None = None,
) -> bool:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False
    entry = index["files"][file_id]
    entry["cinema_public"] = bool(public)
    entry["cinema_title"] = (title or "").strip() or entry.get("name", "Video")
    entry["cinema_description"] = (description or "").strip()
    entry["cinema_cover_type"] = cover_type if cover_type in ("frame", "upload") else "frame"
    entry["cinema_cover_second"] = float(cover_second)
    entry["cinema_subtitles"] = dict(subtitles or {})
    if audio_dubs is not None:
        entry["cinema_audio_dubs"] = dict(audio_dubs)
    if has_cinema_cover is not None:
        entry["cinema_has_cover"] = bool(has_cinema_cover)
    entry["cinema_updated_at"] = time.time()
    _save_index(index)
    return True


def attach_generated_subtitle(
    video_id: str,
    vtt_id: str,
    languages: List[str],
) -> bool:
    """Attach a generated VTT without replacing any existing language mapping."""
    index = _load_index()
    files = index.get("files", {})
    video = files.get(video_id)
    subtitle = files.get(vtt_id)
    if not video or video.get("type") != "video":
        return False
    if not subtitle or subtitle.get("type") != "vtt":
        return False

    subtitle["linked_video_id"] = video_id
    cleaned_languages = sorted(
        {str(language).strip().lower() for language in languages if str(language).strip()}
    )
    if len(cleaned_languages) == 1:
        subtitle["language"] = cleaned_languages[0]
    elif cleaned_languages:
        subtitle["languages"] = cleaned_languages

    mappings = video.setdefault("cinema_subtitles", {})
    for language in cleaned_languages:
        mappings.setdefault(language, vtt_id)
    _save_index(index)
    return True


def preserve_linked_subtitle_filename(filename: str, folder_path: str = "") -> str:
    """Choose a free name when an upload would overwrite an already-linked VTT."""
    index = _load_index()
    folder_path = _norm_lib_path(folder_path)
    linked_ids = {
        subtitle_id
        for item in index.get("files", {}).values()
        if item.get("type") == "video"
        for subtitle_id in (item.get("cinema_subtitles") or {}).values()
    }
    linked_ids.update(
        file_id
        for file_id, item in index.get("files", {}).items()
        if item.get("linked_video_id")
    )
    collides_with_linked = any(
        file_id in linked_ids
        and _norm_lib_path(item.get("folder", "")) == folder_path
        and item.get("name") == filename
        for file_id, item in index.get("files", {}).items()
    )
    if not collides_with_linked:
        return filename

    stem = Path(filename).stem
    suffix = Path(filename).suffix
    existing_names = {
        item.get("name")
        for item in index.get("files", {}).values()
        if _norm_lib_path(item.get("folder", "")) == folder_path
    }
    copy_number = 2
    while True:
        candidate = f"{stem} ({copy_number}){suffix}"
        if candidate not in existing_names:
            return candidate
        copy_number += 1


def link_subtitle_by_filename(vtt_id: str, match_name: str | None = None) -> bool:
    """Link a VTT named ``<video>_sub_<language>.vtt`` when its video is unambiguous."""
    index = _load_index()
    files = index.get("files", {})
    subtitle = files.get(vtt_id)
    if not subtitle or subtitle.get("type") != "vtt":
        return False
    stem = Path(match_name or subtitle.get("name", "")).stem
    separator = stem.lower().rfind("_sub_")
    if separator < 0:
        return False
    video_stem = stem[:separator]
    language_suffix = stem[separator + len("_sub_"):]
    languages = language_suffix.lower().split("_")
    if not video_stem or not languages or any(
        len(language) not in (2, 3) or not language.isalpha()
        for language in languages
    ):
        return False

    folder_path = _norm_lib_path(subtitle.get("folder", ""))
    candidates = [
        file_id
        for file_id, item in files.items()
        if item.get("type") == "video"
        and _norm_lib_path(item.get("folder", "")) == folder_path
        and Path(item.get("name", "")).stem.casefold() == video_stem.casefold()
    ]
    if len(candidates) != 1:
        return False
    return attach_generated_subtitle(candidates[0], vtt_id, languages)


def update_file(file_id: str, file_data: bytes, filename: str | None = None) -> bool:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False
    if _read_file_bytes(file_id) is None:
        return False
    _ensure_storage_capacity(len(file_data) - int(index["files"][file_id].get("size", 0) or 0))
    _write_file_bytes(file_id, file_data)
    index["files"][file_id]["size"] = len(file_data)
    if filename:
        index["files"][file_id]["name"] = filename
        index["files"][file_id]["type"] = _library_file_type(
            filename,
            index["files"][file_id].get("type"),
        )
    _save_index(index)
    return True


def rename_folder(folder_id: str, new_name: str) -> bool:
    index = _load_index()
    if folder_id not in index.get("folders", {}):
        return False
    old_info = index["folders"][folder_id]
    old_path = f"{old_info.get('parent', '')}/{old_info['name']}".strip("/")
    new_path = f"{old_info.get('parent', '')}/{new_name}".strip("/")
    index["folders"][folder_id]["name"] = new_name
    for fid, finfo in index.get("folders", {}).items():
        if finfo.get("parent", "").startswith(old_path):
            finfo["parent"] = new_path + finfo["parent"][len(old_path):]
    for fid, finfo in index.get("files", {}).items():
        if finfo.get("folder", "").startswith(old_path):
            finfo["folder"] = new_path + finfo["folder"][len(old_path):]
    _save_index(index)
    return True


def folder_path_exists(folder_path: str) -> bool:
    """True for root (empty), or if a folder with this full path exists in the index."""
    folder_path = (folder_path or "").strip().strip("/")
    if not folder_path:
        return True
    index = _load_index()
    for finfo in index.get("folders", {}).values():
        p = f"{finfo.get('parent', '')}/{finfo['name']}".strip("/")
        if p == folder_path:
            return True
    return False


def move_file_detailed(file_id: str, target_folder: str) -> tuple[bool, str | None]:
    """
    Move a file to target_folder (path string, '' = root).
    Returns (success, error_code): error_code is not_found | bad_folder | duplicate | None.
    """
    index = _load_index()
    if file_id not in index.get("files", {}):
        return False, "not_found"
    target_folder = (target_folder or "").strip().strip("/")
    if not folder_path_exists(target_folder):
        return False, "bad_folder"
    cur = (index["files"][file_id].get("folder") or "").strip().strip("/")
    if cur == target_folder:
        return True, None
    name = index["files"][file_id]["name"]
    for fid, finfo in index.get("files", {}).items():
        if fid == file_id:
            continue
        if (finfo.get("folder") or "").strip().strip("/") == target_folder and finfo.get("name") == name:
            return False, "duplicate"
    index["files"][file_id]["folder"] = target_folder
    _save_index(index)
    return True, None


def move_file(file_id: str, target_folder: str) -> bool:
    ok, _err = move_file_detailed(file_id, target_folder)
    return ok


def copy_file(file_id: str, target_folder: str, new_filename: str | None = None) -> Dict[str, Any] | None:
    index = _load_index()
    if file_id not in index.get("files", {}):
        return None
    file_info = index["files"][file_id]
    source_bytes = _read_file_bytes(file_id)
    if source_bytes is None:
        return None
    _ensure_storage_capacity(len(source_bytes))
    new_file_id = str(uuid.uuid4())
    try:
        _write_file_bytes(new_file_id, source_bytes)
    except Exception:
        return None
    filename = new_filename or file_info["name"]
    target_folder = target_folder.strip("/")
    index.setdefault("files", {})[new_file_id] = {"name": filename, "folder": target_folder, "type": file_info["type"], "size": file_info.get("size", 0)}
    _save_index(index)
    return {"id": new_file_id, "name": filename, "folder": target_folder, "type": file_info["type"]}


def move_folder(folder_id: str, target_parent: str) -> bool:
    index = _load_index()
    if folder_id not in index.get("folders", {}):
        return False
    folder_info = index["folders"][folder_id]
    old_parent = folder_info.get("parent", "")
    old_path = f"{old_parent}/{folder_info['name']}".strip("/")
    new_path = f"{target_parent}/{folder_info['name']}".strip("/")
    index["folders"][folder_id]["parent"] = target_parent.strip("/")
    for fid, finfo in index.get("folders", {}).items():
        if finfo.get("parent", "").startswith(old_path + "/"):
            finfo["parent"] = new_path + finfo["parent"][len(old_path):]
    for fid, finfo in index.get("files", {}).items():
        if finfo.get("folder", "").startswith(old_path + "/") or finfo.get("folder", "") == old_path:
            finfo["folder"] = new_path + finfo["folder"][len(old_path):]
    _save_index(index)
    return True


def _norm_lib_path(p: str) -> str:
    return (p or "").strip().strip("/")


def duplicate_file(file_id: str) -> Dict[str, Any] | None:
    """Copy a library file into the same folder with a unique ``(copie)`` name."""
    index = _load_index()
    if file_id not in index.get("files", {}):
        return None
    if _read_file_bytes(file_id) is None:
        return None
    src = index["files"][file_id]
    folder_path = _norm_lib_path(src.get("folder", ""))
    orig_name = src.get("name", "fichier")
    stem = Path(orig_name).stem
    suffix = Path(orig_name).suffix
    existing = {
        finfo.get("name")
        for _fid, finfo in index["files"].items()
        if _norm_lib_path(finfo.get("folder", "")) == folder_path
    }
    new_name = f"{stem} (copie){suffix}"
    n = 2
    while new_name in existing:
        new_name = f"{stem} (copie {n}){suffix}"
        n += 1
    return copy_file(file_id, folder_path, new_name)


def _duplicate_folder_tree(src_path: str, dst_path: str) -> None:
    src_path = _norm_lib_path(src_path)
    dst_path = _norm_lib_path(dst_path)
    index = _load_index()
    for fid, finfo in list(index.get("files", {}).items()):
        if _norm_lib_path(finfo.get("folder", "")) != src_path:
            continue
        if _read_file_bytes(fid) is None:
            continue
        copy_file(fid, dst_path, finfo.get("name"))

    index = _load_index()
    for _sub_id, sub in list(index.get("folders", {}).items()):
        if _norm_lib_path(sub.get("parent", "")) != src_path:
            continue
        sub_name = sub["name"]
        src_sub = f"{src_path}/{sub_name}".strip("/")
        new_sub_id = str(uuid.uuid4())
        index = _load_index()
        index["folders"][new_sub_id] = {"name": sub_name, "parent": dst_path}
        _save_index(index)
        dst_sub = f"{dst_path}/{sub_name}".strip("/")
        _duplicate_folder_tree(src_sub, dst_sub)


def duplicate_folder(folder_id: str) -> bool:
    """Deep-copy a folder tree as a sibling ``(copie)`` folder."""
    index = _load_index()
    if folder_id not in index.get("folders", {}):
        return False
    info = index["folders"][folder_id]
    parent = _norm_lib_path(info.get("parent", ""))
    old_name = info["name"]
    old_path = f"{parent}/{old_name}".strip("/") if parent else old_name
    subtree_size = sum(
        max(0, int(finfo.get("size", 0) or 0))
        for finfo in index.get("files", {}).values()
        if _norm_lib_path(finfo.get("folder", "")) == old_path
        or _norm_lib_path(finfo.get("folder", "")).startswith(old_path + "/")
    )
    _ensure_storage_capacity(subtree_size)

    sibling_names = {
        finfo["name"]
        for _fid, finfo in index["folders"].items()
        if _norm_lib_path(finfo.get("parent", "")) == parent
    }
    new_name = f"{old_name} (copie)"
    n = 2
    while new_name in sibling_names:
        new_name = f"{old_name} (copie {n})"
        n += 1

    new_folder_id = str(uuid.uuid4())
    index["folders"][new_folder_id] = {"name": new_name, "parent": parent}
    _save_index(index)
    new_path = f"{parent}/{new_name}".strip("/") if parent else new_name

    _duplicate_folder_tree(old_path, new_path)
    return True
