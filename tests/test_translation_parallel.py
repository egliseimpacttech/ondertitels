import threading
import time
from types import SimpleNamespace

from backend import translation


def test_lingala_translation_runs_concurrently_and_preserves_segment_order(monkeypatch):
    active = 0
    peak_active = 0
    lock = threading.Lock()
    progress = []

    class FakeCompletions:
        def create(self, *, model, messages):
            nonlocal active, peak_active
            text = messages[-1]["content"]
            with lock:
                active += 1
                peak_active = max(peak_active, active)
            try:
                time.sleep({"first": 0.06, "second": 0.01, "third": 0.03, "fourth": 0.02}[text])
                return SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            message=SimpleNamespace(content=f"lingala:{text}")
                        )
                    ]
                )
            finally:
                with lock:
                    active -= 1

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=FakeCompletions())
    )
    monkeypatch.setattr(translation, "OpenAI", lambda **kwargs: fake_client)
    monkeypatch.setattr(translation, "_translation_cache", {})

    results = translation._translate_openai(
        ["first", "second", "third", "fourth"],
        "ln",
        "",
        "test-key",
        progress_callback=lambda done, total: progress.append((done, total)),
    )

    assert results == [
        "lingala:first",
        "lingala:second",
        "lingala:third",
        "lingala:fourth",
    ]
    assert 1 < peak_active <= translation.LINGALA_TRANSLATION_CONCURRENCY
    assert sorted(done for done, _ in progress) == [1, 2, 3, 4]
    assert all(total == 4 for _, total in progress)


def test_openai_translation_uses_bounded_request_timeout(monkeypatch):
    client_options = {}

    class FakeCompletions:
        def create(self, *, model, messages):
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(content="translated")
                    )
                ]
            )

    class FakeOpenAI:
        def __init__(self, **kwargs):
            client_options.update(kwargs)
            self.chat = SimpleNamespace(
                completions=FakeCompletions()
            )

    monkeypatch.setattr(translation, "OpenAI", FakeOpenAI)
    monkeypatch.setattr(translation, "_translation_cache", {})

    result = translation._translate_openai(
        ["hello"],
        "en",
        "",
        "test-key",
    )

    assert result == ["translated"]
    assert client_options["timeout"] == translation.OPENAI_TRANSLATION_TIMEOUT_SECONDS
    assert client_options["max_retries"] == 1


def test_african_languages_use_premium_translation_model(monkeypatch):
    used_models = []

    class FakeCompletions:
        def create(self, *, model, messages):
            used_models.append(model)
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(content="translated")
                    )
                ]
            )

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=FakeCompletions())
    )
    monkeypatch.setattr(translation, "OpenAI", lambda **kwargs: fake_client)
    monkeypatch.setattr(translation, "_translation_cache", {})
    monkeypatch.setattr(
        translation,
        "OPENAI_TRANSLATION_MODEL_MG_KG_TS",
        "gpt-4.1",
    )

    for target_lang in ("ln", "mg", "kg", "ts"):
        translation._translate_openai(
            ["hello"],
            target_lang,
            "",
            "test-key",
        )

    assert used_models == ["gpt-4.1"] * 4
