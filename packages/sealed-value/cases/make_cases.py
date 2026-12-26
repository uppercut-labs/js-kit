"""Writes cases/sealed-value.json with Python's `cryptography`, so that the package is not its own referee.

    uv run --no-project --with cryptography cases/make_cases.py           # write the file
    uv run --no-project --with cryptography cases/make_cases.py --check   # exit 1 if it would change

The keys and IVs here are fixed so the file comes out the same every time. Real values get a random
IV for every seal, and these keys protect nothing.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
from pathlib import Path
from typing import Final

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CASES_FILE: Final[Path] = Path(__file__).resolve().with_name("sealed-value.json")
KEY_A: Final[bytes] = bytes(range(32))
KEY_B: Final[bytes] = bytes(range(100, 132))
IV: Final[bytes] = bytes(range(200, 212))
PURPOSE: Final[tuple[str, ...]] = ("calendar_grant.refresh_token", "user-1")


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def hkdf(secret: bytes, salt: str, info: str) -> bytes:
    return HKDF(SHA256(), 32, salt.encode("utf-8"), info.encode("utf-8")).derive(secret)


def json_text(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def seal(plaintext: str, key_id: str, key: bytes, purpose: tuple[str, ...], expiry: str = "-") -> str:
    additional_data: bytes = json_text(["sv1", key_id, expiry, *purpose]).encode("utf-8")
    box: bytes = AESGCM(hkdf(key, "", "sealed-value v1")).encrypt(IV, plaintext.encode("utf-8"), additional_data)
    return f"sv1.{key_id}.{expiry}.{b64url(IV)}.{b64url(box)}"


def opened_cases() -> list[dict[str, object]]:
    cases: list[tuple[str, str, str, bytes, tuple[str, ...], str]] = [
        ("a token under the current key", "refresh-token-1", "2026-b", KEY_B, PURPOSE, "-"),
        ("a token under an older key", "refresh-token-1", "2026-a", KEY_A, PURPOSE, "-"),
        ("an empty text", "", "2026-b", KEY_B, PURPOSE, "-"),
        ("text beyond ASCII", "caf\u00e9 \u20ac \U0001f600\n\u0000", "2026-b", KEY_B, PURPOSE, "-"),
        ("a purpose of one part", "secret", "2026-b", KEY_B, ("webhook_secret",), "-"),
        ("a purpose with quotes and accents", "secret", "2026-b", KEY_B, ('a "b" \\ \u00e9', "c"), "-"),
        ("one second before its expiry", "secret", "2026-b", KEY_B, PURPOSE, "1800000001"),
    ]
    return [
        {
            "name": name,
            "sealed": seal(plaintext, key_id, key, purpose, expiry),
            "purpose": list(purpose),
            "plaintext": plaintext,
            "needsReseal": key_id != "2026-b",
        }
        for name, plaintext, key_id, key, purpose, expiry in cases
    ]


def refused_cases() -> list[dict[str, object]]:
    good: str = seal("secret", "2026-b", KEY_B, PURPOSE)
    expiring: str = seal("secret", "2026-b", KEY_B, PURPOSE, "1800000000")
    head, body = good.rsplit(".", 1)
    short: str = b64url(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))[:-3])
    # The body is 22 bytes, so its last letter carries four spare bits, all zero when written properly.
    respelled: str = body[:-1] + chr(ord(body[-1]) + 1)
    changed: str = ("B" if body[0] == "A" else "A") + body[1:]
    cases: list[tuple[str, str, tuple[str, ...], str]] = [
        ("another user's value", good, ("calendar_grant.refresh_token", "user-2"), "not-authentic"),
        ("another column of the same user", good, ("calendar_grant.access_token", "user-1"), "not-authentic"),
        ("the same letters split another way", good, ("calendar_grant.refresh_tokenuser-1",), "not-authentic"),
        ("the parts in another order", good, (PURPOSE[1], PURPOSE[0]), "not-authentic"),
        ("one letter of the ciphertext changed", f"{head}.{changed}", PURPOSE, "not-authentic"),
        ("three bytes cut off the end", f"{head}.{short}", PURPOSE, "not-authentic"),
        ("the IV changed", good.replace(b64url(IV), b64url(bytes(12))), PURPOSE, "not-authentic"),
        ("relabelled with another key's id", good.replace("2026-b", "2026-a"), PURPOSE, "not-authentic"),
        ("sealed with a key nobody has", seal("secret", "2026-b", bytes(32), PURPOSE), PURPOSE, "not-authentic"),
        ("an expiry pushed back", expiring.replace("1800000000", "1900000000"), PURPOSE, "not-authentic"),
        ("an expiry taken off", expiring.replace("1800000000", "-"), PURPOSE, "not-authentic"),
        ("a key id that is not configured", seal("secret", "2025-z", KEY_A, PURPOSE), PURPOSE, "unknown-key"),
        ("a key id that every object has", seal("secret", "constructor", KEY_A, PURPOSE), PURPOSE, "unknown-key"),
        ("at its expiry", expiring, PURPOSE, "expired"),
        ("an empty text in place of a sealed value", "", PURPOSE, "malformed"),
        ("the secret itself, never sealed", "refresh-token-1", PURPOSE, "malformed"),
        ("a later version", good.replace("sv1", "sv2"), PURPOSE, "malformed"),
        ("a part missing", good.replace(".-.", "."), PURPOSE, "malformed"),
        ("the same bytes spelled another way", f"{head}.{respelled}", PURPOSE, "malformed"),
        ("white space around it", f" {good}\n", PURPOSE, "malformed"),
        ("too short to hold a tag", f"{head}.AAAA", PURPOSE, "malformed"),
    ]
    return [
        {"name": name, "sealed": sealed, "purpose": list(purpose), "reason": reason}
        for name, sealed, purpose, reason in cases
    ]


def older_cases() -> list[dict[str, object]]:
    """Values packed the ways hand-written code packs them, each with the description that opens it."""
    text: str = "older secret \u00e9"
    plain: bytes = text.encode("utf-8")
    passphrase: str = "a passphrase, \u00e9"

    def box(key: bytes, additional_data: str) -> tuple[bytes, bytes]:
        sealed: bytes = AESGCM(key).encrypt(IV, plain, additional_data.encode("utf-8"))
        return sealed[:-16], sealed[-16:]

    derived, derived_tag = box(hkdf(KEY_A, "", "app seal v1"), "state-1")
    plain_key, plain_key_tag = box(KEY_A, "")
    bound, bound_tag = box(KEY_A, "app|owner-1|provider")
    phrase, phrase_tag = box(hkdf(passphrase.encode("utf-8"), "app/setup/v1", ""), "")
    hashed, hashed_tag = box(hashlib.sha256(passphrase.encode("utf-8")).digest(), "")
    salted, salted_tag = box(
        hkdf(KEY_A, "https://issuer.example.test", "state-seal-v1"), '["state-v1","user-1",1800000000]'
    )
    raw: dict[str, str] = {"kind": "raw", "base64": b64(KEY_A)}
    base64_secret: dict[str, str] = {"kind": "base64", "value": b64url(KEY_A)}
    text_secret: dict[str, str] = {"kind": "text", "value": passphrase}
    return [
        {
            "name": "one base64url text with the tag last, a derived key and a bound state",
            "layout": {"kind": "iv-ciphertext-tag", "text": b64url(IV + derived + derived_tag)},
            "key": {"kind": "hkdf-sha256", "secret": base64_secret, "salt": "", "info": "app seal v1"},
            "additionalData": "state-1",
            "plaintext": text,
        },
        {
            "name": "one base64url text with the tag in the middle, bound to nothing",
            "layout": {"kind": "iv-tag-ciphertext", "text": b64url(IV + plain_key_tag + plain_key)},
            "key": raw,
            "additionalData": "",
            "plaintext": text,
        },
        {
            "name": "one base64 text with the tag in the middle and a hashed passphrase",
            "layout": {"kind": "iv-tag-ciphertext", "text": b64(IV + hashed_tag + hashed)},
            "key": {"kind": "sha256", "text": passphrase},
            "additionalData": "",
            "plaintext": text,
        },
        {
            "name": "three base64 columns",
            "layout": {"kind": "separate", "iv": b64(IV), "ciphertext": b64(bound), "tag": b64(bound_tag)},
            "key": raw,
            "additionalData": "app|owner-1|provider",
            "plaintext": text,
        },
        {
            "name": "two columns, with a passphrase through HKDF",
            "layout": {"kind": "separate", "iv": b64(IV), "ciphertext": b64(phrase + phrase_tag)},
            "key": {"kind": "hkdf-sha256", "secret": text_secret, "salt": "app/setup/v1", "info": ""},
            "additionalData": "",
            "plaintext": text,
        },
        {
            "name": "two base64url columns, a salted key and JSON as the additional data",
            "layout": {"kind": "separate", "iv": b64url(IV), "ciphertext": b64url(salted + salted_tag)},
            "key": {
                "kind": "hkdf-sha256",
                "secret": base64_secret,
                "salt": "https://issuer.example.test",
                "info": "state-seal-v1",
            },
            "additionalData": '["state-v1","user-1",1800000000]',
            "plaintext": text,
        },
    ]


def cases_text() -> str:
    document: dict[str, object] = {
        "keys": {"2026-a": b64(KEY_A), "2026-b": b64url(KEY_B)},
        "currentKeyId": "2026-b",
        "now": "2027-01-15T08:00:00.000Z",
        "opened": opened_cases(),
        "refused": refused_cases(),
        "older": older_cases(),
    }
    return json.dumps(document, indent=2) + "\n"


def main() -> int:
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description="Write cases/sealed-value.json.")
    parser.add_argument("--check", action="store_true", help="exit 1 if the file is out of date")
    arguments: argparse.Namespace = parser.parse_args()
    text: str = cases_text()
    if not arguments.check:
        CASES_FILE.write_text(text, encoding="utf-8")
        return 0
    if not CASES_FILE.exists() or CASES_FILE.read_text(encoding="utf-8") != text:
        print(f"{CASES_FILE.name} is out of date: run {Path(__file__).name}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
