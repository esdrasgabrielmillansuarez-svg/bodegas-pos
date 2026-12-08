#!/usr/bin/env python3
"""Servidor local de Bodegas con sincronización PC ↔ móvil por WiFi.

Uso:
    python3 lan_server.py
    python3 lan_server.py --port 8787
    python3 lan_server.py --host 127.0.0.1   # solo esta PC

La PC abre http://localhost:8787 y muestra un QR. El móvil escanea el QR
estando en la misma red WiFi. Cada equipo conserva su copia en IndexedDB y
la PC guarda la copia central en .data/bodegas-lan.sqlite3.

No requiere internet ni dependencias externas.
"""
import argparse
import base64
import binascii
import hashlib
import hmac
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / ".data"
DB_PATH = DATA_DIR / "bodegas-lan.sqlite3"
TOKEN_PATH = DATA_DIR / "lan-token"
TOKEN = ""
MAX_BODY = 40 * 1024 * 1024

# Asistente de IA: la clave vive solo en el servidor, nunca en el navegador.
AI_CONFIG_NAME = "ai.json"
AI_MAX_MESSAGES = 24
AI_MAX_CHARS = 24000
AI_TIMEOUT = 45
AI_PRESETS = {
    "openai": ("https://api.openai.com/v1", "gpt-4o-mini"),
    "deepseek": ("https://api.deepseek.com/v1", "deepseek-chat"),
    "gemini": ("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.0-flash"),
    "groq": ("https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"),
    "openrouter": ("https://openrouter.ai/api/v1", "openai/gpt-4o-mini"),
    "custom": ("", ""),
}
# Cifrado en reposo de la clave de IA (solo biblioteca estándar).
AI_CIPHER_VERSION = "v1"
AI_CIPHER_SALT = b"bodegas-ai-enc-v1"
AI_KEY_NAME = "ai.key"
AI_LOCK = threading.Lock()
_AI_MASTER_KEY = None

# Tiendas que viajan entre equipos. El outbox y los ajustes de LAN se quedan
# en cada dispositivo.
STORES = {
    "products", "movements", "sales", "sale_items", "payments",
    "customers", "receivables", "abonos", "cash_sessions", "meta",
    "invoices", "fiscal_notes",
}
APPEND_ONLY = {
    "movements", "sales", "sale_items", "payments", "abonos", "cash_sessions",
    "invoices", "fiscal_notes",
}
MUTABLE = {"products", "customers", "receivables", "meta"}

# Metadatos propios de cada equipo: numeración, serie e identificadores de LAN.
LOCAL_META_PREFIXES = (
    "lan_", "fiscal_counter_", "fiscal_serie", "fiscal_hash_",
    "fiscal_note_counter_", "fiscal_note_hash_",
)

DB_LOCK = threading.RLock()
CHANGE_COND = threading.Condition(DB_LOCK)


def now_ms() -> int:
    return int(time.time() * 1000)


