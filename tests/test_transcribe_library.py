import pytest
from starlette.requests import Request
import uuid

from backend import library, main


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/api/transcribe-library",
            "raw_path": b"/api/transcribe-library",
            "query_string": b"",
            "headers": [],
            "server": ("test", 80),
            "client": ("test", 1234),
        }
    )


@pytest.mark.asyncio
async def test_gcs_library_video_transcription_uses_signed_url_without_local_video_copy(monkeypatch, tmp_path):
    tasks = []
    signed_urls = []
    entry = {"name": "sermon.mp4", "type": "video", "size": 5_000_000_000}

    monkeypatch.setattr(library, "get_file_entry", lambda _file_id: entry)
    monkeypatch.setattr(library, "is_gcs_active", lambda: True)
    monkeypatch.setattr(library, "file_storage_blob_name", lambda file_id: f"library/files/{file_id}")
    monkeypatch.setattr(
        library,
        "get_file_path",
        lambda _file_id: pytest.fail("GCS video transcription must not download the full video"),
    )
    monkeypatch.setattr(
        main,
        "_signed_gcs_get_url",
        lambda blob_name, expires_seconds: signed_urls.append((blob_name, expires_seconds)) or "https://storage.example/sermon",
    )
    monkeypatch.setattr(main, "set_job_progress", lambda *_args: None)
    monkeypatch.setattr(main.config, "OUTPUT_DIR", tmp_path / "output")
    monkeypatch.setattr(main.asyncio, "create_task", tasks.append)

    result = await main.transcribe_only_from_library(_request(), "video-1", "false")

    assert result["job_id"]
    assert signed_urls == [
        ("library/files/video-1", main.TRANSCRIPTION_TIMEOUT_SECONDS + 600)
    ]
    assert len(tasks) == 1
    tasks[0].close()


def test_gcs_video_worker_extracts_audio_from_signed_url_and_cleans_up(monkeypatch, tmp_path):
    audio_path = tmp_path / "job-1_audio.mp3"
    monkeypatch.setattr(main.config, "UPLOAD_DIR", tmp_path)
    extracted = []
    progress = []

    class Process:
        returncode = 0

        def poll(self):
            return self.returncode

    def fake_popen(command, **kwargs):
        extracted.append((command, kwargs))
        audio_path.write_bytes(b"audio")
        return Process()

    transcribed = []
    monkeypatch.setattr(main.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(main, "_job_is_cancelled", lambda _job_id: False)
    monkeypatch.setattr(
        main,
        "_run_transcription_only",
        lambda *args: transcribed.append(args),
    )

    main._run_transcription_only_from_gcs_video(
        "job-1",
        "https://storage.example/signed",
        tmp_path / "job-1.vtt",
        False,
        lambda percent, message: progress.append((percent, message)),
    )

    command, options = extracted[0]
    assert command[command.index("-i") + 1] == "https://storage.example/signed"
    assert options["stderr"] is not None
    assert transcribed[0][1] == audio_path
    assert progress[0][0] == 5
    assert not audio_path.exists()


def test_gcs_video_worker_stops_ffmpeg_when_cancelled(monkeypatch, tmp_path):
    states = iter([False, True])
    terminated = []
    transcribed = []

    class Process:
        returncode = None

        def poll(self):
            return None

        def terminate(self):
            terminated.append(True)
            self.returncode = 0

        def wait(self, timeout=None):
            self.returncode = 0

    monkeypatch.setattr(main.config, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "_job_is_cancelled", lambda _job_id: next(states))
    monkeypatch.setattr(main.subprocess, "Popen", lambda *_args, **_kwargs: Process())
    monkeypatch.setattr(
        main,
        "_run_transcription_only",
        lambda *args: transcribed.append(args),
    )

    main._run_transcription_only_from_gcs_video(
        "job-cancelled",
        "https://storage.example/signed",
        tmp_path / "job-cancelled.vtt",
        False,
        lambda *_args: None,
    )

    assert terminated
    assert not transcribed


def test_transcription_progress_marks_unknown_duration_and_has_no_eta(monkeypatch):
    updates = []
    monkeypatch.setattr(main, "set_job_progress", lambda _job_id, value: updates.append(value))

    main._set_transcription_progress("job-1", 10, "Transcribing…")
    main._set_transcription_progress("job-1", 90, "Generating VTT file…")

    assert updates[0]["indeterminate"] is True
    assert updates[0]["eta_seconds"] is None
    assert updates[1]["indeterminate"] is False
    assert updates[1]["eta_seconds"] is None


@pytest.mark.asyncio
async def test_cancel_background_job_marks_it_as_cancelled(monkeypatch):
    job_id = str(uuid.uuid4())
    main.job_progress[job_id] = {
        "progress": 25,
        "message": "Transcribing…",
        "done": False,
        "cancellable": True,
    }
    monkeypatch.setattr(main, "_persist_job_progress", lambda *_args: None)

    status = await main.cancel_background_job(job_id)

    assert status["done"] is True
    assert status["cancelled"] is True
    assert status["error"] is None
    assert main._job_is_cancelled(job_id)
    main.set_job_progress(job_id, {"progress": 100, "message": "Done.", "done": True})
    assert main.job_progress[job_id]["cancelled"] is True


@pytest.mark.asyncio
async def test_cancel_background_job_rejects_non_transcription_jobs():
    job_id = str(uuid.uuid4())
    main.job_progress[job_id] = {"progress": 25, "message": "Working…", "done": False}

    with pytest.raises(main.HTTPException) as exc_info:
        await main.cancel_background_job(job_id)

    assert exc_info.value.status_code == 400


def test_transcription_job_reports_normalized_detected_language(monkeypatch, tmp_path):
    updates = []
    monkeypatch.setattr(main, "_job_is_cancelled", lambda _job_id: False)
    monkeypatch.setattr(
        main,
        "_transcribe_with_cancellation",
        lambda *_args: [{"start": 0, "end": 1, "text": "Bonjour", "language": "French"}],
    )
    monkeypatch.setattr(main, "_persist_job_output_to_gcs", lambda *_args: None)
    monkeypatch.setattr(main, "set_job_progress", lambda _job_id, payload: updates.append(payload))

    main._run_transcription_only(
        "job-language",
        tmp_path / "sermon.mp4",
        tmp_path / "sermon.vtt",
        False,
        lambda *_args: None,
    )

    assert updates[-1]["detected_language"] == "fr"
