"""Independent MASTER_KEY AES-256-GCM encryption for SSH keys, passwords, and SSL private keys."""

import base64
import hashlib
import os
from typing import Optional

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..config import settings


class CryptoService:
    def __init__(self, master_key: str) -> None:
        key_bytes = hashlib.sha256(master_key.encode("utf-8")).digest()
        self._aesgcm = AESGCM(key_bytes)

    def encrypt(self, plaintext: Optional[str]) -> Optional[str]:
        if plaintext is None or plaintext == "":
            return None
        nonce = os.urandom(12)
        ct = self._aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)
        return "v1:" + base64.b64encode(nonce + ct).decode("ascii")

    def decrypt(self, stored: Optional[str]) -> Optional[str]:
        if not stored:
            return None
        if not stored.startswith("v1:"):
            return stored
        raw = base64.b64decode(stored[3:])
        nonce, ct = raw[:12], raw[12:]
        return self._aesgcm.decrypt(nonce, ct, None).decode("utf-8")


crypto_service = CryptoService(settings.master_key)
