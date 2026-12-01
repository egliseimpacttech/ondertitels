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
    verification_text = ""
    if verification_link:
        safe_verification_link = html.escape(verification_link, quote=True)
        verification_html = (
            '<p>Confirmez ensuite votre adresse e-mail : '
            f'<a href="{safe_verification_link}">Confirmer mon adresse e-mail</a>.</p>'
        )
        verification_text = f"\n\nConfirmez votre adresse e-mail : {verification_link}"

    payload = {
        "from": sender,
        "to": [recipient],
        "subject": "Invitation à l’espace de travail Ondertitels",
        "html": (
            "<p>Bonjour,</p>"
            "<p>Vous êtes autorisé à accéder à l’espace de travail Ondertitels.</p>"
            "<p>Définissez votre mot de passe : "
            f'<a href="{safe_password_link}">Créer mon mot de passe</a>.</p>'
            f"{verification_html}"
            f"<p>Cette invitation a été envoyée à {safe_recipient}.</p>"
        ),
        "text": (
            "Bonjour,\n\n"
            "Vous êtes autorisé à accéder à l’espace de travail Ondertitels.\n\n"
            f"Définissez votre mot de passe : {password_reset_link}"
            f"{verification_text}\n\n"
            f"Cette invitation a été envoyée à {recipient}."
        ),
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
