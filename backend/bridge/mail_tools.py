"""Real mailbox access over IMAP and SMTP, using only the standard library.

Configuration (backend/.env or the launcher)::

    JARVIS_EMAIL_ADDRESS = you@gmail.com
    JARVIS_EMAIL_PASSWORD = app-specific password
    # Optional overrides; otherwise derived from the address domain:
    JARVIS_IMAP_HOST, JARVIS_IMAP_PORT, JARVIS_SMTP_HOST, JARVIS_SMTP_PORT

Nothing is sent without the on-screen approval handled by the tool layer.
"""

from __future__ import annotations

import email
import imaplib
import os
import re
import smtplib
import ssl
from email.header import decode_header, make_header
from email.message import EmailMessage
from email.utils import parsedate_to_datetime
from typing import Any

DEFAULT_IMAP_PORT = 993
DEFAULT_SMTP_PORT = 587


def mail_config() -> dict[str, Any] | None:
    address = os.environ.get("JARVIS_EMAIL_ADDRESS", "").strip()
    password = os.environ.get("JARVIS_EMAIL_PASSWORD", "")
    if not address or not password or "@" not in address:
        return None
    domain = address.rsplit("@", 1)[-1].lower()
    if domain in {"gmail.com", "googlemail.com"}:
        imap_default, smtp_default = "imap.gmail.com", "smtp.gmail.com"
    elif domain in {"outlook.com", "hotmail.com", "live.com"}:
        imap_default, smtp_default = "outlook.office365.com", "smtp.office365.com"
    elif domain == "yahoo.com":
        imap_default, smtp_default = "imap.mail.yahoo.com", "smtp.mail.yahoo.com"
    else:
        imap_default, smtp_default = f"imap.{domain}", f"smtp.{domain}"
    return {
        "address": address,
        "password": password,
        "imap": os.environ.get("JARVIS_IMAP_HOST", imap_default),
        "imap_port": int(os.environ.get("JARVIS_IMAP_PORT", DEFAULT_IMAP_PORT)),
        "smtp": os.environ.get("JARVIS_SMTP_HOST", smtp_default),
        "smtp_port": int(os.environ.get("JARVIS_SMTP_PORT", DEFAULT_SMTP_PORT)),
    }


def mail_configured() -> bool:
    return mail_config() is not None


def _missing_error() -> RuntimeError:
    return RuntimeError(
        "Email is not configured. Add JARVIS_EMAIL_ADDRESS and "
        "JARVIS_EMAIL_PASSWORD (an app password, not the normal password) to "
        "backend/.env, then restart the bridge."
    )


def _decode(value: Any) -> str:
    if not value:
        return ""
    try:
        return str(make_header(decode_header(str(value)))).strip()
    except Exception:
        return str(value).strip()


def _plain_body(message: email.message.Message, limit: int = 900) -> str:
    if message.is_multipart():
        for part in message.walk():
            disposition = str(part.get("Content-Disposition") or "")
            if part.get_content_type() == "text/plain" and "attachment" not in disposition:
                payload = part.get_payload(decode=True) or b""
                charset = part.get_content_charset() or "utf-8"
                return payload.decode(charset, "replace").strip()[:limit]
        for part in message.walk():
            if part.get_content_type() == "text/html":
                payload = part.get_payload(decode=True) or b""
                charset = part.get_content_charset() or "utf-8"
                text = payload.decode(charset, "replace")
                return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text)).strip()[:limit]
        return ""
    payload = message.get_payload(decode=True) or b""
    charset = message.get_content_charset() or "utf-8"
    return payload.decode(charset, "replace").strip()[:limit]


def _when(message: email.message.Message) -> str:
    raw = str(message.get("Date") or "")
    try:
        return parsedate_to_datetime(raw).isoformat(timespec="minutes")
    except Exception:
        return raw[:40]


def inbox_mail(limit: int = 10, unread_only: bool = True) -> list[dict[str, str]]:
    config = mail_config()
    if config is None:
        raise _missing_error()
    limit = max(1, min(int(limit or 10), 25))
    connection = imaplib.IMAP4_SSL(config["imap"], config["imap_port"])
    try:
        connection.login(config["address"], config["password"])
        connection.select("INBOX")
        status, data = connection.search(None, "UNSEEN" if unread_only else "ALL")
        if status != "OK":
            raise RuntimeError("The mailbox refused the search request.")
        ids = (data[0] or b"").split()
        items: list[dict[str, str]] = []
        for uid in reversed(ids[-limit:]):
            status, fetched = connection.fetch(uid, "(BODY.PEEK[])")
            if status != "OK" or not fetched:
                continue
            raw = next(
                (entry[1] for entry in fetched if isinstance(entry, tuple) and len(entry) > 1),
                b"",
            )
            message = email.message_from_bytes(raw)
            items.append(
                {
                    "uid": uid.decode("ascii", "replace"),
                    "from": _decode(message.get("From")),
                    "subject": _decode(message.get("Subject")) or "(no subject)",
                    "date": _when(message),
                    "snippet": re.sub(r"\s+", " ", _plain_body(message, 300)).strip(),
                }
            )
        return items
    finally:
        try:
            connection.logout()
        except Exception:
            pass


def read_mail(uid: str, limit: int = 5000) -> dict[str, str]:
    config = mail_config()
    if config is None:
        raise _missing_error()
    clean_uid = str(uid or "").strip()
    if not clean_uid.isdigit():
        raise ValueError("A numeric message uid is required (take it from the inbox listing).")
    connection = imaplib.IMAP4_SSL(config["imap"], config["imap_port"])
    try:
        connection.login(config["address"], config["password"])
        connection.select("INBOX")
        status, fetched = connection.fetch(clean_uid.encode(), "(BODY.PEEK[])")
        if status != "OK" or not fetched:
            raise RuntimeError(f"No message with uid {clean_uid}.")
        raw = next(
            (entry[1] for entry in fetched if isinstance(entry, tuple) and len(entry) > 1),
            b"",
        )
        message = email.message_from_bytes(raw)
        return {
            "uid": clean_uid,
            "from": _decode(message.get("From")),
            "to": _decode(message.get("To")),
            "subject": _decode(message.get("Subject")) or "(no subject)",
            "date": _when(message),
            "body": _plain_body(message, limit),
        }
    finally:
        try:
            connection.logout()
        except Exception:
            pass


def send_mail(to: str, subject: str, body: str) -> str:
    config = mail_config()
    if config is None:
        raise _missing_error()
    recipient = str(to or "").strip()
    if "@" not in recipient:
        raise ValueError("A valid recipient address is required.")
    message = EmailMessage()
    message["From"] = config["address"]
    message["To"] = recipient
    message["Subject"] = str(subject or "").strip() or "(no subject)"
    message.set_content(str(body or "").strip() or " ")

    with smtplib.SMTP(config["smtp"], config["smtp_port"], timeout=30) as server:
        server.ehlo()
        server.starttls(context=ssl.create_default_context())
        server.login(config["address"], config["password"])
        server.send_message(message)
    return f"Sent to {recipient}."
