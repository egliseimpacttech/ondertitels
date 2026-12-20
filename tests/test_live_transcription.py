from io import BytesIO

import pytest
from fastapi import HTTPException, UploadFile
from starlette.requests import Request

from backend import main


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/api/live/translate-chunk",
            "raw_path": b"/api/live/translate-chunk",
            "query_string": b"",
            "headers": [],
            "server": ("test", 80),
            "client": ("test", 1234),
        }
    )


def _audio_upload() -> UploadFile:
    return UploadFile(filename="chunk.webm", file=BytesIO(b"x" * 2048))


@pytest.mark.asyncio
async def test_live_transcription_uses_only_elevenlabs_scribe_v2(monkeypatch, tmp_path):
    called = {}
    monkeypatch.setattr(main.config, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main.config, "LOCAL_INFERENCE", True)
    monkeypatch.setattr(main.config, "ELEVENLABS_API_KEY", "eleven-test-key")
    monkeypatch.setattr(main.config, "HUGGINGFACE_API_TOKEN", "hf-test-key")
    monkeypatch.setattr(main.config, "OPENAI_API_KEY", "openai-test-key")
    monkeypatch.setattr(main.config, "DEEPL_API_KEY", "")
    monkeypatch.setattr(main, "local_translate_available", lambda *_args, **_kwargs: False)
    monkeypatch.setattr(
        main,
        "_elevenlabs_transcribe_file",
        lambda _path, _key, model_id: (
            called.update(model_id=model_id) or [{"text": "Gesproken tekst"}]
        ),
    )
    monkeypatch.setattr(
        main, "local_transcribe_file", lambda *_args, **_kwargs: pytest.fail("Whisper used"), raising=False
    )
    monkeypatch.setattr(
        main, "hf_transcribe_file", lambda *_args, **_kwargs: pytest.fail("Hugging Face used"), raising=False
    )
    monkeypatch.setattr(
        main, "transcribe_audio_chunk", lambda *_args, **_kwargs: pytest.fail("OpenAI used"), raising=False
    )
    monkeypatch.setattr(main, "translate_segments", lambda *_args, **_kwargs: ["Vertaling"])

    result = await main.live_translate_chunk(_request(), _audio_upload(), "nl", "fr")

    assert called["model_id"] == "scribe_v2"
    assert result["text"] == "Gesproken tekst"
    assert result["translation"] == "Vertaling"
    assert result["asr_provider"] == "elevenlabs"


@pytest.mark.asyncio
async def test_live_transcription_requires_elevenlabs_instead_of_whisper_fallback(monkeypatch, tmp_path):
    monkeypatch.setattr(main.config, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main.config, "LOCAL_INFERENCE", True)
    monkeypatch.setattr(main.config, "ELEVENLABS_API_KEY", "")
    monkeypatch.setattr(main.config, "HUGGINGFACE_API_TOKEN", "hf-test-key")
    monkeypatch.setattr(main.config, "OPENAI_API_KEY", "openai-test-key")
    monkeypatch.setattr(main, "local_asr_available", lambda: True)

    with pytest.raises(HTTPException) as exc_info:
        await main.live_translate_chunk(_request(), _audio_upload(), "nl", "fr")

    assert exc_info.value.status_code == 503
    assert "ELEVENLABS_API_KEY" in exc_info.value.detail
    assert not list(tmp_path.iterdir())


def _json_request(path: str) -> Request:
    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "headers": [],
            "server": ("test", 80),
            "client": ("test", 1234),
        }
    )


@pytest.mark.asyncio
async def test_realtime_token_requires_elevenlabs_key(monkeypatch):
    monkeypatch.setattr(main.config, "ELEVENLABS_API_KEY", "")
    with pytest.raises(HTTPException) as exc:
        await main.live_realtime_token(_json_request("/api/live/realtime-token"))
    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_realtime_token_returns_single_use_token(monkeypatch):
    monkeypatch.setattr(main.config, "ELEVENLABS_API_KEY", "eleven-test-key")
    captured = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return b'{"token": "single-use-abc"}'

    def fake_urlopen(req, timeout):
        captured["url"] = req.full_url
        captured["key"] = req.get_header("Xi-api-key")
        return FakeResponse()

    monkeypatch.setattr(main, "urlopen", fake_urlopen)
    result = await main.live_realtime_token(_json_request("/api/live/realtime-token"))
    assert result == {"token": "single-use-abc"}
    assert captured["url"].endswith("/v1/single-use-token/realtime_scribe")
    assert captured["key"] == "eleven-test-key"


@pytest.mark.asyncio
async def test_translate_text_uses_cloud_mt(monkeypatch):
    monkeypatch.setattr(main.config, "LOCAL_INFERENCE", False)
    monkeypatch.setattr(main.config, "OPENAI_API_KEY", "openai-test-key")
    monkeypatch.setattr(main.config, "DEEPL_API_KEY", "")
    monkeypatch.setattr(main, "translate_segments", lambda *_args, **_kwargs: ["Goedemorgen"])
    result = await main.live_translate_text(
        _json_request("/api/live/translate-text"), "Bonjour", "nl", "fr"
    )
    assert result == {"translation": "Goedemorgen", "mt_provider": "deepl_openai"}


@pytest.mark.asyncio
async def test_translate_text_passthrough_for_same_language(monkeypatch):
    monkeypatch.setattr(
        main, "translate_segments", lambda *_args, **_kwargs: pytest.fail("MT called")
    )
    result = await main.live_translate_text(
        _json_request("/api/live/translate-text"), "Bonjour", "fr", "fr"
    )
    assert result == {"translation": "Bonjour", "mt_provider": "passthrough"}