def lan_ip() -> str:
    """IP de la PC en la red local, sin enviar tráfico."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("8.8.8.8", 80))
            ip = sock.getsockname()[0]
        finally:
            sock.close()
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    try:
        # Sin ruta a internet, `hostname -I` suele dar la IP de la WiFi.
        output = subprocess.check_output(["hostname", "-I"], text=True, timeout=2)
        for ip in output.split():
            if ip and not ip.startswith("127.") and ":" not in ip:
                return ip
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    return "127.0.0.1"


def ensure_data() -> str:
    DATA_DIR.mkdir(exist_ok=True)
    if TOKEN_PATH.exists():
        token = TOKEN_PATH.read_text(encoding="utf-8").strip()
        if token:
            return token
    token = secrets.token_urlsafe(18)
    TOKEN_PATH.write_text(token + "\n", encoding="utf-8")
    try:
        TOKEN_PATH.chmod(0o600)
    except OSError:
        pass
    return token


def ai_config_path() -> Path:
    return DATA_DIR / AI_CONFIG_NAME


def ai_key_path() -> Path:
    """Clave maestra del cifrado: fuera del proyecto para que copiar .data no baste."""
    override = os.environ.get("BODEGAS_AI_KEY_FILE", "").strip()
    if override:
        return Path(override).expanduser()
    try:
        home = Path.home()
    except RuntimeError:
        home = ROOT
    return home / ".config" / "bodegas" / AI_KEY_NAME


def _derive_passphrase(secret: str) -> bytes:
    try:
        return hashlib.scrypt(
            secret.encode("utf-8"), salt=AI_CIPHER_SALT, n=16384, r=8, p=1, dklen=32
        )
    except (AttributeError, ValueError):
        return hashlib.pbkdf2_hmac(
            "sha256", secret.encode("utf-8"), AI_CIPHER_SALT, 200000, dklen=32
        )


def _ai_master_key() -> bytes:
    """Clave de 32 bytes: de BODEGAS_AI_SECRET o de un archivo local con permisos 600."""
    global _AI_MASTER_KEY
    if _AI_MASTER_KEY is not None:
        return _AI_MASTER_KEY

    secret = os.environ.get("BODEGAS_AI_SECRET", "").strip()
    if secret:
        key = _derive_passphrase(secret)
    else:
        path = ai_key_path()
        key = b""
        try:
            raw = base64.b64decode(path.read_text(encoding="utf-8").strip(), validate=True)
            if len(raw) == 32:
                key = raw
        except (OSError, ValueError, binascii.Error):
            key = b""
        if not key:
            key = secrets.token_bytes(32)
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(base64.b64encode(key).decode("ascii") + "\n", encoding="utf-8")
                path.chmod(0o600)
                path.parent.chmod(0o700)
            except OSError:
                # Sin permiso de escritura queda solo en memoria.
                pass

    _AI_MASTER_KEY = key
    return key


def _hkdf(ikm: bytes, info: bytes, length: int = 32) -> bytes:
    prk = hmac.new(AI_CIPHER_SALT, ikm, hashlib.sha256).digest()
    out = b""
    block = b""
    counter = 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        out += block
        counter += 1
    return out[:length]


def _keystream(key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out += hmac.new(key, nonce + counter.to_bytes(8, "big"), hashlib.sha256).digest()
        counter += 1
    return bytes(out[:length])


def encrypt_secret(plain: str) -> str:
    """Cifra con keystream HMAC-SHA256 + etiqueta de autenticación (encrypt-then-MAC)."""
    master = _ai_master_key()
    enc_key = _hkdf(master, b"enc")
    mac_key = _hkdf(master, b"mac")
    nonce = secrets.token_bytes(16)
    data = plain.encode("utf-8")
    cipher = bytes(a ^ b for a, b in zip(data, _keystream(enc_key, nonce, len(data))))
    tag = hmac.new(
        mac_key, AI_CIPHER_VERSION.encode("ascii") + nonce + cipher, hashlib.sha256
    ).digest()[:16]
    parts = (
        AI_CIPHER_VERSION,
        base64.urlsafe_b64encode(nonce).decode("ascii"),
        base64.urlsafe_b64encode(cipher).decode("ascii"),
        base64.urlsafe_b64encode(tag).decode("ascii"),
    )
    return ":".join(parts)


def decrypt_secret(token: str) -> str:
    version, nonce_b64, cipher_b64, tag_b64 = str(token).split(":")
    if version != AI_CIPHER_VERSION:
        raise ValueError("versión de cifrado desconocida")
    nonce = base64.urlsafe_b64decode(nonce_b64)
    cipher = base64.urlsafe_b64decode(cipher_b64)
    tag = base64.urlsafe_b64decode(tag_b64)
    master = _ai_master_key()
    mac_key = _hkdf(master, b"mac")
    expected = hmac.new(
        mac_key, version.encode("ascii") + nonce + cipher, hashlib.sha256
    ).digest()[:16]
    if not hmac.compare_digest(expected, tag):
        raise ValueError("no se pudo descifrar la clave")
    enc_key = _hkdf(master, b"enc")
    data = bytes(a ^ b for a, b in zip(cipher, _keystream(enc_key, nonce, len(cipher))))
    return data.decode("utf-8")


class AIError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _read_ai_file() -> dict:
    path = ai_config_path()
    if not path.exists():
        return {}
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_ai_file(data: dict) -> None:
    path = ai_config_path()
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass


def _stored_key(data: dict):
    """Devuelve (clave, bloqueada, texto_plano_por_migrar)."""
    token = data.get("api_key_enc")
    if token:
        try:
            return decrypt_secret(str(token)), False, False
        except ValueError:
            return "", True, False
    plain = str(data.get("api_key") or "").strip()
    if plain:
        return plain, False, True
    return "", False, False


def _migrate_plaintext_key(stored_key: str) -> None:
    """Cifra una clave antigua guardada en texto plano."""
    try:
        with AI_LOCK:
            fresh = _read_ai_file()
            if not fresh.get("api_key") or fresh.get("api_key_enc"):
                return
            fresh.pop("api_key", None)
            fresh["api_key_enc"] = encrypt_secret(stored_key)
            _write_ai_file(fresh)
    except (OSError, ValueError):
        pass


def load_ai_config() -> dict:
    """Lee la configuración de IA del archivo y del entorno (el entorno manda)."""
    data = _read_ai_file()
    stored_key, key_locked, needs_migration = _stored_key(data)
    if needs_migration and stored_key:
        _migrate_plaintext_key(stored_key)

    provider = str(data.get("provider") or os.environ.get("BODEGAS_AI_PROVIDER") or "openai").strip().lower()
    if provider not in AI_PRESETS:
        provider = "custom"
    preset_base, preset_model = AI_PRESETS.get(provider, ("", ""))

    base_url = os.environ.get("BODEGAS_AI_BASE_URL") or data.get("base_url") or preset_base
    model = os.environ.get("BODEGAS_AI_MODEL") or data.get("model") or preset_model
    api_key = os.environ.get("BODEGAS_AI_KEY") or stored_key

    if api_key:
        key_locked = False

    return {
        "provider": provider,
        "base_url": str(base_url).strip().rstrip("/"),
        "model": str(model).strip(),
        "api_key": str(api_key).strip(),
        "key_locked": key_locked,
    }


def ai_status() -> dict:
    cfg = load_ai_config()
    key = cfg["api_key"]
    configured = bool(key and cfg["base_url"] and cfg["model"])
    return {
        "ok": True,
        "configured": configured,
        "provider": cfg["provider"],
        "model": cfg["model"],
        "base_url": cfg["base_url"],
        "has_key": bool(key),
        "key_locked": bool(cfg.get("key_locked")),
        "encrypted": bool(_read_ai_file().get("api_key_enc")),
        "key_hint": ("…" + key[-4:]) if len(key) >= 8 else "",
        "presets": {
            name: {"base_url": base, "model": model}
            for name, (base, model) in AI_PRESETS.items()
            if base
        },
    }


def save_ai_config(payload: dict) -> dict:
    provider = str(payload.get("provider") or "openai").strip().lower()
    if provider not in AI_PRESETS:
        provider = "custom"
    preset_base, preset_model = AI_PRESETS.get(provider, ("", ""))

    base_url = str(payload.get("base_url") or preset_base).strip().rstrip("/")
    model = str(payload.get("model") or preset_model).strip()
    api_key = str(payload.get("api_key") or "").strip()
    clear_key = bool(payload.get("clear_key"))

    if base_url and not base_url.startswith(("https://", "http://")):
        raise AIError(400, "La URL base debe empezar por https:// o http://")
    if not model:
        raise AIError(400, "Falta el nombre del modelo")

    data = {
        "provider": provider,
        "base_url": base_url,
        "model": model,
        "updated_at": now_ms(),
    }
    if api_key:
        data["api_key_enc"] = encrypt_secret(api_key)
    elif not clear_key:
        # Conserva la clave ya cifrada sin descifrarla.
        stored = _read_ai_file()
        if stored.get("api_key_enc"):
            data["api_key_enc"] = stored["api_key_enc"]
        elif stored.get("api_key"):
            data["api_key_enc"] = encrypt_secret(str(stored["api_key"]).strip())

    _write_ai_file(data)
    return ai_status()


def sanitize_messages(payload) -> list:
    if not isinstance(payload, dict):
        raise AIError(400, "Cuerpo inválido")
    raw = payload.get("messages")
    if not isinstance(raw, list) or not raw:
        raise AIError(400, "Faltan los mensajes")
    if len(raw) > AI_MAX_MESSAGES:
        raise AIError(400, "Demasiados mensajes en la conversación")

    messages = []
    total = 0
    for item in raw:
        if not isinstance(item, dict):
            raise AIError(400, "Mensaje inválido")
        role = str(item.get("role") or "user")
        if role not in ("system", "user", "assistant"):
            raise AIError(400, "Rol inválido")
        content = str(item.get("content") or "").strip()
        if not content:
            continue
        total += len(content)
        if total > AI_MAX_CHARS:
            raise AIError(400, "La conversación es demasiado larga")
        messages.append({"role": role, "content": content})

    if not any(item["role"] == "user" for item in messages):
        raise AIError(400, "Falta la pregunta")
    return messages


def ai_chat(payload) -> dict:
    cfg = load_ai_config()
    if cfg.get("key_locked") and not cfg["api_key"]:
        raise AIError(
            503,
            "La clave de IA no se pudo descifrar. Vuelve a guardarla desde Asistente → IA.",
        )
    if not (cfg["api_key"] and cfg["base_url"] and cfg["model"]):
        raise AIError(503, "La IA no está configurada. Abre Asistente → Configurar IA.")

    messages = sanitize_messages(payload)
    url = cfg["base_url"] + "/chat/completions"
    body = {
        "model": cfg["model"],
        "messages": messages,
        "temperature": 0.3,
        "max_tokens": 600,
        "stream": False,
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": "Bearer " + cfg["api_key"],
            "User-Agent": "BodegasLAN/1.0",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=AI_TIMEOUT) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", "replace")[:300]
        except Exception:  # noqa: BLE001
            detail = ""
        raise AIError(502, "El proveedor respondió %s. %s" % (exc.code, detail.strip()))
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise AIError(504, "No se pudo contactar al proveedor de IA: %s" % exc)

    try:
        data = json.loads(raw.decode("utf-8"))
        reply = data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError, ValueError):
        raise AIError(502, "Respuesta del proveedor con formato inesperado")

    reply = str(reply or "").strip()
    if not reply:
        raise AIError(502, "El proveedor no devolvió texto")

    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    return {"ok": True, "reply": reply, "model": data.get("model") or cfg["model"], "usage": usage}


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db() -> None:
    with DB_LOCK:
        conn = connect()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS entities (
                    store TEXT NOT NULL,
                    id TEXT NOT NULL,
                    data TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    PRIMARY KEY (store, id)
                );
                CREATE TABLE IF NOT EXISTS changes (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    store TEXT NOT NULL,
                    id TEXT NOT NULL,
                    data TEXT NOT NULL,
                    ts INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_changes_seq ON changes(seq);
                """
            )
            conn.commit()
        finally:
            conn.close()


