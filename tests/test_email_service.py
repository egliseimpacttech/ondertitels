import json
from urllib.error import HTTPError

import pytest

from backend import email_service


class FakeResponse:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None


def test_send_invitation_email_posts_both_links_to_resend(monkeypatch):
    monkeypatch.setattr(email_service.config, "RESEND_API_KEY", "test-api-key")
    monkeypatch.setattr(
        email_service.config,
        "INVITE_FROM_EMAIL",
        "Ondertitels <no-reply@example.com>",
    )
    captured = {}

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["authorization"] = request.get_header("Authorization")
        captured["timeout"] = timeout
        captured["payload"] = json.loads(request.data.decode("utf-8"))
        return FakeResponse()

    monkeypatch.setattr(email_service, "urlopen", fake_urlopen)

    email_service.send_invitation_email(
        "person@example.com",
        "https://auth.example/reset?oobCode=reset",
        "https://auth.example/verify?oobCode=verify",
    )

    assert captured["url"] == "https://api.resend.com/emails"
    assert captured["authorization"] == "Bearer test-api-key"
    assert captured["timeout"] == 20
    assert captured["payload"]["to"] == ["person@example.com"]
    assert "https://auth.example/reset?oobCode=reset" in captured["payload"]["text"]
    assert "https://auth.example/verify?oobCode=verify" in captured["payload"]["text"]
    assert "Créer mon mot de passe" in captured["payload"]["html"]
    assert "Confirmer mon adresse e-mail" in captured["payload"]["html"]


def test_send_invitation_email_requires_configuration(monkeypatch):
    monkeypatch.setattr(email_service.config, "RESEND_API_KEY", "")
    monkeypatch.setattr(email_service.config, "INVITE_FROM_EMAIL", "")

    with pytest.raises(email_service.EmailConfigurationError, match="RESEND_API_KEY"):
        email_service.send_invitation_email(
            "person@example.com",
            "https://auth.example/reset",
            None,
        )


def test_send_invitation_email_surfaces_resend_rejection(monkeypatch):
    monkeypatch.setattr(email_service.config, "RESEND_API_KEY", "test-api-key")
    monkeypatch.setattr(email_service.config, "INVITE_FROM_EMAIL", "no-reply@example.com")

    def reject_request(_request, timeout):
        raise HTTPError("https://api.resend.com/emails", 403, "Forbidden", None, None)

    monkeypatch.setattr(email_service, "urlopen", reject_request)

    with pytest.raises(email_service.EmailDeliveryError, match="HTTP 403"):
        email_service.send_invitation_email(
            "person@example.com",
            "https://auth.example/reset",
            None,
        )


def test_build_invitation_message_contains_links_for_manual_sending():
    message = email_service.build_invitation_message(
        "person@example.com",
        "https://auth.example/reset?oobCode=reset",
        "https://auth.example/verify?oobCode=verify",
    )

    assert message["to"] == "person@example.com"
    assert message["subject"] == email_service.INVITATION_SUBJECT
    assert "https://auth.example/reset?oobCode=reset" in message["text"]
    assert "https://auth.example/verify?oobCode=verify" in message["text"]


def test_build_invitation_message_without_verification_link():
    message = email_service.build_invitation_message(
        "person@example.com", "https://auth.example/reset", None
    )

    assert "Confirmez" not in message["text"]
