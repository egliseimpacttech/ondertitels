"""Send account invitation emails through Resend."""
import html
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from backend import config


class EmailConfigurationError(RuntimeError):
    pass


class EmailDeliveryError(RuntimeError):
    pass


def invitation_email_configured() -> bool:
    return bool(config.RESEND_API_KEY and config.INVITE_FROM_EMAIL)


INVITATION_SUBJECT = "Invitation à l’espace de travail Ondertitels"


def build_invitation_message(
    recipient: str,
    password_reset_link: str,
    verification_link: str | None,
) -> dict[str, str]:
    """Plain-text invitation an admin can copy and send from their own mailbox."""
    verification_text = (
        f"\n\nConfirmez ensuite votre adresse e-mail : {verification_link}"
        if verification_link
        else ""
    )
    text = (
        "Bonjour,\n\n"
        "Vous êtes autorisé à accéder à l’espace de travail Ondertitels.\n\n"
        f"Définissez votre mot de passe : {password_reset_link}"
        f"{verification_text}\n\n"
        f"Cette invitation a été envoyée à {recipient}."
    )
    return {"to": recipient, "subject": INVITATION_SUBJECT, "text": text}


def validate_invitation_email_config() -> None:
    if not config.RESEND_API_KEY or not config.INVITE_FROM_EMAIL:
        raise EmailConfigurationError(
            "Invitation email is not configured. Set RESEND_API_KEY and INVITE_FROM_EMAIL."
        )


def send_invitation_email(
    recipient: str,
    password_reset_link: str,
    verification_link: str | None,
) -> None:
    validate_invitation_email_config()
    api_key = config.RESEND_API_KEY
    sender = config.INVITE_FROM_EMAIL

    safe_password_link = html.escape(password_reset_link, quote=True)
    safe_recipient = html.escape(recipient)
    verification_html = ""
    if verification_link:
        safe_verification_link = html.escape(verification_link, quote=True)
        verification_html = (
            '<p>Confirmez ensuite votre adresse e-mail : '
            f'<a href="{safe_verification_link}">Confirmer mon adresse e-mail</a>.</p>'
        )

    payload = {
        "from": sender,
        "to": [recipient],
        "subject": INVITATION_SUBJECT,
        "html": (
            "<p>Bonjour,</p>"
            "<p>Vous êtes autorisé à accéder à l’espace de travail Ondertitels.</p>"
            "<p>Définissez votre mot de passe : "
            f'<a href="{safe_password_link}">Créer mon mot de passe</a>.</p>'
            f"{verification_html}"
            f"<p>Cette invitation a été envoyée à {safe_recipient}.</p>"
        ),
        "text": build_invitation_message(recipient, password_reset_link, verification_link)[
            "text"
        ],
    }
    request = Request(
        "https://api.resend.com/emails",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    try:
        with urlopen(request, timeout=20) as response:
            if not 200 <= response.status < 300:
                raise EmailDeliveryError(
                    f"Resend rejected the invitation email (HTTP {response.status})."
                )
    except HTTPError as exc:
        raise EmailDeliveryError(
            f"Resend rejected the invitation email (HTTP {exc.code}). "
            "Check the API key and verified sender address."
        ) from exc
    except (URLError, TimeoutError) as exc:
        raise EmailDeliveryError(
            "Could not connect to Resend to send the invitation email."
        ) from exc