def version(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COALESCE(MAX(seq), 0) AS v FROM changes").fetchone()
    return int(row["v"]) if row else 0


def is_empty(conn: sqlite3.Connection) -> bool:
    row = conn.execute("SELECT COUNT(*) AS n FROM entities").fetchone()
    return not row or int(row["n"]) == 0


def duplicate_fiscal_number(conn: sqlite3.Connection, store: str, entity_id: str, row: dict) -> bool:
    """Impide dos facturas o notas con la misma serie y número."""
    if store not in ("invoices", "fiscal_notes"):
        return False
    serie = row.get("serie")
    numero = row.get("numero")
    if serie is None or numero is None:
        return False
    tipo = row.get("tipo") if store == "fiscal_notes" else None
    rows = conn.execute("SELECT id, data FROM entities WHERE store = ?", (store,)).fetchall()
    for other in rows:
        if other["id"] == entity_id:
            continue
        try:
            data = json.loads(other["data"])
        except (TypeError, ValueError):
            continue
        if data.get("serie") != serie or data.get("numero") != numero:
            continue
        if store == "fiscal_notes" and data.get("tipo") != tipo:
            continue
        return True
    return False


def apply_entity(conn: sqlite3.Connection, store: str, entity_id: str, data) -> int:
    """Aplica una fila. Devuelve 1 si cambió y 0 si fue ignorada."""
    if store not in STORES or not isinstance(data, dict):
        return 0
    if not isinstance(entity_id, str) or not entity_id:
        return 0
    if store == "meta" and entity_id.startswith(LOCAL_META_PREFIXES):
        return 0

    row = dict(data)
    if store == "meta":
        row["key"] = entity_id
        if "value" not in row:
            return 0
    else:
        row["id"] = entity_id

    if duplicate_fiscal_number(conn, store, entity_id, row):
        return 0

    raw = json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    previous = conn.execute(
        "SELECT data FROM entities WHERE store = ? AND id = ?", (store, entity_id)
    ).fetchone()
    if previous:
        if store in APPEND_ONLY:
            return 0
        if store in MUTABLE:
            # Last-write-wins por updated_at: un cambio viejo no pisa uno nuevo.
            try:
                previous_row = json.loads(previous["data"])
            except (TypeError, ValueError):
                previous_row = {}
            old_ts = previous_row.get("updated_at")
            new_ts = row.get("updated_at")
            if isinstance(old_ts, (int, float)) and isinstance(new_ts, (int, float)) and new_ts < old_ts:
                return 0
        if previous["data"] == raw:
            return 0

    cursor = conn.execute(
        "INSERT INTO changes(store, id, data, ts) VALUES (?, ?, ?, ?)",
        (store, entity_id, raw, now_ms()),
    )
    seq = int(cursor.lastrowid)
    conn.execute(
        """
        INSERT INTO entities(store, id, data, seq) VALUES (?, ?, ?, ?)
        ON CONFLICT(store, id) DO UPDATE SET data = excluded.data, seq = excluded.seq
        """,
        (store, entity_id, raw, seq),
    )
    return 1


def apply_batch(entities) -> int:
    if not isinstance(entities, list):
        return 0
    applied = 0
    with CHANGE_COND:
        conn = connect()
        try:
            conn.execute("BEGIN")
            for item in entities:
                if not isinstance(item, dict):
                    continue
                applied += apply_entity(
                    conn,
                    str(item.get("store") or ""),
                    str(item.get("id") or ""),
                    item.get("data"),
                )
            conn.commit()
            if applied:
                CHANGE_COND.notify_all()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
    return applied


def seed_batch(entities):
    """Carga inicial. Solo funciona si el servidor está vacío."""
    if not isinstance(entities, list):
        return None
    with CHANGE_COND:
        conn = connect()
        try:
            if not is_empty(conn):
                return None
            conn.execute("BEGIN")
            applied = 0
            for item in entities:
                if not isinstance(item, dict):
                    continue
                applied += apply_entity(
                    conn,
                    str(item.get("store") or ""),
                    str(item.get("id") or ""),
                    item.get("data"),
                )
            conn.commit()
            if applied:
                CHANGE_COND.notify_all()
            return version(conn)
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def snapshot():
    with DB_LOCK:
        conn = connect()
        try:
            rows = conn.execute(
                "SELECT store, id, data FROM entities ORDER BY seq"
            ).fetchall()
            entities = []
            for row in rows:
                try:
                    data = json.loads(row["data"])
                except (TypeError, ValueError):
                    continue
                entities.append({"store": row["store"], "id": row["id"], "data": data})
            return version(conn), entities
        finally:
            conn.close()


def changes_since(since: int, limit: int = 500, wait_seconds: int = 20):
    """Devuelve cambios desde `since`. Si no hay, espera un poco (long polling)."""
    with CHANGE_COND:
        conn = connect()
        try:
            current = version(conn)
            if since > current:
                return {"reset": True, "version": current, "changes": []}

            rows = conn.execute(
                "SELECT seq, store, id, data FROM changes WHERE seq > ? ORDER BY seq LIMIT ?",
                (since, limit),
            ).fetchall()

            if not rows and since >= current:
                CHANGE_COND.wait(timeout=wait_seconds)
                rows = conn.execute(
                    "SELECT seq, store, id, data FROM changes WHERE seq > ? ORDER BY seq LIMIT ?",
                    (since, limit),
                ).fetchall()

            if not rows:
                return {"reset": False, "version": since, "changes": []}

            changes = []
            for row in rows:
                try:
                    data = json.loads(row["data"])
                except (TypeError, ValueError):
                    continue
                changes.append(
                    {"seq": row["seq"], "store": row["store"], "id": row["id"], "data": data}
                )
            last = changes[-1]["seq"] if changes else since
            return {"reset": False, "version": last, "changes": changes}
        finally:
            conn.close()


def public_url(port: int, override: str, host: str) -> str:
    if override:
        return override.rstrip("/")
    target = host if host not in ("0.0.0.0", "::", "") else lan_ip()
    if target in ("::1", "[::1]"):
        target = "127.0.0.1"
    return "http://%s:%s" % (target, port)


def pair_url(port: int, override: str, host: str) -> str:
    base = public_url(port, override, host)
    return "%s/?lan=%s&fresh=1" % (base, urllib.parse.quote(TOKEN))


class Handler(SimpleHTTPRequestHandler):
    server_version = "BodegasLAN/1.0"

    def __init__(self, *args, **kwargs):
        # Sirve la app desde la carpeta del proyecto, no desde el cwd.
        super().__init__(*args, directory=str(ROOT), **kwargs)

    # ---------- utilidades ----------
    def send_json(self, status: int, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ValueError("Content-Length inválido")
        if length <= 0:
            raise ValueError("Cuerpo vacío")
        if length > MAX_BODY:
            raise ValueError("Cuerpo demasiado grande")
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ValueError("JSON inválido")

    def authorized(self, query) -> bool:
        token = self.headers.get("X-Sync-Token") or ""
        if not token:
            token = urllib.parse.parse_qs(query).get("token", [""])[0]
        return bool(TOKEN) and hmac.compare_digest(str(token), TOKEN)

    def is_local(self) -> bool:
        host = self.client_address[0] if self.client_address else ""
        return host in ("127.0.0.1", "::1") or host.startswith("127.")

    @staticmethod
    def blocked(path: str) -> bool:
        parts = [part for part in Path(path).parts if part not in ("/", "")]
        if any(part.startswith(".") for part in parts):
            return True
        if any(part in ("supabase", "__pycache__", "node_modules") for part in parts):
            return True
        return path.endswith((".py", ".sqlite3", ".db", ".key", ".crt", ".pem"))

    # ---------- HTTP ----------
    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path.startswith("/api/"):
            return self.api_get(path, parsed)
        if self.blocked(path):
            return self.send_error(404)
        self.path = path
        return super().do_GET()

    def do_HEAD(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path.startswith("/api/"):
            return self.send_error(405)
        if self.blocked(path):
            return self.send_error(404)
        self.path = path
        return super().do_HEAD()

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if not parsed.path.startswith("/api/"):
            return self.send_error(404)
        return self.api_post(parsed.path, parsed)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Sync-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    # ---------- API ----------
    def api_get(self, path: str, parsed):
        try:
            if path == "/api/health":
                conn = connect()
                try:
                    return self.send_json(200, {
                        "ok": True,
                        "name": "Bodegas LAN",
                        "version": version(conn),
                        "empty": is_empty(conn),
                    })
                finally:
                    conn.close()

            if path == "/api/session":
                if not self.is_local():
                    return self.send_json(403, {"error": "Abre esta opción desde la PC (localhost)"})
                return self.send_json(200, {
                    "ok": True,
                    "token": TOKEN,
                    "url": pair_url(self.server.server_port, self.server.public_url, self.server.bind_host),
                })

            if not self.authorized(parsed.query):
                return self.send_json(401, {"error": "Token de sincronización inválido"})

            if path == "/api/ai/status":
                return self.send_json(200, ai_status())

            if path == "/api/snapshot":
                version_number, entities = snapshot()
                return self.send_json(200, {
                    "ok": True,
                    "version": version_number,
                    "entities": entities,
                })

            if path == "/api/changes":
                query = urllib.parse.parse_qs(parsed.query)
                try:
                    since = int(query.get("since", ["0"])[0])
                except ValueError:
                    since = 0
                return self.send_json(200, changes_since(max(0, since)))

            return self.send_json(404, {"error": "Ruta no encontrada"})
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write("API GET %s: %s\n" % (path, exc))
            return self.send_json(500, {"error": "Error interno del servidor"})

    def api_post(self, path: str, parsed):
        try:
            if not self.authorized(parsed.query):
                return self.send_json(401, {"error": "Token de sincronización inválido"})

            body = self.read_json()

            if path == "/api/ai":
                return self.send_json(200, ai_chat(body))

            if path == "/api/ai/config":
                if not self.is_local():
                    return self.send_json(403, {"error": "Configura la IA desde la PC (localhost)"})
                if not isinstance(body, dict):
                    return self.send_json(400, {"error": "Cuerpo inválido"})
                return self.send_json(200, save_ai_config(body))

            if path == "/api/push":
                entities = body.get("entities") if isinstance(body, dict) else None
                applied = apply_batch(entities or [])
                conn = connect()
                try:
                    current = version(conn)
                finally:
                    conn.close()
                return self.send_json(200, {"ok": True, "applied": applied, "version": current})

            if path == "/api/seed":
                entities = body.get("entities") if isinstance(body, dict) else None
                seeded = seed_batch(entities or [])
                if seeded is None:
                    return self.send_json(409, {"error": "El servidor ya tiene datos"})
                return self.send_json(200, {"ok": True, "seeded": True, "version": seeded})

            return self.send_json(404, {"error": "Ruta no encontrada"})
        except ValueError as exc:
            return self.send_json(400, {"error": str(exc)})
        except AIError as exc:
            return self.send_json(exc.status, {"error": exc.message})
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write("API POST %s: %s\n" % (path, exc))
            return self.send_json(500, {"error": "Error interno del servidor"})

    def log_message(self, fmt, *args):
        # Las consultas largas de cambios se omiten para no llenar la terminal.
        first = str(args[0]) if args else ""
        if "/api/changes" in first:
            return
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    public_url = ""
    bind_host = "0.0.0.0"


def main() -> None:
    global DATA_DIR, DB_PATH, TOKEN_PATH, TOKEN

    parser = argparse.ArgumentParser(description="Servidor LAN de Bodegas")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--host", default="0.0.0.0", help="0.0.0.0 para aceptar el móvil")
    parser.add_argument("--url", default="", help="URL pública para el QR (ej. http://192.168.1.10:8787)")
    parser.add_argument("--data", type=Path, default=DATA_DIR, help="carpeta de datos")
    parser.add_argument(
        "--ai-key-file",
        default="",
        help="clave maestra para cifrar la clave de IA (por defecto ~/.config/bodegas/ai.key)",
    )
    args = parser.parse_args()

    if args.ai_key_file:
        os.environ["BODEGAS_AI_KEY_FILE"] = str(Path(args.ai_key_file).expanduser())

    DATA_DIR = args.data.resolve()
    DB_PATH = DATA_DIR / "bodegas-lan.sqlite3"
    TOKEN_PATH = DATA_DIR / "lan-token"
    TOKEN = ensure_data()
    init_db()

    try:
        httpd = Server((args.host, args.port), Handler)
    except OSError as exc:
        sys.exit("No se pudo abrir %s:%s (%s)" % (args.host, args.port, exc))

    httpd.public_url = args.url
    httpd.bind_host = args.host
    local = "http://localhost:%s" % args.port
    mobile = pair_url(args.port, args.url, args.host)

    print("Bodegas LAN", flush=True)
    print("  PC:    %s" % local, flush=True)
    print("  Móvil: %s" % mobile, flush=True)
    print("  Datos: %s" % DB_PATH, flush=True)
    if args.host in ("127.0.0.1", "::1"):
        print("  Aviso: --host 127.0.0.1 solo acepta esta PC; usa 0.0.0.0 para el móvil.", flush=True)
    print("  Deja esta ventana abierta mientras vendes.", flush=True)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.", flush=True)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
