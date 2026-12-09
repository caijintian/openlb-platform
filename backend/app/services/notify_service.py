"""Webhook alert dispatcher for WeCom, DingTalk, Feishu, and generic HTTP endpoints."""

import json
import threading

import requests
from sqlalchemy.orm import Session

from ..models import NotifyChannel
from .crypto_service import crypto_service


def send_webhook_sync(channel_type: str, url: str, title: str, text: str) -> None:
    if channel_type in ("wecom", "dingtalk"):
        payload = {"msgtype": "text", "text": {"content": f"[{title}]\n{text}"}}
    elif channel_type == "feishu":
        payload = {"msg_type": "text", "content": {"text": f"[{title}]\n{text}"}}
    else:
        payload = {"title": title, "message": text}

    try:
        requests.post(
            url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            timeout=5,
        )
    except Exception:
        pass


def dispatch_alert(db: Session, event_kind: str, title: str, detail: str) -> None:
    """Dispatch event alerts asynchronously to matching enabled notification channels."""
    channels = db.query(NotifyChannel).filter(NotifyChannel.enabled.is_(True)).all()
    for ch in channels:
        matched = (
            (event_kind == "drift" and ch.on_drift)
            or (event_kind == "failover" and ch.on_failover)
            or (event_kind == "publish_fail" and ch.on_publish_fail)
        )
        if not matched:
            continue
        url = crypto_service.decrypt(ch.webhook_url_enc)
        if not url:
            continue
        threading.Thread(
            target=send_webhook_sync,
            args=(ch.channel_type, url, title, detail),
            daemon=True,
        ).start()
