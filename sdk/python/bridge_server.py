"""Browser Bridge — 零依赖本地常驻桥接服务与客户端 SDK（Python 标准库实现）。
功能：
1. BridgeServer：单一常驻本机服务（默认 127.0.0.1:18765）
   - 扩展侧：支持 RFC 6455 WebSocket（/bridge/ws）与 HTTP 长轮询降级（/bridge/poll, /bridge/result）
   - 调用方侧：POST /bridge/tasks、GET /bridge/tasks/<id>、GET /bridge/clients、GET /bridge/health
   - 安全：严格回环 Host 校验、双 Token 分离（extension_token / api_token）、单次载荷 5 MiB 上限
2. BridgeClient：供任意 Python 脚本或调度平台子进程使用的客户端（强制绕过系统代理直连本机）
"""
from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import struct
import subprocess
import threading
import time
import copy
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

try:
    from sdk.python.step_registry import (
        get_registry_snapshot,
        normalize_flow_payload,
        validate_flow_payload,
    )
except ImportError:
    from step_registry import (  # type: ignore[no-redef]
        get_registry_snapshot,
        normalize_flow_payload,
        validate_flow_payload,
    )

PROTOCOL_VERSION = 1
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18765
DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024  # 5 MiB
DEFAULT_POLL_TIMEOUT = 20.0
HTTP_CLIENT_TTL_SECONDS = 35.0
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_DIR = PROJECT_ROOT / "data"
WEB_DIR = PROJECT_ROOT / "web"
RULE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
DEFAULT_ELEMENT_GROUP_ID = "eg_default"
DEFAULT_ELEMENT_GROUP_NAME = "默认分组"


class BridgeError(RuntimeError):
    """桥接调用或服务端错误。"""

    def __init__(self, message: str, *, error_code: str = "BRIDGE_ERROR", status_code: int = 500):
        super().__init__(message)
        self.error_code = error_code
        self.status_code = status_code


EXTENSION_ORIGIN_ID_RE = re.compile(r"^[a-z0-9_-]{8,64}$")


def is_loopback_host(host_header: str) -> bool:
    """校验 HTTP Host 头必须为合法的本机回环地址，防止 DNS Rebinding 与异常端口/userinfo 注入。"""
    raw = (host_header or "").strip().lower()
    if not raw or any(c in raw for c in ("@", "/", "?", "#", " ", "\t", "\r", "\n")):
        return False
    if raw.startswith("["):
        # IPv6 literal, e.g. [::1] or [::1]:18765
        end = raw.find("]")
        if end < 0:
            return False
        hostname = raw[1:end]
        rest = raw[end + 1 :]
        if rest:
            if not (rest.startswith(":") and rest[1:].isdigit()):
                return False
            port_num = int(rest[1:])
            if port_num < 1 or port_num > 65535:
                return False
        return hostname == "::1"
    if ":" in raw:
        if raw.count(":") > 1:
            return False
        hostname, port = raw.rsplit(":", 1)
        if not port or not port.isdigit():
            return False
        port_num = int(port)
        if port_num < 1 or port_num > 65535:
            return False
    else:
        hostname = raw
    return hostname in {"127.0.0.1", "localhost"}


def is_allowed_origin(
    origin_header: str,
    *,
    expected_port: Optional[int] = None,
    allow_extension: bool = True,
) -> bool:
    """精确解析并校验 HTTP/WebSocket Origin URL，拒绝伪造子域、userinfo、路径与非法端口。"""
    raw = (origin_header or "").strip()
    if not raw or raw.lower() == "null":
        return False
    if any(c in raw for c in (" ", "\t", "\r", "\n")):
        return False
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return False
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return False
    scheme = (parsed.scheme or "").lower()
    if scheme in {"chrome-extension", "moz-extension", "extension"}:
        if not allow_extension:
            return False
        if ":" in parsed.netloc:
            return False
        host = (parsed.hostname or "").lower()
        return bool(EXTENSION_ORIGIN_ID_RE.fullmatch(host))
    if scheme == "http":
        try:
            port = parsed.port
        except ValueError:
            return False
        host = (parsed.hostname or "").lower()
        if host not in {"127.0.0.1", "localhost", "::1"}:
            return False
        if port is not None and (port < 1 or port > 65535):
            return False
        if expected_port is not None:
            effective_port = port if port is not None else 80
            if effective_port != int(expected_port):
                return False
        return True
    return False


def load_or_create_tokens(data_dir: Optional[Path] = None) -> Tuple[str, str, bool, Path]:
    """首次启动生成高熵随机双 Token 并落盘至 <data_dir>/tokens.json，后续重启自动复用。"""
    base_dir = Path(data_dir) if data_dir is not None else DEFAULT_DATA_DIR
    base_dir.mkdir(parents=True, exist_ok=True)
    token_file = base_dir / "tokens.json"
    if token_file.is_file():
        try:
            raw = json.loads(token_file.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                ext = str(raw.get("extensionToken") or "").strip()
                api = str(raw.get("apiToken") or "").strip()
                if ext and api and ext != api:
                    return ext, api, False, token_file
        except (OSError, ValueError):
            pass
    ext_token = "bb_ext_" + secrets.token_urlsafe(24)
    api_token = "bb_api_" + secrets.token_urlsafe(24)
    payload = {
        "extensionToken": ext_token,
        "apiToken": api_token,
        "createdAt": _utc_now_iso(),
        "note": "Browser Bridge 自动生成的本机安全凭据，请勿提交到版本库或共享给不受信任程序。",
    }
    BridgeStore._atomic_save(token_file, payload)
    try:
        os.chmod(token_file, 0o600)
    except OSError:
        pass
    return ext_token, api_token, True, token_file


def _recv_exact(conn: socket.socket, size: int) -> bytes:
    chunks: List[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = conn.recv(remaining)
        if not chunk:
            raise ConnectionError("WebSocket 连接已关闭")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


class WebSocketConn:
    """极简 RFC 6455 WebSocket 服务端连接（纯标准库，线程安全发送）。"""

    def __init__(self, conn: socket.socket, max_frame_bytes: int = DEFAULT_MAX_BODY_BYTES):
        self.conn = conn
        self.max_frame_bytes = max_frame_bytes
        self._send_lock = threading.Lock()
        self.closed = False

    def send_frame(self, opcode: int, payload: bytes = b"") -> None:
        if self.closed:
            raise ConnectionError("WebSocket 已关闭")
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        with self._send_lock:
            self.conn.sendall(bytes(header) + payload)

    def send_json(self, obj: Dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        if len(raw) > self.max_frame_bytes:
            raise ValueError("消息体超过最大长度限制")
        self.send_frame(0x1, raw)

    def send_close(self, code: int = 1000) -> None:
        if self.closed:
            return
        try:
            self.send_frame(0x8, struct.pack("!H", code))
        except OSError:
            pass
        self.closed = True

    def recv_message(self) -> Optional[str]:
        """读取一条完整文本消息；收到 Close 帧时返回 None。"""
        fragments: List[bytes] = []
        message_opcode: Optional[int] = None
        total_bytes = 0

        while True:
            head = _recv_exact(self.conn, 2)
            fin = bool(head[0] & 0x80)
            opcode = head[0] & 0x0F
            masked = bool(head[1] & 0x80)
            length = head[1] & 0x7F

            if length == 126:
                length = struct.unpack("!H", _recv_exact(self.conn, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", _recv_exact(self.conn, 8))[0]

            if length > self.max_frame_bytes:
                self.send_close(1009)
                raise ValueError("WebSocket 帧体积超限")

            mask_key = _recv_exact(self.conn, 4) if masked else b""
            data = _recv_exact(self.conn, length) if length else b""
            if masked and data:
                data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))

            # 控制帧可能穿插在分片中
            if opcode == 0x8:  # Close
                self.send_close(1000)
                return None
            if opcode == 0x9:  # Ping
                self.send_frame(0xA, data)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode in (0x1, 0x2):
                message_opcode = opcode
                fragments = [data]
                total_bytes = len(data)
            elif opcode == 0x0 and message_opcode is not None:
                total_bytes += len(data)
                if total_bytes > self.max_frame_bytes:
                    self.send_close(1009)
                    raise ValueError("WebSocket 分片消息体积超限")
                fragments.append(data)
            else:
                continue

            if fin:
                full = b"".join(fragments)
                if message_opcode == 0x1:
                    return full.decode("utf-8")
                fragments = []
                message_opcode = None
                total_bytes = 0


TASK_TERMINAL_STATES = frozenset({"succeeded", "failed", "unknown", "cancelled"})


class StudioSessionStore:
    """本机工作台独立会话存储（内存态，带空闲/绝对过期与独立 CSRF Token）。"""

    IDLE_TTL_SECONDS = 8 * 3600
    ABS_TTL_SECONDS = 24 * 3600
    MAX_SESSIONS = 32

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: Dict[str, Dict[str, Any]] = {}

    def _prune_locked(self, now: float) -> None:
        expired = [
            sid
            for sid, item in self._sessions.items()
            if (now - item["last_seen"]) > self.IDLE_TTL_SECONDS or now > item["expires_at"]
        ]
        for sid in expired:
            self._sessions.pop(sid, None)

    def create_session(self) -> Tuple[str, str, float]:
        now = time.time()
        sid = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(32)
        expires_at = now + self.ABS_TTL_SECONDS
        with self._lock:
            self._prune_locked(now)
            while len(self._sessions) >= self.MAX_SESSIONS:
                oldest = min(self._sessions.items(), key=lambda kv: kv[1]["last_seen"])[0]
                self._sessions.pop(oldest, None)
            self._sessions[sid] = {
                "csrf_token": csrf,
                "created_at": now,
                "last_seen": now,
                "expires_at": expires_at,
            }
        return sid, csrf, expires_at

    def get_session(self, session_id: str) -> Optional[Dict[str, Any]]:
        now = time.time()
        with self._lock:
            self._prune_locked(now)
            item = self._sessions.get(str(session_id or "").strip())
            if item is None:
                return None
            item["last_seen"] = now
            return {"csrf_token": item["csrf_token"], "expires_at": item["expires_at"]}

    def validate(self, session_id: str, *, csrf_token: str = "", require_csrf: bool = False) -> bool:
        sid = str(session_id or "").strip()
        if not sid:
            return False
        now = time.time()
        with self._lock:
            self._prune_locked(now)
            item = self._sessions.get(sid)
            if not item:
                return False
            if require_csrf:
                provided = str(csrf_token or "").strip()
                if not provided or not hmac.compare_digest(provided, item["csrf_token"]):
                    return False
            item["last_seen"] = now
            return True

    def revoke(self, session_id: str) -> bool:
        sid = str(session_id or "").strip()
        if not sid:
            return False
        with self._lock:
            return self._sessions.pop(sid, None) is not None


class PairedDeviceStore:
    """持久化已配对浏览器实例凭据（仅保存 Token 哈希与脱敏前缀，支持按实例撤销）。"""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.path = self.data_dir / "paired_clients.json"
        self._lock = threading.Lock()
        self._devices: List[Dict[str, Any]] = self._load()

    def _load(self) -> List[Dict[str, Any]]:
        if not self.path.exists():
            return []
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                items = [d for d in raw if isinstance(d, dict) and d.get("deviceId") and d.get("tokenHash")]
                # 自动去重历史重复配对：同一 clientId 仅保留最新 1 条有效记录，其余旧记录自动标为已撤销
                seen_clients: set = set()
                dirty = False
                for rec in items:
                    if rec.get("revoked"):
                        continue
                    cid = str(rec.get("clientId") or "").strip()
                    if cid:
                        if cid in seen_clients:
                            rec["revoked"] = True
                            dirty = True
                        else:
                            seen_clients.add(cid)
                if dirty:
                    try:
                        tmp = self.path.with_suffix(".json.tmp")
                        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
                        os.replace(tmp, self.path)
                    except Exception:
                        pass
                return items
        except Exception:
            pass
        return []

    def _save_locked(self) -> None:
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._devices, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    def register_device(self, client_id: str, name: str) -> Tuple[Dict[str, Any], str, List[str]]:
        now = time.time()
        norm_cid = str(client_id or "").strip()[:80]
        raw_token = "bb_ext_p_" + secrets.token_urlsafe(24)
        token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
        rec = {
            "deviceId": f"dev_{secrets.token_hex(6)}",
            "clientId": norm_cid,
            "name": str(name or norm_cid or "Browser Extension")[:80],
            "tokenHash": token_hash,
            "tokenPrefix": raw_token[:12],
            "createdAt": now,
            "lastSeenAt": now,
            "revoked": False,
        }
        old_device_ids: List[str] = []
        with self._lock:
            # 同一浏览器（相同 clientId）重新配对时，自动作废其之前的旧配对凭据，避免列表重复堆积
            if norm_cid:
                for old in self._devices:
                    if not old.get("revoked") and str(old.get("clientId") or "").strip() == norm_cid:
                        old_lc = old.get("launchConfig")
                        if isinstance(old_lc, dict) and (old_lc.get("executable") or old_lc.get("shortcutPath")):
                            rec["launchConfig"] = copy.deepcopy(old_lc)
                        old["revoked"] = True
                        old_device_ids.append(old["deviceId"])
            self._devices.insert(0, rec)
            self._save_locked()
        return self._public_view(rec), raw_token, old_device_ids

    @staticmethod
    def _public_view(rec: Dict[str, Any]) -> Dict[str, Any]:
        lc = rec.get("launchConfig")
        return {
            "deviceId": rec["deviceId"],
            "clientId": rec.get("clientId") or "",
            "name": rec.get("name") or "",
            "tokenPrefix": rec.get("tokenPrefix") or "",
            "createdAt": rec.get("createdAt"),
            "lastSeenAt": rec.get("lastSeenAt"),
            "revoked": bool(rec.get("revoked")),
            "launchConfig": dict(lc) if isinstance(lc, dict) else None,
        }

    def get_device(self, device_id: str) -> Optional[Dict[str, Any]]:
        did = str(device_id or "").strip()
        if not did:
            return None
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") == did:
                    return self._public_view(rec)
        return None

    def get_active_device_by_client_id(self, client_id: str) -> Optional[Dict[str, Any]]:
        cid = str(client_id or "").strip()
        if not cid:
            return None
        with self._lock:
            for rec in self._devices:
                if rec.get("revoked"):
                    continue
                if str(rec.get("clientId") or "").strip() == cid:
                    return self._public_view(rec)
        return None

    def list_auto_launch_candidates(self) -> List[Dict[str, Any]]:
        with self._lock:
            candidates = []
            for rec in self._devices:
                if rec.get("revoked"):
                    continue
                lc = rec.get("launchConfig")
                if isinstance(lc, dict) and (lc.get("executable") or lc.get("shortcutPath")) and lc.get("autoLaunch", True):
                    candidates.append(self._public_view(rec))
            candidates.sort(key=lambda d: float(d.get("lastSeenAt") or d.get("createdAt") or 0.0), reverse=True)
            return candidates

    def update_launch_config(
        self,
        device_id: str,
        *,
        executable: str,
        args: str = "",
        shortcut_path: str = "",
        working_directory: str = "",
        auto_launch: bool = True,
        source: str = "manual",
    ) -> Optional[Dict[str, Any]]:
        did = str(device_id or "").strip()
        if not did:
            return None
        cfg = {
            "executable": str(executable or "").strip(),
            "args": str(args or "").strip(),
            "shortcutPath": str(shortcut_path or "").strip(),
            "workingDirectory": str(working_directory or "").strip(),
            "autoLaunch": bool(auto_launch),
            "source": "auto" if source == "auto" else "manual",
            "updatedAt": time.time(),
        }
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") == did:
                    if rec.get("revoked"):
                        return None
                    rec["launchConfig"] = cfg
                    self._save_locked()
                    return self._public_view(rec)
        return None

    def clear_launch_config(self, device_id: str) -> Optional[Dict[str, Any]]:
        did = str(device_id or "").strip()
        if not did:
            return None
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") == did:
                    if rec.get("revoked"):
                        return None
                    rec.pop("launchConfig", None)
                    self._save_locked()
                    return self._public_view(rec)
        return None

    def update_auto_launch_config(self, device_id: str, *, executable: str, args: str = "") -> bool:
        did = str(device_id or "").strip()
        exe = str(executable or "").strip()
        arg_str = str(args or "").strip()
        if not did or not exe:
            return False
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") == did:
                    if rec.get("revoked"):
                        return False
                    existing = rec.get("launchConfig")
                    if isinstance(existing, dict) and existing.get("source") == "manual":
                        return False
                    prev_auto = existing.get("autoLaunch", True) if isinstance(existing, dict) else True
                    if (
                        isinstance(existing, dict)
                        and existing.get("executable") == exe
                        and existing.get("args", "") == arg_str
                        and existing.get("source") == "auto"
                    ):
                        return False
                    rec["launchConfig"] = {
                        "executable": exe,
                        "args": arg_str,
                        "shortcutPath": existing.get("shortcutPath", "") if isinstance(existing, dict) else "",
                        "autoLaunch": bool(prev_auto),
                        "source": "auto",
                        "updatedAt": time.time(),
                    }
                    self._save_locked()
                    return True
        return False

    def force_auto_launch_config(self, device_id: str, *, executable: str, args: str = "") -> Optional[Dict[str, Any]]:
        did = str(device_id or "").strip()
        exe = str(executable or "").strip()
        if not did or not exe:
            return None
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") != did or rec.get("revoked"):
                    continue
                existing = rec.get("launchConfig") if isinstance(rec.get("launchConfig"), dict) else {}
                rec["launchConfig"] = {
                    "executable": exe, "args": str(args or "").strip(),
                    "shortcutPath": "", "workingDirectory": "",
                    "autoLaunch": bool(existing.get("autoLaunch", True)),
                    "source": "auto", "updatedAt": time.time(),
                }
                self._save_locked()
                return self._public_view(rec)
        return None

    def verify_token(self, raw_token: str) -> Optional[Dict[str, Any]]:
        tok = str(raw_token or "").strip()
        if not tok:
            return None
        digest = hashlib.sha256(tok.encode("utf-8")).hexdigest()
        now = time.time()
        with self._lock:
            for rec in self._devices:
                if rec.get("revoked"):
                    continue
                if hmac.compare_digest(digest, str(rec.get("tokenHash") or "")):
                    rec["lastSeenAt"] = now
                    return self._public_view(rec)
        return None

    def list_devices(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [self._public_view(r) for r in self._devices]

    def revoke_device(self, device_id: str) -> bool:
        did = str(device_id or "").strip()
        if not did:
            return False
        with self._lock:
            for rec in self._devices:
                if rec.get("deviceId") == did:
                    if rec.get("revoked"):
                        return False
                    rec["revoked"] = True
                    self._save_locked()
                    return True
        return False


class PairingManager:
    """扩展安全配对状态机（扩展发起挑战 -> 工作台核对 6 位码批准 -> 扩展后台一次性领取）。"""

    TTL_SECONDS = 300.0
    MAX_ACTIVE_REQUESTS = 10
    MAX_APPROVE_FAILURES = 5

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests: Dict[str, Dict[str, Any]] = {}
        self._rate_buckets: Dict[str, List[float]] = {}

    def _check_rate_locked(self, bucket: str, limit: int, window_s: float, now: float) -> bool:
        arr = [ts for ts in self._rate_buckets.get(bucket, []) if (now - ts) < window_s]
        if len(arr) >= limit:
            self._rate_buckets[bucket] = arr
            return False
        arr.append(now)
        self._rate_buckets[bucket] = arr
        return True

    def _prune_locked(self, now: float) -> None:
        expired = [rid for rid, r in self._requests.items() if now > r["expiresAt"]]
        for rid in expired:
            rec = self._requests.pop(rid, None)
            if rec:
                rec["pendingToken"] = ""

    def create_request(self, client_id: str, instance_name: str, challenge_secret: str) -> Tuple[int, Dict[str, Any]]:
        now = time.time()
        secret = str(challenge_secret or "").strip()
        if len(secret) < 24:
            return 400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "挑战秘密长度不足（至少 24 位）"}
        with self._lock:
            self._prune_locked(now)
            if not self._check_rate_locked("pair_request", 10, 60.0, now):
                return 429, {"ok": False, "errorCode": "RATE_LIMITED", "error": "配对请求过于频繁，请稍后再试"}
            # 同一浏览器重复发起配对时，覆盖其尚未处理的旧 pending 请求，避免审批横幅堆积
            norm_cid = str(client_id or "").strip()[:80]
            if norm_cid:
                for old_rid in [
                    k for k, v in self._requests.items()
                    if v["status"] == "pending" and v["clientId"] == norm_cid
                ]:
                    self._requests.pop(old_rid, None)
            pending_items = [r for r in self._requests.values() if r["status"] == "pending"]
            if len(pending_items) >= self.MAX_ACTIVE_REQUESTS:
                oldest = min(pending_items, key=lambda r: r["createdAt"])
                self._requests.pop(oldest["requestId"], None)
            rid = f"pair_{secrets.token_hex(8)}"
            code = f"{secrets.randbelow(1_000_000):06d}"
            expires_at = now + self.TTL_SECONDS
            self._requests[rid] = {
                "requestId": rid,
                "pairCode": code,
                "clientId": str(client_id or "")[:80],
                "instanceName": str(instance_name or client_id or "Browser Extension")[:80],
                "secretHash": hashlib.sha256(secret.encode("utf-8")).hexdigest(),
                "status": "pending",
                "createdAt": now,
                "expiresAt": expires_at,
                "failedAttempts": 0,
                "pendingToken": "",
                "deviceId": "",
            }
            return 200, {"ok": True, "requestId": rid, "pairCode": code, "expiresAt": expires_at}

    def list_pending(self) -> List[Dict[str, Any]]:
        now = time.time()
        with self._lock:
            self._prune_locked(now)
            return [
                {
                    "requestId": r["requestId"],
                    "pairCode": r["pairCode"],
                    "clientId": r["clientId"],
                    "instanceName": r["instanceName"],
                    "createdAt": r["createdAt"],
                    "expiresAt": r["expiresAt"],
                }
                for r in sorted(self._requests.values(), key=lambda x: x["createdAt"], reverse=True)
                if r["status"] == "pending"
            ]

    def approve(self, request_id: str, pair_code: str, device_store: PairedDeviceStore) -> Tuple[int, Dict[str, Any]]:
        now = time.time()
        rid = str(request_id or "").strip()
        code = str(pair_code or "").strip()
        if not rid or not code:
            return 400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 requestId 或 pairCode"}
        with self._lock:
            self._prune_locked(now)
            rec = self._requests.get(rid)
            if not rec or rec["status"] != "pending":
                return 404, {"ok": False, "errorCode": "PAIR_NOT_FOUND", "error": "配对请求不存在或已过期"}
            if not hmac.compare_digest(code, rec["pairCode"]):
                rec["failedAttempts"] += 1
                if rec["failedAttempts"] >= self.MAX_APPROVE_FAILURES:
                    rec["status"] = "rejected"
                    rec["pendingToken"] = ""
                    return 403, {"ok": False, "errorCode": "PAIR_LOCKED", "error": "验证码错误次数过多，该配对请求已作废"}
                return 400, {"ok": False, "errorCode": "PAIR_CODE_MISMATCH", "error": "6 位核对码不匹配"}
            dev, raw_token, old_device_ids = device_store.register_device(rec["clientId"], rec["instanceName"])
            rec["status"] = "approved"
            rec["pendingToken"] = raw_token
            rec["deviceId"] = dev["deviceId"]
            return 200, {"ok": True, "device": dev, "old_device_ids": old_device_ids}

    def reject(self, request_id: str) -> Tuple[int, Dict[str, Any]]:
        now = time.time()
        rid = str(request_id or "").strip()
        if not rid:
            return 400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 requestId"}
        with self._lock:
            self._prune_locked(now)
            rec = self._requests.get(rid)
            if not rec:
                return 404, {"ok": False, "errorCode": "PAIR_NOT_FOUND", "error": "配对请求不存在或已过期"}
            rec["status"] = "rejected"
            rec["pendingToken"] = ""
            return 200, {"ok": True}

    def claim(self, request_id: str, challenge_secret: str) -> Tuple[int, Dict[str, Any]]:
        now = time.time()
        rid = str(request_id or "").strip()
        secret = str(challenge_secret or "").strip()
        if not rid or not secret:
            return 400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 requestId 或 challengeSecret"}
        digest = hashlib.sha256(secret.encode("utf-8")).hexdigest()
        with self._lock:
            self._prune_locked(now)
            if not self._check_rate_locked("pair_claim", 60, 60.0, now):
                return 429, {"ok": False, "errorCode": "RATE_LIMITED", "error": "领取请求过于频繁，请稍后再试"}
            rec = self._requests.get(rid)
            if not rec:
                return 410, {"ok": False, "errorCode": "PAIR_EXPIRED_OR_USED", "error": "配对请求已过期或不存在"}
            if not hmac.compare_digest(digest, rec["secretHash"]):
                return 403, {"ok": False, "errorCode": "PAIR_SECRET_INVALID", "error": "配对挑战校验失败"}
            st = rec["status"]
            if st == "pending":
                return 200, {"ok": True, "status": "pending"}
            if st == "rejected":
                return 403, {"ok": False, "status": "rejected", "errorCode": "PAIR_REJECTED", "error": "配对请求已被拒绝"}
            if st == "claimed" or not rec.get("pendingToken"):
                return 410, {"ok": False, "errorCode": "PAIR_EXPIRED_OR_USED", "error": "配对凭据已被领取，不可重复领取"}
            token = rec["pendingToken"]
            device_id = rec["deviceId"]
            rec["pendingToken"] = ""
            rec["status"] = "claimed"
            return 200, {"ok": True, "status": "approved", "token": token, "deviceId": device_id}


@dataclass
class ClientSession:
    client_id: str
    name: str
    version: str
    transport: str  # "ws" or "http"
    capabilities: List[str] = field(default_factory=list)
    last_seen: float = field(default_factory=time.time)
    ws: Optional[WebSocketConn] = None
    max_concurrency: int = 1
    in_flight: int = 0
    pending_cancels: List[str] = field(default_factory=list)
    quarantined: bool = False
    paired_device_id: Optional[str] = None
    peer_ip: str = ""
    peer_port: int = 0


def _normalize_task_timeout(value: Optional[int]) -> int:
    value = int(value or 0)
    return max(1000, min(86400000, value)) if value else 0


@dataclass
class BridgeTask:
    task_id: str
    action: str
    payload: Dict[str, Any]
    timeout_ms: int = 0
    target_client_id: Optional[str] = None
    rule_id: Optional[str] = None
    rule_name: Optional[str] = None
    source: str = ""
    caller: str = ""
    task_name: str = ""
    status: str = "queued"  # 兼容旧字段：queued | running | cancelling | completed
    state: str = "queued"  # 精确终态机：queued | running | cancelling | succeeded | failed | unknown | cancelled
    assigned_client_id: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    last_heartbeat_at: float = field(init=False)
    started_at: Optional[float] = None
    finished_at: Optional[float] = None
    cancel_requested_at: Optional[float] = None
    cancel_confirmed: Optional[bool] = None
    cancel_reason: Optional[str] = None
    outcome_known: bool = True
    ok: Optional[bool] = None
    data: Any = None
    error: Optional[str] = None
    error_code: Optional[str] = None
    meta: Dict[str, Any] = field(default_factory=dict)
    progress: Optional[Dict[str, Any]] = None
    recorded: bool = False
    event: threading.Event = field(default_factory=threading.Event)

    def __post_init__(self) -> None:
        self.timeout_ms = _normalize_task_timeout(self.timeout_ms)
        self.last_heartbeat_at = self.created_at

    def display_name(self) -> str:
        if self.rule_name:
            return str(self.rule_name)
        if self.task_name:
            return str(self.task_name)
        if self.action == "page.replay":
            steps = (self.payload or {}).get("steps")
            cnt = len(steps) if isinstance(steps, list) else 0
            return f"临时流程 ({cnt} 步)" if cnt else "临时流程"
        if self.action == "page.ping":
            return "连接检测 (Ping)"
        if self.action == "page.extract":
            return "临时数据提取"
        return str(self.action or "任务")

    @property
    def is_terminal(self) -> bool:
        return self.state in TASK_TERMINAL_STATES

    def to_wire_task(self) -> Dict[str, Any]:
        return {
            "taskId": self.task_id,
            "action": self.action,
            "payload": self.payload,
            "timeoutMs": self.timeout_ms,
        }

    def to_status_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "protocolVersion": PROTOCOL_VERSION,
            "taskId": self.task_id,
            "action": self.action,
            "status": self.status,
            "state": self.state,
            "terminal": self.is_terminal,
            "outcomeKnown": self.outcome_known,
            "createdAt": self.created_at,
        }
        if self.assigned_client_id:
            out["clientId"] = self.assigned_client_id
        if self.cancel_requested_at is not None:
            out["cancelRequestedAt"] = self.cancel_requested_at
        if self.progress is not None:
            out["progress"] = dict(self.progress)
        if self.cancel_confirmed is not None:
            out["cancelConfirmed"] = self.cancel_confirmed
        if self.is_terminal:
            out.update(
                {
                    "ok": bool(self.ok),
                    "data": self.data,
                    "error": self.error,
                    "errorCode": self.error_code,
                    "meta": self.meta,
                    "finishedAt": self.finished_at,
                }
            )
        return out


class BridgeHub:
    """线程安全的在线插件注册表与任务调度中心。"""

    def __init__(
        self,
        *,
        max_retained_tasks: int = 500,
        cancel_grace_seconds: float = 15.0,
        idle_timeout_ms: int = 90000,
        queue_timeout_ms: int = 60000,
        on_task_complete: Optional[Callable[[BridgeTask], None]] = None,
    ):
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._clients: Dict[str, ClientSession] = {}
        self._tasks: Dict[str, BridgeTask] = {}
        self._queue: List[str] = []
        self._max_retained_tasks = max_retained_tasks
        self._cancel_grace_seconds = max(0.2, float(cancel_grace_seconds))
        self._idle_timeout_ms = max(1, int(idle_timeout_ms))
        self._queue_timeout_ms = max(1, int(queue_timeout_ms))
        self._on_task_complete = on_task_complete

    def _notify_complete(self, task: BridgeTask) -> None:
        if self._on_task_complete is None:
            return
        with self._lock:
            if task.recorded or not task.is_terminal:
                return
            task.recorded = True
        try:
            self._on_task_complete(task)
        except Exception:
            pass

    def _finalize_task_locked(
        self,
        task: BridgeTask,
        *,
        state: str,
        ok: bool,
        data: Any = None,
        error: Optional[str] = None,
        error_code: Optional[str] = None,
        meta: Optional[Dict[str, Any]] = None,
        outcome_known: bool = True,
        cancel_confirmed: Optional[bool] = None,
        release_slot: bool = True,
    ) -> bool:
        """统一终态迁移：一旦进入终态不可再被迟到结果覆盖。"""
        if task.is_terminal:
            return False
        if release_slot:
            assigned = task.assigned_client_id
            if assigned and assigned in self._clients:
                sess = self._clients[assigned]
                sess.in_flight = max(0, sess.in_flight - 1)
                if task.task_id in sess.pending_cancels:
                    sess.pending_cancels = [x for x in sess.pending_cancels if x != task.task_id]
        if task.task_id in self._queue:
            self._queue.remove(task.task_id)
        task.state = state
        task.status = "completed"
        task.ok = bool(ok) if state == "succeeded" else False
        task.outcome_known = bool(outcome_known)
        if cancel_confirmed is not None:
            task.cancel_confirmed = bool(cancel_confirmed)
        task.data = data
        task.error = error
        task.error_code = error_code
        if meta is not None:
            task.meta = dict(meta)
        task.finished_at = time.time()
        task.event.set()
        return True

    def _fail_running_tasks_for_client_locked(self, client_id: str, reason: str) -> List[BridgeTask]:
        affected: List[BridgeTask] = []
        for task in self._tasks.values():
            if task.assigned_client_id != client_id or task.is_terminal:
                continue
            if task.state == "cancelling":
                self._finalize_task_locked(
                    task,
                    state="unknown",
                    ok=False,
                    error="任务取消期间浏览器插件断开连接，无法确认是否已安全停止（状态未知）",
                    error_code="CANCEL_UNCONFIRMED",
                    outcome_known=False,
                    cancel_confirmed=False,
                    release_slot=False,
                )
                affected.append(task)
            elif task.state == "running":
                # 浏览器在途断连时无法判断页面动作是否已产生副作用，必须标记 UNKNOWN 而非盲重试
                self._finalize_task_locked(
                    task,
                    state="unknown",
                    ok=False,
                    error=reason,
                    error_code="OUTCOME_UNKNOWN",
                    outcome_known=False,
                    release_slot=False,
                )
                affected.append(task)
        return affected

    def _prune_stale_clients_locked(self) -> List[BridgeTask]:
        now = time.time()
        stale = [
            cid
            for cid, sess in self._clients.items()
            if (sess.transport == "http" and now - sess.last_seen > HTTP_CLIENT_TTL_SECONDS)
            or (sess.transport == "ws" and (sess.ws is None or sess.ws.closed))
        ]
        affected: List[BridgeTask] = []
        for cid in stale:
            self._clients.pop(cid, None)
            affected.extend(
                self._fail_running_tasks_for_client_locked(
                    cid, "浏览器插件心跳超时断开，无法确认任务执行结果（状态未知，未自动重试）"
                )
            )
        return affected

    def _prune_old_tasks_locked(self) -> None:
        if len(self._tasks) <= self._max_retained_tasks:
            return
        completed = sorted(
            (t for t in self._tasks.values() if t.is_terminal),
            key=lambda t: t.finished_at or t.created_at,
        )
        excess = len(self._tasks) - self._max_retained_tasks
        for task in completed[:excess]:
            self._tasks.pop(task.task_id, None)

    def list_active_runs(self) -> List[Dict[str, Any]]:
        """返回当前排队中、运行中或正在取消的活跃任务，供运行历史页面实时展示与停止。"""
        self.sweep_tasks()
        now = time.time()
        out: List[Dict[str, Any]] = []
        with self._lock:
            active_tasks = [t for t in self._tasks.values() if not t.is_terminal]
            active_tasks.sort(key=lambda t: t.created_at, reverse=True)
            for t in active_tasks:
                cid = t.assigned_client_id or t.target_client_id or ""
                sess = self._clients.get(cid) if cid else None
                cname = sess.name if sess else ""
                base_ts = t.started_at or t.created_at
                elapsed_ms = max(0, int((now - base_ts) * 1000))
                out.append({
                    "taskId": t.task_id,
                    "action": t.action,
                    "ruleId": t.rule_id,
                    "ruleName": t.display_name(),
                    "source": t.source,
                    "caller": t.caller,
                    "url": str((t.payload or {}).get("url") or ""),
                    "state": t.state,
                    "status": t.status,
                    "ok": None,
                    "active": True,
                    "error": None,
                    "errorCode": None,
                    "progress": dict(t.progress) if isinstance(t.progress, dict) else None,
                    "data": None,
                    "meta": {
                        "clientId": cid,
                        "clientName": cname,
                        "elapsedMs": elapsed_ms,
                    },
                    "createdAt": t.created_at,
                    "startedAt": t.started_at,
                })
        return out

    def is_client_online(self, client_id: str) -> bool:
        cid = str(client_id or "").strip()
        if not cid:
            return False
        with self._lock:
            self._prune_stale_clients_locked()
            return cid in self._clients

    def is_same_ws_client(self, client_id: str, ws: WebSocketConn) -> bool:
        cid = str(client_id or "").strip()
        if not cid or ws.closed:
            return False
        with self._lock:
            sess = self._clients.get(cid)
            return bool(sess is not None and sess.ws is ws)

    def has_any_online_client(self) -> bool:
        with self._lock:
            self._prune_stale_clients_locked()
            return bool(self._clients)

    def wait_client_online(self, client_id: str, timeout_seconds: float) -> bool:
        cid = str(client_id or "").strip()
        if not cid:
            return False
        deadline = time.time() + max(0.0, float(timeout_seconds or 0.0))
        with self._lock:
            while True:
                self._prune_stale_clients_locked()
                if cid in self._clients:
                    return True
                rem = deadline - time.time()
                if rem <= 0:
                    return False
                self._cond.wait(timeout=min(0.5, rem))

    def list_clients(self) -> List[Dict[str, Any]]:
        with self._lock:
            self._prune_stale_clients_locked()
            return [
                {
                    "clientId": s.client_id,
                    "name": s.name,
                    "version": s.version,
                    "transport": s.transport,
                    "capabilities": list(s.capabilities),
                    "lastSeen": s.last_seen,
                    "inFlight": s.in_flight,
                    "quarantined": s.quarantined,
                    "maxConcurrency": s.max_concurrency,
                }
                for s in self._clients.values()
            ]

    def register_ws_client(
        self,
        client_id: str,
        ws: WebSocketConn,
        *,
        name: str = "",
        version: str = "",
        capabilities: Optional[List[str]] = None,
        max_concurrency: int = 1,
        paired_device_id: Optional[str] = None,
        peer_ip: str = "",
        peer_port: int = 0,
    ) -> None:
        old_ws: Optional[WebSocketConn] = None
        with self._lock:
            old = self._clients.get(client_id)
            if old and old.ws and old.ws is not ws:
                old_ws = old.ws
            self._clients[client_id] = ClientSession(
                client_id=client_id,
                name=name or client_id,
                version=version or "1.0.0",
                transport="ws",
                capabilities=list(capabilities or ["page.ping", "page.extract", "page.replay"]),
                last_seen=time.time(),
                ws=ws,
                max_concurrency=max(1, int(max_concurrency or 1)),
                paired_device_id=paired_device_id,
                peer_ip=str(peer_ip or ""),
                peer_port=int(peer_port or 0),
            )
            to_send = self._collect_ws_dispatches_locked()
            self._cond.notify_all()
        if old_ws is not None:
            try:
                old_ws.send_close(1000)
            except Exception:
                pass
        self._send_ws_dispatches(to_send)

    def get_ws_client_endpoint(self, client_id: str) -> Optional[Tuple[str, int, WebSocketConn]]:
        cid = str(client_id or "").strip()
        if not cid:
            return None
        with self._lock:
            self._prune_stale_clients_locked()
            sess = self._clients.get(cid)
            if sess is None or sess.ws is None:
                return None
            return (sess.peer_ip, int(sess.peer_port or 0), sess.ws)

    def disconnect_paired_device(self, device_id: str) -> int:
        if not device_id:
            return 0
        ws_list: List[WebSocketConn] = []
        failed_tasks: List[BridgeTask] = []
        removed = 0
        with self._lock:
            targets = [cid for cid, sess in self._clients.items() if sess.paired_device_id == device_id]
            for cid in targets:
                sess = self._clients.pop(cid, None)
                if sess is not None:
                    removed += 1
                    if sess.ws is not None:
                        ws_list.append(sess.ws)
                    failed_tasks.extend(
                        self._fail_running_tasks_for_client_locked(
                            cid, "该浏览器插件配对凭据已被撤销，连接已强制断开"
                        )
                    )
            self._cond.notify_all()
        for ws in ws_list:
            try:
                ws.send_close(4001)
            except Exception:
                pass
        for t in failed_tasks:
            self._notify_complete(t)
        return removed

    def touch_client(
        self,
        client_id: str,
        *,
        name: str = "",
        version: str = "",
        capabilities: Optional[List[str]] = None,
        max_concurrency: int = 1,
        transport: str = "http",
        paired_device_id: Optional[str] = None,
    ) -> None:
        with self._lock:
            sess = self._clients.get(client_id)
            if sess is None:
                sess = ClientSession(
                    client_id=client_id,
                    name=name or client_id,
                    version=version or "1.0.0",
                    transport=transport,
                    capabilities=list(capabilities or ["page.ping", "page.extract", "page.replay"]),
                    last_seen=time.time(),
                    max_concurrency=max(1, int(max_concurrency or 1)),
                    paired_device_id=paired_device_id,
                )
                self._clients[client_id] = sess
            else:
                sess.last_seen = time.time()
                if name:
                    sess.name = name
                if version:
                    sess.version = version
                if capabilities:
                    sess.capabilities = list(capabilities)
                if max_concurrency:
                    sess.max_concurrency = max(1, int(max_concurrency))
                if paired_device_id:
                    sess.paired_device_id = paired_device_id

    def unregister_ws_client(self, client_id: str, ws: WebSocketConn) -> None:
        failed_tasks: List[BridgeTask] = []
        with self._lock:
            sess = self._clients.get(client_id)
            if sess and sess.ws is ws:
                self._clients.pop(client_id, None)
                # 仅当断开的是当前活跃连接时，才将正在其上运行的任务标记为 UNKNOWN，避免误杀新连接上的在途任务
                failed_tasks = self._fail_running_tasks_for_client_locked(
                    client_id, "浏览器插件在任务执行期间断开连接，无法确认是否已生效（状态未知，未自动重试）"
                )
            self._cond.notify_all()
        for t in failed_tasks:
            self._notify_complete(t)

    def submit_task(
        self,
        action: str,
        payload: Dict[str, Any],
        *,
        timeout_ms: Optional[int] = None,
        client_id: Optional[str] = None,
        rule_id: Optional[str] = None,
        rule_name: Optional[str] = None,
        source: str = "",
        caller: str = "",
        task_name: str = "",
    ) -> BridgeTask:
        timeout_ms = _normalize_task_timeout(timeout_ms)
        with self._lock:
            self._prune_stale_clients_locked()
            if client_id:
                if client_id not in self._clients:
                    raise BridgeError(
                        f"指定的浏览器插件 {client_id} 不在线",
                        error_code="NO_CLIENT",
                        status_code=503,
                    )
            elif not self._clients:
                raise BridgeError(
                    "没有在线的浏览器插件实例，请确认浏览器已打开且插件处于启用状态",
                    error_code="NO_CLIENT",
                    status_code=503,
                )

            task = BridgeTask(
                task_id="tsk_" + secrets.token_hex(12),
                action=action,
                payload=payload,
                timeout_ms=timeout_ms,
                target_client_id=client_id,
                rule_id=rule_id,
                rule_name=rule_name,
                source=str(source or "").strip()[:32],
                caller=str(caller or "").strip()[:120],
                task_name=str(task_name or "").strip()[:120],
            )
            self._tasks[task.task_id] = task
            self._queue.append(task.task_id)
            self._prune_old_tasks_locked()
            to_send = self._collect_ws_dispatches_locked()
            self._cond.notify_all()
        self._send_ws_dispatches(to_send)
        return task

    def _pick_ws_client_locked(self, task: BridgeTask) -> Optional[ClientSession]:
        candidates = (
            [self._clients[task.target_client_id]]
            if task.target_client_id and task.target_client_id in self._clients
            else list(self._clients.values())
        )
        eligible: List[ClientSession] = []
        for sess in candidates:
            if sess.transport == "ws" and sess.ws and not sess.ws.closed:
                if sess.quarantined:
                    continue
                if sess.in_flight < sess.max_concurrency:
                    if not sess.capabilities or task.action in sess.capabilities:
                        eligible.append(sess)
        if not eligible:
            return None
        eligible.sort(key=lambda s: (s.in_flight / max(1, s.max_concurrency), s.in_flight))
        return eligible[0]

    def _collect_ws_dispatches_locked(self) -> List[Tuple[ClientSession, BridgeTask]]:
        if not self._queue:
            return []
        remaining: List[str] = []
        to_send: List[Tuple[ClientSession, BridgeTask]] = []
        for tid in self._queue:
            task = self._tasks.get(tid)
            if not task or task.state != "queued":
                continue
            sess = self._pick_ws_client_locked(task)
            if sess is not None:
                task.state = "running"
                task.status = "running"
                task.assigned_client_id = sess.client_id
                task.started_at = task.last_heartbeat_at = time.time()
                sess.in_flight += 1
                to_send.append((sess, task))
            else:
                remaining.append(tid)
        self._queue = remaining
        return to_send

    def _send_ws_dispatches(self, to_send: List[Tuple[ClientSession, BridgeTask]]) -> None:
        for sess, task in to_send:
            if sess.ws is None:
                continue
            try:
                sess.ws.send_json(
                    {
                        "type": "task",
                        "protocolVersion": PROTOCOL_VERSION,
                        "task": task.to_wire_task(),
                    }
                )
            except Exception:
                with self._lock:
                    sess.ws.closed = True
                    cur = self._clients.get(sess.client_id)
                    if cur is sess:
                        self._clients.pop(sess.client_id, None)
                    self._finalize_task_locked(
                        task,
                        state="failed",
                        ok=False,
                        error="向浏览器插件推送任务失败，连接已断开（任务尚未执行）",
                        error_code="CLIENT_DISCONNECTED",
                        outcome_known=True,
                        release_slot=False,
                    )
                self._notify_complete(task)

    def poll_task(
        self,
        client_id: str,
        *,
        name: str = "",
        version: str = "",
        capabilities: Optional[List[str]] = None,
        max_concurrency: int = 1,
        wait_seconds: float = DEFAULT_POLL_TIMEOUT,
        paired_device_id: Optional[str] = None,
    ) -> Tuple[Optional[BridgeTask], List[str]]:
        wait_seconds = max(0.0, min(60.0, float(wait_seconds)))
        deadline = time.monotonic() + wait_seconds
        with self._cond:
            self.touch_client(
                client_id,
                name=name,
                version=version,
                capabilities=capabilities,
                max_concurrency=max_concurrency,
                transport="http",
                paired_device_id=paired_device_id,
            )
            while True:
                sess = self._clients.get(client_id)
                if sess is not None:
                    sess.last_seen = time.time()
                    # 若有待下发的取消指令，立即返回给 HTTP 长轮询扩展
                    if sess.pending_cancels:
                        cancels = list(sess.pending_cancels)
                        return None, cancels
                    if not sess.quarantined and sess.in_flight < sess.max_concurrency:
                        for idx, tid in enumerate(self._queue):
                            task = self._tasks.get(tid)
                            if not task or task.state != "queued":
                                continue
                            if task.target_client_id and task.target_client_id != client_id:
                                continue
                            self._queue.pop(idx)
                            task.state = "running"
                            task.status = "running"
                            task.assigned_client_id = client_id
                            task.started_at = task.last_heartbeat_at = time.time()
                            sess.in_flight += 1
                            return task, []
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None, []
                self._cond.wait(timeout=min(remaining, 1.0))

    def complete_task(
        self,
        task_id: str,
        *,
        client_id: Optional[str],
        ok: bool,
        data: Any = None,
        error: Optional[str] = None,
        error_code: Optional[str] = None,
        meta: Optional[Dict[str, Any]] = None,
        outcome: Optional[str] = None,
    ) -> bool:
        to_send: List[Tuple[ClientSession, BridgeTask]] = []
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return False
            if task.is_terminal:
                return False
            if task.assigned_client_id:
                if not client_id or client_id != task.assigned_client_id:
                    return False
                assigned = task.assigned_client_id
            else:
                assigned = client_id
            if assigned and assigned in self._clients:
                self._clients[assigned].last_seen = time.time()

            norm_outcome = str(outcome or "").strip().lower()
            norm_code = str(error_code or "").strip().upper()
            if norm_outcome == "unknown" or norm_code in {"OUTCOME_UNKNOWN", "CANCEL_UNCONFIRMED"}:
                final_state = "unknown"
                final_ok = False
                outcome_known = False
                cancel_confirmed = False if task.state == "cancelling" else None
            elif norm_outcome == "cancelled" or norm_code == "CANCELLED":
                final_state = "cancelled"
                final_ok = False
                outcome_known = True
                cancel_confirmed = True
            elif ok:
                final_state = "succeeded"
                final_ok = True
                outcome_known = True
                cancel_confirmed = False if task.state == "cancelling" else None
            else:
                final_state = "failed"
                final_ok = False
                outcome_known = True
                cancel_confirmed = True if task.state == "cancelling" else None

            self._finalize_task_locked(
                task,
                state=final_state,
                ok=final_ok,
                data=data,
                error=error,
                error_code=error_code or ("OUTCOME_UNKNOWN" if final_state == "unknown" else None),
                meta=meta if meta is not None else {},
                outcome_known=outcome_known,
                cancel_confirmed=cancel_confirmed,
                release_slot=True,
            )
            to_send = self._collect_ws_dispatches_locked()
            self._cond.notify_all()
        self._notify_complete(task)
        self._send_ws_dispatches(to_send)
        return True

    def heartbeat_task(self, task_id: str, *, client_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None or task.state != "running" or task.assigned_client_id != client_id:
                return False
            task.last_heartbeat_at = time.time()
            sess = self._clients.get(client_id)
            if sess is not None:
                sess.last_seen = task.last_heartbeat_at
            return True

    def update_task_progress(
        self,
        task_id: str,
        *,
        client_id: str,
        top_index: Optional[int] = None,
        step_no: Optional[int] = None,
        step_type: str = "",
    ) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if not self.heartbeat_task(task_id, client_id=client_id):
                return False
            task.progress = {
                "topIndex": top_index,
                "stepNo": step_no,
                "stepType": str(step_type or "")[:60],
                "updatedAt": time.time(),
            }
            return True

    def confirm_cancel(
        self,
        task_id: str,
        *,
        client_id: Optional[str] = None,
        cleaned_up: bool = True,
        reason: Optional[str] = None,
    ) -> bool:
        """浏览器执行端完成清理后确认取消：释放并发名额并进入 cancelled 终态。"""
        to_send: List[Tuple[ClientSession, BridgeTask]] = []
        notify_task: Optional[BridgeTask] = None
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return False
            if task.is_terminal:
                if (
                    task.state == "unknown"
                    and task.error_code == "CANCEL_UNCONFIRMED"
                    and not task.cancel_confirmed
                    and cleaned_up
                    and task.assigned_client_id
                    and client_id == task.assigned_client_id
                ):
                    sess = self._clients.get(task.assigned_client_id)
                    if sess is not None:
                        sess.in_flight = max(0, sess.in_flight - 1)
                        sess.quarantined = False
                        sess.pending_cancels = [x for x in sess.pending_cancels if x != task.task_id]
                        sess.last_seen = time.time()
                    task.cancel_confirmed = True
                    to_send = self._collect_ws_dispatches_locked()
                    self._cond.notify_all()
                else:
                    return False
            else:
                if task.state != "cancelling":
                    return False
                if task.assigned_client_id and client_id != task.assigned_client_id:
                    return False
                if client_id and client_id in self._clients:
                    self._clients[client_id].last_seen = time.time()
                if not cleaned_up:
                    self._finalize_task_locked(
                        task,
                        state="unknown",
                        ok=False,
                        error=reason or task.cancel_reason or "取消未确认清理完成",
                        error_code="CANCEL_UNCONFIRMED",
                        outcome_known=False,
                        cancel_confirmed=False,
                        release_slot=False,
                    )
                    assigned = task.assigned_client_id
                    if assigned and assigned in self._clients:
                        self._clients[assigned].quarantined = True
                    self._cond.notify_all()
                    notify_task = task
                else:
                    self._finalize_task_locked(
                        task,
                        state="cancelled",
                        ok=False,
                        error=task.cancel_reason or reason or "任务已被用户手动停止",
                        error_code="CANCELLED",
                        outcome_known=True,
                        cancel_confirmed=True,
                        release_slot=True,
                    )
                    assigned = task.assigned_client_id
                    if assigned and assigned in self._clients:
                        self._clients[assigned].quarantined = False
                    to_send = self._collect_ws_dispatches_locked()
                    self._cond.notify_all()
                    notify_task = task
        if notify_task is not None:
            self._notify_complete(notify_task)
        if to_send:
            self._send_ws_dispatches(to_send)
        return True

    def cancel_task(self, task_id: str, reason: str = "任务已被用户手动停止") -> Optional[BridgeTask]:
        cancel_ws: Optional[WebSocketConn] = None
        to_send: List[Tuple[ClientSession, BridgeTask]] = []
        finalized_now = False
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return None
            if task.is_terminal:
                return task
            if task.state == "queued":
                # 尚未下发到浏览器，直接安全取消
                self._finalize_task_locked(
                    task,
                    state="cancelled",
                    ok=False,
                    error=reason,
                    error_code="CANCELLED",
                    outcome_known=True,
                    cancel_confirmed=True,
                    release_slot=False,
                )
                finalized_now = True
                to_send = self._collect_ws_dispatches_locked()
                self._cond.notify_all()
            else:
                # running / cancelling：保持并发槽位占用，等待浏览器确认清理后释放
                if task.state == "running":
                    task.state = "cancelling"
                    task.status = "cancelling"
                    task.cancel_requested_at = time.time()
                    task.cancel_reason = reason
                assigned = task.assigned_client_id
                sess = self._clients.get(assigned) if assigned else None
                if sess is None:
                    self._finalize_task_locked(
                        task,
                        state="unknown",
                        ok=False,
                        error="浏览器插件已离线，无法确认任务取消状态（状态未知）",
                        error_code="CANCEL_UNCONFIRMED",
                        outcome_known=False,
                        cancel_confirmed=False,
                        release_slot=False,
                    )
                    finalized_now = True
                    self._cond.notify_all()
                elif sess.transport == "ws" and sess.ws and not sess.ws.closed:
                    cancel_ws = sess.ws
                else:
                    if task_id not in sess.pending_cancels:
                        sess.pending_cancels.append(task_id)
                    self._cond.notify_all()
        if cancel_ws is not None:
            try:
                cancel_ws.send_json({"type": "cancel", "protocolVersion": PROTOCOL_VERSION, "taskId": task_id})
            except Exception:
                pass
        if finalized_now:
            self._notify_complete(task)
            self._send_ws_dispatches(to_send)
        return task

    def get_task(self, task_id: str, *, wait_seconds: float = 0.0) -> Optional[BridgeTask]:
        self.sweep_tasks()
        with self._lock:
            task = self._tasks.get(task_id)
        if task is None:
            return None
        if wait_seconds > 0 and not task.is_terminal:
            now = time.time()
            if task.state == "cancelling" and task.cancel_requested_at is not None:
                actual_wait = min(wait_seconds, max(0.0, self._cancel_grace_seconds - (now - task.cancel_requested_at)))
            elif task.timeout_ms > 0:
                actual_wait = min(wait_seconds, max(0.0, task.timeout_ms / 1000.0 - (now - task.created_at)))
            else:
                actual_wait = wait_seconds
            task.event.wait(timeout=actual_wait)
        self.sweep_tasks()
        return task

    def sweep_tasks(self) -> None:
        """巡检任务超时和取消宽限期，保留取消确认前的槽位。"""
        with self._lock:
            tasks = list(self._tasks.values())
        for task in tasks:
            finalized_now = False
            cancel_ws: Optional[WebSocketConn] = None
            to_send: List[Tuple[ClientSession, BridgeTask]] = []
            with self._lock:
                now = time.time()
                if not task.is_terminal:
                    if task.state == "queued" and (now - task.created_at) * 1000 >= (task.timeout_ms or self._queue_timeout_ms):
                        self._finalize_task_locked(
                            task,
                            state="failed",
                            ok=False,
                            error=f"任务排队超时（超过 {task.timeout_ms or self._queue_timeout_ms}ms 未被执行）",
                            error_code="TIMEOUT",
                            outcome_known=True,
                            release_slot=False,
                        )
                        finalized_now = True
                    elif task.state == "running" and (
                        (task.timeout_ms > 0 and (now - task.created_at) * 1000 >= task.timeout_ms)
                        or (now - task.last_heartbeat_at) * 1000 >= self._idle_timeout_ms
                    ):
                        # 运行中超时：向浏览器下发取消握手，先进入 cancelling，不立即释放槽位以免冲突任务并发
                        task.state = "cancelling"
                        task.status = "cancelling"
                        task.cancel_requested_at = now
                        task.cancel_reason = (
                            f"任务执行超时（超过 {task.timeout_ms}ms）"
                            if task.timeout_ms > 0 and (now - task.created_at) * 1000 >= task.timeout_ms
                            else f"任务执行无响应超时（超过 {int(self._idle_timeout_ms // 1000)} 秒未收到浏览器心跳）"
                        )
                        assigned = task.assigned_client_id
                        sess = self._clients.get(assigned) if assigned else None
                        if sess is None:
                            self._finalize_task_locked(
                                task,
                                state="unknown",
                                ok=False,
                                error=f"{task.cancel_reason}且插件已离线（结果未知）",
                                error_code="OUTCOME_UNKNOWN",
                                outcome_known=False,
                                cancel_confirmed=False,
                                release_slot=False,
                            )
                            finalized_now = True
                        elif sess.transport == "ws" and sess.ws and not sess.ws.closed:
                            cancel_ws = sess.ws
                        else:
                            if task.task_id not in sess.pending_cancels:
                                sess.pending_cancels.append(task.task_id)
                            self._cond.notify_all()
                    elif (
                        task.state == "cancelling"
                        and task.cancel_requested_at is not None
                        and (now - task.cancel_requested_at) >= self._cancel_grace_seconds
                    ):
                        self._finalize_task_locked(
                            task,
                            state="unknown",
                            ok=False,
                            error=f"{task.cancel_reason or '任务取消'}（等待浏览器确认超时，状态未知）",
                            error_code="CANCEL_UNCONFIRMED",
                            outcome_known=False,
                            cancel_confirmed=False,
                            release_slot=False,
                        )
                        assigned = task.assigned_client_id
                        if assigned and assigned in self._clients:
                            self._clients[assigned].quarantined = True
                        finalized_now = True
                        to_send = self._collect_ws_dispatches_locked()
                        self._cond.notify_all()
            if cancel_ws is not None:
                try:
                    cancel_ws.send_json({"type": "cancel", "protocolVersion": PROTOCOL_VERSION, "taskId": task.task_id})
                except Exception:
                    pass
            if finalized_now:
                self._notify_complete(task)
                self._send_ws_dispatches(to_send)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class BridgeStore:
    """本地 JSON 文件持久化：保存捕获/录制流程、独立元素库与最近执行记录。"""

    def __init__(self, data_dir: Optional[Path] = None, *, max_runs: int = 50):
        self.data_dir = Path(data_dir) if data_dir is not None else DEFAULT_DATA_DIR
        self.rules_path = self.data_dir / "rules.json"
        self.elements_path = self.data_dir / "elements.json"
        self.element_groups_path = self.data_dir / "element_groups.json"
        self.runs_path = self.data_dir / "runs.json"
        self.globals_path = self.data_dir / "globals.json"
        self.max_runs = max(10, int(max_runs))
        self._lock = threading.RLock()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._rules: List[Dict[str, Any]] = self._load_list(self.rules_path)
        self._elements: List[Dict[str, Any]] = self._load_list(self.elements_path)
        self._element_groups: List[Dict[str, Any]] = self._load_list(self.element_groups_path)
        self._runs: List[Dict[str, Any]] = self._load_list(self.runs_path)
        self.versions_dir = self.data_dir / "rule_versions"
        self.max_versions_per_rule = 30
        self._globals: Dict[str, Any] = self._load_dict(self.globals_path)
        now = _utc_now_iso()
        default = next((g for g in self._element_groups if g.get("id") == DEFAULT_ELEMENT_GROUP_ID), None)
        groups_changed = False
        if default is None:
            self._element_groups.insert(0, {"id": DEFAULT_ELEMENT_GROUP_ID, "name": DEFAULT_ELEMENT_GROUP_NAME, "sort": 0, "isSystem": True, "createdAt": now, "updatedAt": now})
            groups_changed = True
        else:
            before_default = dict(default)
            default.update({"name": DEFAULT_ELEMENT_GROUP_NAME, "sort": 0, "isSystem": True})
            default.setdefault("createdAt", now)
            default.setdefault("updatedAt", now)
            groups_changed = default != before_default
        if groups_changed:
            self._atomic_save(self.element_groups_path, self._element_groups)
        valid_ids = {str(g.get("id")) for g in self._element_groups}
        changed = False
        for el in self._elements:
            if not el.get("groupId") or str(el.get("groupId")) not in valid_ids:
                el["groupId"] = DEFAULT_ELEMENT_GROUP_ID
                changed = True
        if changed:
            self._atomic_save(self.elements_path, self._elements)

    @staticmethod
    def _backup_corrupt(path: Path) -> None:
        try:
            corrupt_path = path.with_name(f"{path.name}.corrupt.{int(time.time())}")
            path.replace(corrupt_path)
        except OSError:
            pass

    @classmethod
    def _load_dict(cls, path: Path) -> Dict[str, Any]:
        if not path.exists():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return dict(data) if isinstance(data, dict) else {}
        except ValueError:
            cls._backup_corrupt(path)
            return {}
        except OSError:
            return {}

    def get_globals(self) -> Dict[str, Any]:
        with self._lock:
            return dict(self._globals)

    def set_globals(self, data: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("全局变量必须是 JSON 对象")
        cleaned: Dict[str, Any] = {}
        for k, v in data.items():
            key = str(k or "").strip()[:120]
            if key:
                cleaned[key] = v
        with self._lock:
            self._globals = cleaned
            self._atomic_save(self.globals_path, self._globals)
            return dict(self._globals)

    def merge_globals(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(updates, dict) or not updates:
            return self.get_globals()
        with self._lock:
            for k, v in updates.items():
                key = str(k or "").strip()[:120]
                if key:
                    self._globals[key] = v
            self._atomic_save(self.globals_path, self._globals)
            return dict(self._globals)

    @classmethod
    def _load_list(cls, path: Path) -> List[Dict[str, Any]]:
        if not path.exists():
            return []
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []
        except ValueError:
            cls._backup_corrupt(path)
            return []
        except OSError:
            return []

    @staticmethod
    def _atomic_save(path: Path, data: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
        raw = json.dumps(data, ensure_ascii=False, indent=2)
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(raw)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        last_err: Optional[OSError] = None
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                return
            except PermissionError as err:
                last_err = err
                time.sleep(0.03 * (attempt + 1))
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        if last_err is not None:
            raise last_err

    def list_rules(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [self._rule_output_locked(r) for r in self._rules]

    def get_rule(self, rule_id_or_name: str) -> Optional[Dict[str, Any]]:
        key = str(rule_id_or_name or "").strip()
        if not key:
            return None
        with self._lock:
            for r in self._rules:
                if r.get("id") == key:
                    return self._rule_output_locked(r)
            for r in self._rules:
                if r.get("name") == key:
                    return self._rule_output_locked(r)
        return None

    def _version_file(self, rule_id: str) -> Path:
        safe_id = re.sub(r"[^A-Za-z0-9_.-]", "_", str(rule_id or ""))
        return self.versions_dir / f"{safe_id}.json"

    def _load_versions_locked(self, rule_id: str) -> List[Dict[str, Any]]:
        return self._load_list(self._version_file(rule_id))

    def _save_versions_locked(self, rule_id: str, items: List[Dict[str, Any]]) -> None:
        self._atomic_save(self._version_file(rule_id), items[: self.max_versions_per_rule])

    @staticmethod
    def _compute_steps_diff(old_steps: List[Any], new_steps: List[Any]) -> Tuple[Dict[str, int], str]:
        old_list = [json.dumps(s, sort_keys=True, ensure_ascii=False) for s in (old_steps or []) if isinstance(s, dict)]
        new_list = [json.dumps(s, sort_keys=True, ensure_ascii=False) for s in (new_steps or []) if isinstance(s, dict)]
        old_set = set(old_list)
        new_set = set(new_list)
        added = sum(1 for x in new_list if x not in old_set)
        removed = sum(1 for x in old_list if x not in new_set)
        # 位置对齐估算修改步数
        common_len = min(len(old_list), len(new_list))
        pos_changed = sum(1 for i in range(common_len) if old_list[i] != new_list[i])
        modified = min(added, removed, pos_changed)
        net_added = max(0, added - modified)
        net_removed = max(0, removed - modified)
        parts: List[str] = []
        if net_added:
            parts.append(f"新增 {net_added} 步")
        if net_removed:
            parts.append(f"删除 {net_removed} 步")
        if modified:
            parts.append(f"修改 {modified} 步")
        auto_msg = "、".join(parts) if parts else "更新流程配置"
        return {"added": net_added, "removed": net_removed, "modified": modified}, auto_msg

    @staticmethod
    def _rule_snapshot(record: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "name": str(record.get("name") or ""),
            "group": str(record.get("group") or ""),
            "description": str(record.get("description") or ""),
            "url": str(record.get("url") or ""),
            "payload": json.loads(json.dumps(record.get("payload") or {"steps": []}, ensure_ascii=False)),
        }

    @classmethod
    def _diff_rule_snapshots(cls, old: Dict[str, Any], new: Dict[str, Any]) -> Dict[str, Any]:
        old, new = cls._rule_snapshot(old), cls._rule_snapshot(new)
        diff, _ = cls._compute_steps_diff(old["payload"].get("steps") or [], new["payload"].get("steps") or [])
        diff["fieldsChanged"] = [
            key for key in old
            if json.dumps(old[key], sort_keys=True, ensure_ascii=False)
            != json.dumps(new[key], sort_keys=True, ensure_ascii=False)
        ]
        return diff

    @staticmethod
    def _format_diff_summary(diff: Dict[str, Any]) -> str:
        parts = [f"{label} {diff[key]} 步" for key, label in
                 (("added", "新增"), ("removed", "删除"), ("modified", "修改")) if diff.get(key)]
        labels = {"name": "名称", "group": "分组", "url": "URL", "description": "说明", "payload": "流程配置"}
        parts.extend(f"更新{labels[key]}" for key in diff.get("fieldsChanged", [])
                     if key != "payload" or not parts)
        return "、".join(parts) or "更新流程配置"

    def _rule_output_locked(self, rule: Dict[str, Any]) -> Dict[str, Any]:
        commits, head_id = self._ensure_head_commit_locked(rule)
        head = next(c for c in commits if c.get("commitId") == head_id)
        out = dict(rule)
        out["hasUnpublishedChanges"] = bool(self._diff_rule_snapshots(head.get("snapshot") or {}, rule)["fieldsChanged"])
        return out

    @staticmethod
    def _make_commit_entry(
        record: Dict[str, Any],
        *,
        version: int,
        parent_id: Optional[str] = None,
        parent_version: Optional[int] = None,
        message: str = "",
        diff_summary: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {"steps": []}
        steps = payload.get("steps") if isinstance(payload.get("steps"), list) else []
        saved_at = str(record.get("updatedAt") or _utc_now_iso())
        seed = f"{parent_id or ''}|{version}|{saved_at}|{secrets.token_hex(4)}|{json.dumps(payload, sort_keys=True, ensure_ascii=False)}"
        short_hash = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:7]
        snap = BridgeStore._rule_snapshot(record)
        return {
            "commitId": short_hash,
            "versionId": short_hash,
            "version": int(version),
            "parentId": parent_id,
            "parentVersion": parent_version,
            "savedAt": saved_at,
            "name": snap["name"],
            "description": snap["description"],
            "stepCount": len(steps),
            "stepTypes": [str(st.get("type") or "") for st in steps[:6] if isinstance(st, dict)],
            "message": str(message or "更新流程")[:120],
            "diff": diff_summary or {"added": 0, "removed": 0, "modified": 0},
            "snapshot": snap,
        }

    def _ensure_head_commit_locked(self, rule: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], str]:
        rule_id = str(rule.get("id") or "").strip()
        commits = self._load_versions_locked(rule_id)
        dirty_commits = False
        # 兼容早期快照结构，补齐 commitId / message / diff
        for c in commits:
            if not c.get("commitId"):
                cid = str(c.get("versionId") or secrets.token_hex(4))
                c["commitId"] = cid[-7:] if len(cid) > 7 else cid
                c["versionId"] = c["commitId"]
                dirty_commits = True
            if "message" not in c:
                c["message"] = str(c.get("note") or "历史快照")
                dirty_commits = True
            if not isinstance(c.get("diff"), dict):
                c["diff"] = {"added": 0, "removed": 0, "modified": 0}
                dirty_commits = True

        head_id = str(rule.get("headCommitId") or "").strip()
        if not head_id or not any(c.get("commitId") == head_id for c in commits):
            cur_ver = int(rule.get("version") or (max((int(c.get("version") or 0) for c in commits), default=0) + 1))
            parent = commits[0] if commits else None
            entry = self._make_commit_entry(
                rule,
                version=cur_ver,
                parent_id=parent.get("commitId") if parent else None,
                parent_version=int(parent.get("version") or 1) if parent else None,
                message="初始提交" if not commits else "当前版本",
            )
            commits.insert(0, entry)
            head_id = entry["commitId"]
            rule["headCommitId"] = head_id
            rule["version"] = cur_ver
            self._atomic_save(self.rules_path, self._rules)
            dirty_commits = True

        if dirty_commits:
            self._save_versions_locked(rule_id, commits)
        return commits, head_id

    @staticmethod
    def _summarize_step_for_preview(st: Dict[str, Any]) -> Dict[str, str]:
        tp = str(st.get("type") or "")
        summary = str(
            st.get("label")
            or st.get("url")
            or st.get("name")
            or st.get("cookieName")
            or st.get("value")
            or st.get("message")
            or (st.get("selectors")[0] if isinstance(st.get("selectors"), list) and st.get("selectors") else "")
            or ""
        ).strip()[:60]
        return {"type": tp, "summary": summary}

    @classmethod
    def _steps_preview_from_snapshot(
        cls,
        snap: Dict[str, Any],
        parent_snap: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        payload = snap.get("payload") if isinstance(snap.get("payload"), dict) else {}
        steps = [st for st in (payload.get("steps") or []) if isinstance(st, dict)]
        if parent_snap is None:
            return [{**cls._summarize_step_for_preview(st), "status": "added"} for st in steps]

        p_payload = parent_snap.get("payload") if isinstance(parent_snap.get("payload"), dict) else {}
        p_steps = [st for st in (p_payload.get("steps") or []) if isinstance(st, dict)]

        p_dumps = [json.dumps(s, sort_keys=True, ensure_ascii=False) for s in p_steps]
        c_dumps = [json.dumps(s, sort_keys=True, ensure_ascii=False) for s in steps]
        used_p: set = set()
        statuses: List[str] = [""] * len(steps)
        changed_fields: List[List[str]] = [[] for _ in steps]

        # 1) 完整 JSON 完全一致 -> same
        exact_pool: Dict[str, List[int]] = {}
        for pi, d in enumerate(p_dumps):
            exact_pool.setdefault(d, []).append(pi)
        for ci, d in enumerate(c_dumps):
            arr = exact_pool.get(d)
            if arr:
                used_p.add(arr.pop(0))
                statuses[ci] = "same"

        # 2) 按 stepId 匹配（稳定步骤 ID 相同但字段变化 -> modified）
        p_by_id: Dict[str, int] = {}
        for pi, pst in enumerate(p_steps):
            sid = str(pst.get("stepId") or "").strip()
            if sid and pi not in used_p and sid not in p_by_id:
                p_by_id[sid] = pi

        def _diff_keys(old_st: Dict[str, Any], new_st: Dict[str, Any]) -> List[str]:
            keys = sorted(set(old_st.keys()) | set(new_st.keys()))
            return [k for k in keys if k != "stepId" and old_st.get(k) != new_st.get(k)][:4]

        for ci, cst in enumerate(steps):
            if statuses[ci]:
                continue
            sid = str(cst.get("stepId") or "").strip()
            if sid and sid in p_by_id:
                pi = p_by_id.pop(sid)
                used_p.add(pi)
                statuses[ci] = "modified"
                changed_fields[ci] = _diff_keys(p_steps[pi], cst)

        # 3) 剩余项按同类型或同位置配对为 modified，否则为 added
        unused_p_by_type: Dict[str, List[int]] = {}
        for pi, pst in enumerate(p_steps):
            if pi not in used_p:
                unused_p_by_type.setdefault(str(pst.get("type") or ""), []).append(pi)
        for ci, cst in enumerate(steps):
            if statuses[ci]:
                continue
            tp = str(cst.get("type") or "")
            arr = unused_p_by_type.get(tp)
            if arr:
                pi = arr.pop(0)
                used_p.add(pi)
                statuses[ci] = "modified"
                changed_fields[ci] = _diff_keys(p_steps[pi], cst)
            else:
                statuses[ci] = "added"

        out: List[Dict[str, Any]] = []
        for ci, cst in enumerate(steps):
            item = {**cls._summarize_step_for_preview(cst), "status": statuses[ci]}
            if changed_fields[ci]:
                item["changedFields"] = changed_fields[ci]
            out.append(item)
        for pi, pst in enumerate(p_steps):
            if pi not in used_p:
                out.append({**cls._summarize_step_for_preview(pst), "status": "removed"})
        return out

    def list_rule_versions(self, rule_id: str) -> Tuple[List[Dict[str, Any]], str]:
        with self._lock:
            rule = next((r for r in self._rules if r.get("id") == rule_id), None)
            if rule is None:
                return [], ""
            commits, head_id = self._ensure_head_commit_locked(rule)
            by_cid = {str(c.get("commitId") or ""): c for c in commits}
            items = []
            for idx, it in enumerate(commits):
                pid = str(it.get("parentId") or "")
                parent_commit = by_cid.get(pid) if pid else (commits[idx + 1] if idx + 1 < len(commits) else None)
                parent_snap = (parent_commit.get("snapshot") or {}) if isinstance(parent_commit, dict) else None
                items.append({
                    "commitId": it.get("commitId"),
                    "versionId": it.get("commitId"),
                    "version": int(it.get("version") or 1),
                    "parentId": it.get("parentId"),
                    "parentVersion": it.get("parentVersion"),
                    "savedAt": it.get("savedAt", ""),
                    "name": it.get("name", ""),
                    "description": it.get("description", ""),
                    "stepCount": int(it.get("stepCount") or 0),
                    "stepTypes": it.get("stepTypes", []),
                    "message": it.get("message") or it.get("note") or "",
                    "diff": it.get("diff") or {"added": 0, "removed": 0, "modified": 0},
                    "isHead": it.get("commitId") == head_id,
                    "stepsPreview": self._steps_preview_from_snapshot(it.get("snapshot") or {}, parent_snap),
                })
            return items, head_id

    def checkout_rule_version(self, rule_id: str, commit_id: str) -> Optional[Dict[str, Any]]:
        """Git 风格 Checkout：仅移动 HEAD 指针并加载目标提交快照，绝不产生新提交或备份套娃。"""
        with self._lock:
            existing = next((r for r in self._rules if r.get("id") == rule_id), None)
            if existing is None:
                return None
            commits, _ = self._ensure_head_commit_locked(existing)
            target = next(
                (v for v in commits if v.get("commitId") == commit_id or v.get("versionId") == commit_id),
                None,
            )
            if target is None or not isinstance(target.get("snapshot"), dict):
                return None
            snap = json.loads(json.dumps(target["snapshot"], ensure_ascii=False))
            now = _utc_now_iso()
            target_ver = int(target.get("version") or 1)
            target_cid = str(target.get("commitId") or commit_id)
            record = {
                "id": rule_id,
                "name": str(snap.get("name") or existing.get("name") or rule_id).strip()[:120],
                "group": str(snap.get("group") or ""),
                "kind": "replay",
                "url": str(snap.get("url") or "")[:2000],
                "description": str(snap.get("description") or "").strip()[:500],
                "payload": snap.get("payload") if isinstance(snap.get("payload"), dict) else {"steps": []},
                "version": target_ver,
                "headCommitId": target_cid,
                "createdAt": existing.get("createdAt") or now,
                "updatedAt": str(target.get("savedAt") or now),
            }
            self._rules = [record] + [r for r in self._rules if r.get("id") != rule_id]
            self._atomic_save(self.rules_path, self._rules)
            return self._rule_output_locked(record)

    def restore_rule_version(self, rule_id: str, version_id: str) -> Optional[Dict[str, Any]]:
        return self.checkout_rule_version(rule_id, version_id)

    def _publish_record_locked(
        self, record: Dict[str, Any], commits: List[Dict[str, Any]],
        head_id: str, diff: Dict[str, Any], message: str,
    ) -> Dict[str, Any]:
        version = max((int(c.get("version") or 0) for c in commits), default=0) + 1
        commit = self._make_commit_entry(
            record, version=version, parent_id=head_id,
            parent_version=int(record.get("version") or 1),
            message=message.strip() or self._format_diff_summary(diff), diff_summary=diff,
        )
        self._save_versions_locked(str(record["id"]), [commit] + commits)
        record["version"] = version
        record["headCommitId"] = commit["commitId"]
        return commit

    def publish_rule_version(self, rule_id: str, *, message: str = "") -> Dict[str, Any]:
        with self._lock:
            rule = next((r for r in self._rules if r.get("id") == rule_id), None)
            if rule is None:
                return {"ok": False, "errorCode": "NOT_FOUND", "error": "流程不存在"}
            commits, head_id = self._ensure_head_commit_locked(rule)
            head = next(c for c in commits if c.get("commitId") == head_id)
            diff = self._diff_rule_snapshots(head.get("snapshot") or {}, rule)
            if not diff["fieldsChanged"]:
                return {"ok": False, "errorCode": "NO_CHANGES", "error": "当前流程内容与最新版本一致，无需重复发布"}
            record = dict(rule)
            record["updatedAt"] = _utc_now_iso()
            commit = self._publish_record_locked(record, commits, head_id, diff, message)
            self._rules = [record] + [r for r in self._rules if r.get("id") != rule_id]
            self._atomic_save(self.rules_path, self._rules)
            return {"ok": True, "rule": self._rule_output_locked(record),
                    "commit": commit, "version": record["version"]}

    def upsert_rule(self, rule: Dict[str, Any], *, publish_version: bool = False) -> Dict[str, Any]:
        if not isinstance(rule, dict):
            raise ValueError("流程必须是 JSON 对象")
        raw_payload = rule.get("payload")
        if not isinstance(raw_payload, dict):
            raise ValueError("流程缺少有效 payload 对象")
        validation = validate_flow_payload(raw_payload, strict_save=False)
        if not validation["ok"]:
            first = validation["errors"][0]
            raise ValueError(first["message"])
        payload = normalize_flow_payload(raw_payload)

        raw_id = str(rule.get("id") or "").strip()
        if raw_id:
            if not RULE_ID_RE.fullmatch(raw_id):
                raise ValueError("流程 ID 仅支持字母、数字、下划线、点或连字符")
            rule_id = raw_id
        else:
            rule_id = f"flow_{secrets.token_hex(6)}"

        steps = payload.get("steps")
        inferred_url = str(rule.get("url") or payload.get("url") or "").strip()
        if not inferred_url and isinstance(steps, list):
            for st in steps:
                if isinstance(st, dict) and st.get("type") in {"open_page", "goto", "attach_page"}:
                    u = str(st.get("url") or st.get("matchValue") or st.get("fallbackUrl") or "").strip()
                    if u:
                        inferred_url = u
                        break

        now = _utc_now_iso()
        new_name = str(rule.get("name") or rule_id).strip()[:120]
        new_desc = str(rule.get("description") or "").strip()[:500]
        user_msg = str(rule.get("commitMessage") or "").strip()[:120]
        with self._lock:
            existing = next((r for r in self._rules if r.get("id") == rule_id), None)
            if existing is not None:
                commits, cur_head_id = self._ensure_head_commit_locked(existing)
                record = {
                    **existing,
                    "name": new_name,
                    "group": str(rule.get("group") or "").strip()[:80],
                    "url": inferred_url[:2000],
                    "description": new_desc,
                    "payload": payload,
                    "updatedAt": now,
                }
                if publish_version or rule.get("publishVersion") is True:
                    head = next(c for c in commits if c.get("commitId") == cur_head_id)
                    diff = self._diff_rule_snapshots(head.get("snapshot") or {}, record)
                    if diff["fieldsChanged"]:
                        self._publish_record_locked(record, commits, cur_head_id, diff, user_msg)
            else:
                record = {
                    "id": rule_id,
                    "name": new_name,
                    "group": str(rule.get("group") or "").strip()[:80],
                    "kind": "replay",
                    "url": inferred_url[:2000],
                    "description": new_desc,
                    "payload": payload,
                    "version": 1,
                    "createdAt": str(rule.get("createdAt") or now),
                    "updatedAt": now,
                }
                init_steps = payload.get("steps") if isinstance(payload.get("steps"), list) else []
                commit = self._make_commit_entry(
                    record,
                    version=1,
                    parent_id=None,
                    parent_version=None,
                    message=user_msg or "初始提交",
                    diff_summary={"added": len(init_steps), "removed": 0, "modified": 0},
                )
                record["headCommitId"] = commit["commitId"]
                self._save_versions_locked(rule_id, [commit])

            self._rules = [record] + [r for r in self._rules if r.get("id") != rule_id]
            self._atomic_save(self.rules_path, self._rules)
            return self._rule_output_locked(record)

    def delete_rule(self, rule_id: str) -> bool:
        with self._lock:
            before = len(self._rules)
            self._rules = [r for r in self._rules if r.get("id") != rule_id]
            if len(self._rules) != before:
                self._atomic_save(self.rules_path, self._rules)
                vf = self._version_file(rule_id)
                try:
                    if vf.exists():
                        vf.unlink()
                except OSError:
                    pass
                return True
            return False

    def list_runs(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._runs]

    def record_run(self, entry: Dict[str, Any]) -> None:
        with self._lock:
            self._runs = [dict(entry)] + self._runs
            self._runs = self._runs[: self.max_runs]
            self._atomic_save(self.runs_path, self._runs)

    def clear_runs(self) -> None:
        with self._lock:
            self._runs = []
            self._atomic_save(self.runs_path, self._runs)

    # ---- 独立元素库（元素独立管理，流程步骤通过 elementId 引用）----

    def _normalize_element_groups_locked(self) -> None:
        valid_ids = {str(g.get("id")) for g in self._element_groups}
        changed = False
        for el in self._elements:
            gid = str(el.get("groupId") or "")
            if gid not in valid_ids:
                el["groupId"] = DEFAULT_ELEMENT_GROUP_ID
                changed = True
        if changed:
            self._atomic_save(self.elements_path, self._elements)

    def list_element_groups(self) -> List[Dict[str, Any]]:
        with self._lock:
            self._normalize_element_groups_locked()
            counts: Dict[str, int] = {}
            for el in self._elements:
                gid = str(el.get("groupId") or DEFAULT_ELEMENT_GROUP_ID)
                counts[gid] = counts.get(gid, 0) + 1
            groups = [dict(g) for g in self._element_groups]
            groups.sort(key=lambda g: (0 if g.get("id") == DEFAULT_ELEMENT_GROUP_ID else 1, g.get("sort", 0), g.get("createdAt", "")))
            for g in groups:
                g["count"] = int(counts.get(str(g.get("id")), 0))
            return groups

    @staticmethod
    def _validate_group_name(name: str) -> str:
        value = str(name or "").strip()
        if not value or len(value) > 60:
            raise ValueError("分组名称不能为空且长度不能超过 60")
        return value

    def create_element_group(self, name: str) -> Dict[str, Any]:
        value = self._validate_group_name(name)
        with self._lock:
            if any(str(g.get("name") or "").strip().lower() == value.lower() for g in self._element_groups):
                raise ValueError("分组名称已存在")
            now = _utc_now_iso()
            grp = {"id": f"eg_{secrets.token_hex(4)}", "name": value, "sort": len(self._element_groups), "isSystem": False, "createdAt": now, "updatedAt": now}
            self._element_groups.append(grp)
            self._atomic_save(self.element_groups_path, self._element_groups)
            out = dict(grp)
            out["count"] = 0
            return out

    def rename_element_group(self, group_id: str, name: str) -> Dict[str, Any]:
        value = self._validate_group_name(name)
        with self._lock:
            grp = next((g for g in self._element_groups if g.get("id") == group_id), None)
            if grp is None:
                raise KeyError(group_id)
            if group_id == DEFAULT_ELEMENT_GROUP_ID or grp.get("isSystem"):
                raise ValueError("系统分组不可重命名")
            if any(g is not grp and str(g.get("name") or "").strip().lower() == value.lower() for g in self._element_groups):
                raise ValueError("分组名称已存在")
            grp["name"] = value
            grp["updatedAt"] = _utc_now_iso()
            self._atomic_save(self.element_groups_path, self._element_groups)
            out = dict(grp)
            out["count"] = sum(1 for e in self._elements if e.get("groupId") == group_id)
            return out

    def delete_element_group(self, group_id: str) -> Dict[str, Any]:
        with self._lock:
            if group_id == DEFAULT_ELEMENT_GROUP_ID:
                raise ValueError("系统分组不可删除")
            if not any(g.get("id") == group_id for g in self._element_groups):
                return {"deleted": False}
            moved = 0
            now = _utc_now_iso()
            for el in self._elements:
                if el.get("groupId") == group_id:
                    el["groupId"] = DEFAULT_ELEMENT_GROUP_ID
                    el["updatedAt"] = now
                    moved += 1
            self._element_groups = [g for g in self._element_groups if g.get("id") != group_id]
            self._atomic_save(self.elements_path, self._elements)
            self._atomic_save(self.element_groups_path, self._element_groups)
            return {"deleted": True, "movedCount": moved}

    def move_elements_to_group(self, element_ids: List[str], group_id: str) -> Dict[str, Any]:
        with self._lock:
            if not any(g.get("id") == group_id for g in self._element_groups):
                raise KeyError(group_id)
            ids = {str(x) for x in (element_ids or [])}
            now = _utc_now_iso(); moved = 0
            for el in self._elements:
                if str(el.get("id")) in ids and el.get("groupId") != group_id:
                    el["groupId"] = group_id; el["updatedAt"] = now; moved += 1
            self._atomic_save(self.elements_path, self._elements)
            return {"movedCount": moved, "groupId": group_id}

    def auto_group_elements_by_page(self, only_default: bool = True) -> Dict[str, Any]:
        with self._lock:
            self._normalize_element_groups_locked()
            existing = {str(g.get("name") or "").strip().lower(): g for g in self._element_groups}
            created = moved = 0
            for el in self._elements:
                if only_default and el.get("groupId") != DEFAULT_ELEMENT_GROUP_ID:
                    continue
                name = str(el.get("pageTitle") or "").strip() or str(el.get("domain") or "").strip()
                if not name:
                    try: name = urlsplit(str(el.get("url") or "")).hostname or ""
                    except ValueError: name = ""
                name = name.strip()[:60]
                if not name:
                    continue
                key = name.lower(); grp = existing.get(key)
                if grp is None:
                    now = _utc_now_iso(); grp = {"id": f"eg_{secrets.token_hex(4)}", "name": name, "sort": len(self._element_groups), "isSystem": False, "createdAt": now, "updatedAt": now}
                    self._element_groups.append(grp); existing[key] = grp; created += 1
                if el.get("groupId") != grp["id"]:
                    el["groupId"] = grp["id"]; el["updatedAt"] = _utc_now_iso(); moved += 1
            self._atomic_save(self.element_groups_path, self._element_groups)
            self._atomic_save(self.elements_path, self._elements)
            return {"ok": True, "createdGroups": created, "movedCount": moved, "groups": self.list_element_groups(), "elements": [dict(e) for e in self._elements]}

    def list_elements(self) -> List[Dict[str, Any]]:
        with self._lock:
            self._normalize_element_groups_locked()
            return [dict(e) for e in self._elements]

    def get_element(self, el_id_or_name: str) -> Optional[Dict[str, Any]]:
        key = str(el_id_or_name or "").strip()
        if not key:
            return None
        with self._lock:
            for e in self._elements:
                if e.get("id") == key:
                    return dict(e)
            for e in self._elements:
                if e.get("name") == key:
                    return dict(e)
        return None

    def upsert_element(self, el: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(el, dict):
            raise ValueError("元素必须是 JSON 对象")
        raw_sels = el.get("selectors")
        if isinstance(raw_sels, list):
            selectors = [str(s).strip() for s in raw_sels if str(s).strip()]
        elif el.get("selector"):
            selectors = [str(el.get("selector")).strip()]
        else:
            selectors = []
        if not selectors:
            raise ValueError("元素至少需要 1 个有效选择器")

        raw_id = str(el.get("id") or "").strip()
        if raw_id:
            if not RULE_ID_RE.fullmatch(raw_id):
                raise ValueError("元素 ID 仅支持字母、数字、下划线、点或连字符")
            el_id = raw_id
        else:
            el_id = f"el_{secrets.token_hex(6)}"

        url = str(el.get("url") or "").strip()[:2000]
        domain = str(el.get("domain") or "").strip()
        if not domain and url:
            try:
                domain = urlsplit(url).hostname or ""
            except ValueError:
                domain = ""

        now = _utc_now_iso()
        with self._lock:
            existing = next((e for e in self._elements if e.get("id") == el_id), None)
            raw_attr_rules = el.get("attrRules")
            attr_rules = raw_attr_rules if isinstance(raw_attr_rules, dict) else (existing or {}).get("attrRules")
            raw_thumb = el.get("thumbnail")
            if isinstance(raw_thumb, str) and raw_thumb.startswith("data:image/") and len(raw_thumb) <= 160_000:
                thumbnail = raw_thumb
            elif raw_thumb == "":
                thumbnail = ""
            else:
                thumbnail = str((existing or {}).get("thumbnail") or "")

            record = {
                "id": el_id,
                "name": str(el.get("name") or el_id).strip()[:120],
                "url": url,
                "domain": domain[:200],
                "pageTitle": str(el.get("pageTitle") or "").strip()[:200],
                "selectors": selectors[:6],
                "attrRules": attr_rules,
                "frameUrl": str(el.get("frameUrl") or "").strip()[:1000],
                "frameName": str(el.get("frameName") or "").strip()[:120],
                "framePath": str(el.get("framePath") or "").strip()[:120],
                "thumbnail": thumbnail,
                "mode": str(el.get("mode") or "text").strip()[:30],
                "attr": str(el.get("attr") or "").strip()[:60],
                "multiple": bool(el.get("multiple")),
                "sampleText": str(el.get("sampleText") or "").strip()[:200],
                "description": str(el.get("description") or "").strip()[:500],
                "groupId": (str(el.get("groupId") or "").strip() if str(el.get("groupId") or "").strip() in {str(g.get("id")) for g in self._element_groups} else str((existing or {}).get("groupId") or DEFAULT_ELEMENT_GROUP_ID)),
                "createdAt": (existing or {}).get("createdAt") or str(el.get("createdAt") or now),
                "updatedAt": now,
            }
            self._elements = [record] + [e for e in self._elements if e.get("id") != el_id]
            self._atomic_save(self.elements_path, self._elements)
            return dict(record)

    def delete_element(self, el_id: str) -> bool:
        with self._lock:
            before = len(self._elements)
            self._elements = [e for e in self._elements if e.get("id") != el_id]
            if len(self._elements) != before:
                self._atomic_save(self.elements_path, self._elements)
                return True
            return False

    def resolve_payload_elements(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """将 payload 中引用的 elementId 解析为最新选择器，并递归展开 call_flow 子流程。"""
        if not isinstance(payload, dict):
            return payload
        with self._lock:
            el_map = {str(e.get("id")): e for e in self._elements if e.get("id")}
            rule_map = {str(r.get("id")): r for r in self._rules if r.get("id")}

        resolved = normalize_flow_payload(json.loads(json.dumps(payload, ensure_ascii=False)))

        def _apply_el(item: Dict[str, Any]) -> None:
            eid = str(item.get("elementId") or "").strip()
            if item.get("elementSource") in {"var", "variable"}:
                return
            if not eid:
                return
            if eid not in el_map:
                item["_missingElementId"] = eid
                return
            el = el_map[eid]
            if el.get("selectors"):
                item["selectors"] = list(el["selectors"])
                item.pop("selector", None)
            if isinstance(el.get("attrRules"), dict):
                item["attrRules"] = json.loads(json.dumps(el["attrRules"], ensure_ascii=False))
            if el.get("frameUrl"):
                item["frameUrl"] = el["frameUrl"]
            else:
                item.pop("frameUrl", None)
            if el.get("frameName"):
                item["frameName"] = el["frameName"]
            else:
                item.pop("frameName", None)
            if el.get("framePath"):
                item["framePath"] = el["framePath"]
            else:
                item.pop("framePath", None)
            if item.get("type") == "extract":
                if not item.get("mode") and el.get("mode"):
                    item["mode"] = el["mode"]
                if not item.get("attr") and el.get("attr"):
                    item["attr"] = el["attr"]

        def _bind_secondary(item: Dict[str, Any], id_key: str, selectors_key: str, selector_key: str, attr_key: Optional[str] = None, missing_key: Optional[str] = None) -> None:
            eid = str(item.get(id_key) or "").strip()
            if not eid:
                return
            if eid not in el_map:
                item[missing_key or ("_missing" + id_key[0].upper() + id_key[1:])] = eid
                return
            el = el_map[eid]
            sels = el.get("selectors") if isinstance(el.get("selectors"), list) else []
            if sels:
                item[selectors_key] = list(sels)
                item[selector_key] = sels[0]
            if attr_key and isinstance(el.get("attrRules"), dict):
                item[attr_key] = json.loads(json.dumps(el["attrRules"], ensure_ascii=False))

        def _resolve_upload(item: Dict[str, Any]) -> None:
            files: List[Dict[str, str]] = []
            total = 0
            error = None
            inline = item.get("files")
            if isinstance(inline, list):
                for entry in inline:
                    if not isinstance(entry, dict) or not isinstance(entry.get("base64"), str):
                        error = "files 中每个文件必须包含 base64 字段"
                        break
                    raw = entry["base64"]
                    try:
                        size = len(base64.b64decode(raw, validate=True))
                    except Exception:
                        error = "上传文件 base64 编码无效"
                        break
                    if size > 20 * 1024 * 1024 or total + size > 30 * 1024 * 1024:
                        error = "上传文件大小超过限制（单文件 20MB，总计 30MB）"
                        break
                    total += size
                    files.append({"name": str(entry.get("name") or "file"), "mimeType": str(entry.get("mimeType") or "application/octet-stream"), "base64": raw})
            if error is None and isinstance(item.get("fileBase64"), str) and item.get("fileBase64").strip():
                raw = item["fileBase64"].strip()
                try:
                    size = len(base64.b64decode(raw, validate=True))
                except Exception:
                    error = "上传文件 base64 编码无效"
                else:
                    if size > 20 * 1024 * 1024 or total + size > 30 * 1024 * 1024:
                        error = "上传文件大小超过限制（单文件 20MB，总计 30MB）"
                    else:
                        total += size
                        files.append({"name": str(item.get("fileName") or "file"), "mimeType": str(item.get("fileMime") or "application/octet-stream"), "base64": raw})
            paths = []
            if item.get("filePath") is not None:
                raw_fp = str(item.get("filePath"))
                if any(ch in raw_fp for ch in ("\x00", "\r", "\n")) or raw_fp.strip():
                    paths.append(raw_fp)
            if isinstance(item.get("filePaths"), list):
                for fp in item.get("filePaths"):
                    raw_fp = str(fp or "")
                    if any(ch in raw_fp for ch in ("\x00", "\r", "\n")) or raw_fp.strip():
                        paths.append(raw_fp)
            data_root = self.data_dir.resolve()
            blocked = {"tokens.json", "paired_clients.json"}
            for raw_path in paths:
                if error is not None:
                    break
                ptxt = str(raw_path or "")
                if "{{" in ptxt and "}}" in ptxt:
                    continue
                if any(ch in ptxt for ch in ("\x00", "\r", "\n")):
                    error = "文件路径包含非法控制字符"
                    break
                try:
                    path = Path(ptxt).expanduser().resolve()
                except Exception:
                    error = "文件路径无法解析"
                    break
                if path.name in blocked and path.parent == data_root:
                    error = f"禁止读取敏感文件：{path.name}"
                    break
                if not path.is_file():
                    error = f"文件不存在或不是普通文件：{ptxt}"
                    break
                try:
                    size = path.stat().st_size
                    if size > 20 * 1024 * 1024 or total + size > 30 * 1024 * 1024:
                        error = "上传文件大小超过限制（单文件 20MB，总计 30MB）"
                        break
                    raw = path.read_bytes()
                except OSError as exc:
                    error = f"读取文件失败：{exc}"
                    break
                total += size
                files.append({"name": path.name, "mimeType": mimetypes.guess_type(path.name)[0] or "application/octet-stream", "base64": base64.b64encode(raw).decode("ascii")})
            if files:
                item["_resolvedFiles"] = files
            if error:
                item["_uploadError"] = error

        def _walk_steps(steps: Any, visited: set, depth: int) -> None:
            if not isinstance(steps, list) or depth > 5:
                return
            for st in steps:
                if not isinstance(st, dict):
                    continue
                _apply_el(st)
                typ = st.get("type")
                if typ == "drag_drop":
                    _bind_secondary(st, "targetElementId", "targetSelectors", "targetSelector", "targetAttrRules", "_missingTargetElementId")
                elif typ == "for_each":
                    _bind_secondary(st, "nextElementId", "nextSelectors", "nextSelector", missing_key="_missingNextElementId")
                    _bind_secondary(st, "containerElementId", "containerSelectors", "containerSelector", missing_key="_missingContainerElementId")
                elif typ == "scroll":
                    _bind_secondary(st, "containerElementId", "containerSelectors", "containerSelector", missing_key="_missingContainerElementId")
                elif typ == "upload_file":
                    _resolve_upload(st)
                if st.get("type") == "call_flow":
                    fid = str(st.get("flowId") or "").strip()
                    if fid and fid in rule_map and fid not in visited:
                        sub_rule = rule_map[fid]
                        sub_payload = sub_rule.get("payload") or {}
                        sub_steps = json.loads(json.dumps(sub_payload.get("steps") or [], ensure_ascii=False))
                        _walk_steps(sub_steps, visited | {fid}, depth + 1)
                        st["_resolvedFlowName"] = sub_rule.get("name") or fid
                        st["_resolvedSteps"] = sub_steps
                        st["_resolvedParams"] = dict(sub_payload.get("params") or {})
                    elif fid and fid in visited:
                        st["_resolveError"] = f"检测到子流程循环调用：{fid}"
                    elif fid:
                        st["_resolveError"] = f"未找到引用的子流程：{fid}"

        if isinstance(resolved.get("steps"), list):
            _walk_steps(resolved["steps"], set(), 0)
        return resolved


ALLOWED_BROWSER_EXECUTABLES = frozenset({
    "msedge.exe",
    "chrome.exe",
    "brave.exe",
    "chromium.exe",
    "vivaldi.exe",
    "opera.exe",
    "firefox.exe",
    "msedge",
    "google-chrome",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "firefox",
})


def _strip_outer_quotes(text: str) -> str:
    s = str(text or "").strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in {'"', "'"}:
        return s[1:-1].strip()
    return s


def validate_browser_executable(path: str, *, check_exists: bool = True) -> str:
    raw_path = str(path or "")
    if any(ch in raw_path for ch in ("\x00", "\r", "\n")):
        raise BridgeError("浏览器程序路径包含非法控制字符", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    exe = _strip_outer_quotes(raw_path)
    if not exe:
        raise BridgeError("浏览器程序路径不能为空", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    basename = os.path.basename(exe).lower()
    if basename not in ALLOWED_BROWSER_EXECUTABLES:
        raise BridgeError(
            f"不支持启动该程序（{basename or exe}），仅允许常见浏览器可执行文件（如 msedge.exe / chrome.exe）",
            error_code="INVALID_LAUNCH_CONFIG",
            status_code=400,
        )
    if check_exists:
        if not os.path.isfile(exe):
            raise BridgeError(
                f"浏览器程序文件不存在：{exe}",
                error_code="INVALID_LAUNCH_CONFIG",
                status_code=400,
            )
        try:
            resolved_exe = str(Path(exe).resolve())
        except OSError as exc:
            raise BridgeError(f"无法解析浏览器程序真实路径：{exc}", error_code="INVALID_LAUNCH_CONFIG", status_code=400) from exc
        resolved_base = os.path.basename(resolved_exe).lower()
        if resolved_base not in ALLOWED_BROWSER_EXECUTABLES:
            raise BridgeError(
                f"目标程序真实路径指向非浏览器文件（{resolved_base or resolved_exe}），已拒绝",
                error_code="INVALID_LAUNCH_CONFIG",
                status_code=400,
            )
    return exe


def _should_drop_launch_arg(tok: str) -> bool:
    low = tok.lower()
    if low.startswith("--source-shortcut-location="):
        return True
    if low in {"--flag-switches-begin", "--flag-switches-end"}:
        return True
    if low.startswith("--restart") or low.startswith("--no-startup-window"):
        return True
    return False


def _tokenize_launch_args(raw_args: str, *, strip_quotes: bool) -> List[str]:
    raw_str = str(raw_args or "")
    if any(ch in raw_str for ch in ("\x00", "\r", "\n")):
        raise BridgeError("启动参数不能包含换行或空字符", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    s = raw_str.strip()
    if not s:
        return []
    tokens: List[str] = []
    buf: List[str] = []
    in_quote: Optional[str] = None
    for ch in s:
        if in_quote:
            if ch == in_quote:
                in_quote = None
                if not strip_quotes:
                    buf.append(ch)
            else:
                buf.append(ch)
        else:
            if ch in {'"', "'"}:
                in_quote = ch
                if not strip_quotes:
                    buf.append(ch)
            elif ch.isspace():
                if buf:
                    tokens.append("".join(buf))
                    buf = []
            else:
                buf.append(ch)
    if in_quote is not None:
        raise BridgeError("启动参数存在未闭合的引号", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    if buf:
        tokens.append("".join(buf))
    return [tok for tok in tokens if not _should_drop_launch_arg(tok)]


def clean_browser_launch_args(raw_args: str) -> str:
    return " ".join(_tokenize_launch_args(raw_args, strip_quotes=False))


def parse_browser_launch_argv(raw_args: str) -> List[str]:
    return _tokenize_launch_args(raw_args, strip_quotes=True)


def _extract_args_from_command_line(cmdline: str, exe_path: str = "") -> str:
    s = str(cmdline or "").strip()
    if not s:
        return ""
    if s.startswith('"'):
        end = s.find('"', 1)
        rest = s[end + 1 :].strip() if end > 0 else ""
    elif exe_path and s.lower().startswith(exe_path.lower()):
        rest = s[len(exe_path) :].strip()
    else:
        parts = s.split(None, 1)
        rest = parts[1].strip() if len(parts) > 1 else ""
    return clean_browser_launch_args(rest)


def _ps_no_window_kwargs() -> Dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


def resolve_windows_shortcut(shortcut_path: str, *, check_exists: bool = True) -> Dict[str, str]:
    if os.name != "nt":
        raise BridgeError("仅 Windows 支持解析 .lnk 快捷方式", error_code="UNSUPPORTED_PLATFORM", status_code=400)
    lnk = _strip_outer_quotes(shortcut_path)
    if not lnk or not lnk.lower().endswith(".lnk"):
        raise BridgeError("请提供有效的 .lnk 快捷方式文件路径", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    if check_exists and not os.path.isfile(lnk):
        raise BridgeError(f"快捷方式文件不存在：{lnk}", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    escaped = lnk.replace("'", "''")
    ps_script = (
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
        "$sh=New-Object -ComObject WScript.Shell; "
        f"$l=$sh.CreateShortcut('{escaped}'); "
        "[PSCustomObject]@{TargetPath=$l.TargetPath;Arguments=$l.Arguments;WorkingDirectory=$l.WorkingDirectory} "
        "| ConvertTo-Json -Compress"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            **_ps_no_window_kwargs(),
        )
    except Exception as exc:
        raise BridgeError(f"解析快捷方式失败：{exc}", error_code="INVALID_LAUNCH_CONFIG", status_code=400) from exc
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        err = (proc.stderr or "").strip() or "无法读取快捷方式目标"
        raise BridgeError(f"解析快捷方式失败：{err}", error_code="INVALID_LAUNCH_CONFIG", status_code=400)
    try:
        info = json.loads(proc.stdout.strip())
    except ValueError as exc:
        raise BridgeError("解析快捷方式输出格式无效", error_code="INVALID_LAUNCH_CONFIG", status_code=400) from exc
    exe = validate_browser_executable(str(info.get("TargetPath") or ""), check_exists=check_exists)
    args = clean_browser_launch_args(str(info.get("Arguments") or ""))
    return {
        "executable": exe,
        "args": args,
        "workingDirectory": str(info.get("WorkingDirectory") or "").strip(),
    }


def detect_local_browser_process(client_port: int, server_port: int) -> Optional[Dict[str, str]]:
    if os.name != "nt":
        return None
    if not isinstance(client_port, int) or client_port <= 0 or not isinstance(server_port, int) or server_port <= 0:
        return None
    ps_script = (
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
        f"$c=Get-NetTCPConnection -LocalPort {client_port} -RemotePort {server_port} -State Established -ErrorAction SilentlyContinue | Select-Object -First 1; "
        "if(-not $c){exit 0}; "
        "$procs=@{}; Get-CimInstance Win32_Process | ForEach-Object { $procs[[int]$_.ProcessId]=$_ }; "
        "$cur=$procs[[int]$c.OwningProcess]; $hop=0; "
        "while($cur -and $hop -lt 8){ "
        "  $pp=[int]$cur.ParentProcessId; "
        "  if($pp -eq 0 -or $pp -eq $cur.ProcessId -or -not $procs.ContainsKey($pp)){break}; "
        "  $par=$procs[$pp]; if($par.Name -ne $cur.Name){break}; "
        "  $cur=$par; $hop++ "
        "}; "
        "if($cur){ [PSCustomObject]@{ExecutablePath=$cur.ExecutablePath;CommandLine=$cur.CommandLine} | ConvertTo-Json -Compress }"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=6,
            **_ps_no_window_kwargs(),
        )
    except Exception:
        return None
    raw = (proc.stdout or "").strip()
    if proc.returncode != 0 or not raw:
        return None
    try:
        info = json.loads(raw)
    except ValueError:
        return None
    exe_raw = str(info.get("ExecutablePath") or "").strip()
    if not exe_raw:
        return None
    try:
        exe = validate_browser_executable(exe_raw, check_exists=True)
    except BridgeError:
        return None
    args = _extract_args_from_command_line(str(info.get("CommandLine") or ""), exe)
    return {"executable": exe, "args": args}


class BrowserLauncher:
    """本机已配对浏览器拉起执行器（含防并发重复拉起与任务触发自动拉起）。"""

    LAUNCH_COOLDOWN_SECONDS = 5.0

    def __init__(
        self,
        hub: BridgeHub,
        paired_devices: PairedDeviceStore,
        *,
        spawn_fn: Optional[Callable[[str, str], int]] = None,
        check_exists: bool = True,
    ) -> None:
        self.hub = hub
        self.paired_devices = paired_devices
        self._spawn_fn = spawn_fn
        self._check_exists = check_exists
        self._lock = threading.Lock()
        self._recent_launches: Dict[str, Tuple[float, str]] = {}
        self._inflight: Dict[str, Dict[str, Any]] = {}
        self.detect_states: Dict[str, Dict[str, Any]] = {}

    def reset_detect_state(self, device_id: str) -> None:
        with self._lock:
            self.detect_states.pop(str(device_id or ""), None)

    @staticmethod
    def _has_launch_config(device: Dict[str, Any]) -> bool:
        lc = device.get("launchConfig")
        return isinstance(lc, dict) and bool(lc.get("executable") or lc.get("shortcutPath"))

    def get_detect_state(self, device_id: str, device_dict: Dict[str, Any]) -> Tuple[str, str]:
        with self._lock:
            st = dict(self.detect_states.get(str(device_id), {}))
        if st.get("status") == "detecting":
            return "detecting", ""
        if self._has_launch_config(device_dict):
            return "ready", ""
        if st.get("status") == "failed":
            return "failed", str(st.get("error") or "")
        return "idle", ""

    def enrich_device_view(self, device_dict: Dict[str, Any]) -> Dict[str, Any]:
        out = dict(device_dict)
        did = str(out.get("deviceId") or "")
        status, err = self.get_detect_state(did, out)
        lc = out.get("launchConfig") if isinstance(out.get("launchConfig"), dict) else {}
        launchable = bool(lc.get("executable") or lc.get("shortcutPath"))
        out.update({"detectStatus": status, "detectError": err, "launchable": launchable, "autoLaunchable": bool(launchable and lc.get("autoLaunch", True))})
        return out

    def _set_detect_state(self, device_id: str, status: str, error: str = "") -> None:
        with self._lock:
            self.detect_states[str(device_id)] = {"status": status, "error": str(error or ""), "updatedAt": time.time()}

    def detect_local_browser_process(self, device_id: str, client_port: int, server_port: int) -> Optional[Dict[str, str]]:
        did = str(device_id or "")
        with self._lock:
            if self.detect_states.get(did, {}).get("status") == "detecting":
                return None
            self.detect_states[did] = {"status": "detecting", "error": "", "updatedAt": time.time()}
        try:
            detected = detect_local_browser_process(client_port, server_port)
            if detected and detected.get("executable"):
                self._set_detect_state(did, "ready")
            else:
                self._set_detect_state(did, "failed", "未能探测到浏览器启动路径，请使用手动配置或 .lnk")
            return detected
        except Exception as exc:
            self._set_detect_state(did, "failed", str(exc))
            return None

    def schedule_auto_detect_for_ws(self, device_id: str, client_id: str, ws: WebSocketConn, peer_ip: str, peer_port: int, server_port: int) -> None:
        dev = self.paired_devices.get_device(device_id)
        if not dev or self._has_launch_config(dev) or peer_ip not in {"127.0.0.1", "::1", "::ffff:127.0.0.1"} or peer_port <= 0:
            return
        def _run() -> None:
            if not self.hub.is_same_ws_client(client_id, ws):
                return
            detected = self.detect_local_browser_process(device_id, peer_port, server_port)
            if not detected or not detected.get("executable"):
                return
            if not self.hub.is_same_ws_client(client_id, ws):
                return
            self.paired_devices.update_auto_launch_config(device_id, executable=detected["executable"], args=detected.get("args", ""))
            self._set_detect_state(device_id, "ready")
        threading.Thread(target=_run, daemon=True).start()

    def _default_spawn(self, exe: str, args: str, working_dir: str = "") -> int:
        argv = [exe] + parse_browser_launch_argv(args)
        cwd: Optional[str] = None
        wd = _strip_outer_quotes(working_dir)
        if wd and not any(ch in wd for ch in ("\x00", "\r", "\n")) and os.path.isdir(wd):
            cwd = wd
        if os.name == "nt":
            creationflags = (
                getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
                | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            )
            proc = subprocess.Popen(
                argv,
                cwd=cwd,
                close_fds=True,
                creationflags=creationflags,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return int(proc.pid or 0)
        proc = subprocess.Popen(
            argv,
            cwd=cwd,
            close_fds=True,
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return int(proc.pid or 0)

    def launch_device(self, device_id: str, *, wait_seconds: float = 15.0) -> Dict[str, Any]:
        dev = self.paired_devices.get_device(device_id)
        if not dev or dev.get("revoked"):
            raise BridgeError("指定的已配对浏览器不存在或已被撤销", error_code="NOT_FOUND", status_code=404)
        client_id = str(dev.get("clientId") or "").strip()
        if client_id and self.hub.is_client_online(client_id):
            return {
                "ok": True,
                "launched": False,
                "alreadyOnline": True,
                "online": True,
                "pid": None,
                "deviceId": dev["deviceId"],
                "clientId": client_id,
            }
        lc = dev.get("launchConfig")
        if not isinstance(lc, dict) or (not lc.get("executable") and not lc.get("shortcutPath")):
            raise BridgeError(
                "该浏览器尚未配置启动路径，请先点击「启动配置」填写程序路径或 .lnk 快捷方式",
                error_code="LAUNCH_CONFIG_MISSING",
                status_code=400,
            )
        exe = str(lc.get("executable") or "").strip()
        args = str(lc.get("args") or "").strip()
        working_dir = str(lc.get("workingDirectory") or "").strip()
        if not exe and lc.get("shortcutPath"):
            resolved = resolve_windows_shortcut(str(lc["shortcutPath"]), check_exists=self._check_exists)
            exe = resolved["executable"]
            if not args:
                args = resolved["args"]
            if not working_dir:
                working_dir = resolved.get("workingDirectory", "")
        exe = validate_browser_executable(exe, check_exists=self._check_exists)
        args = clean_browser_launch_args(args)
        # 提前验证参数可安全切分
        parse_browser_launch_argv(args)
        config_sig = json.dumps({"executable": exe, "args": args, "workingDirectory": working_dir, "shortcutPath": lc.get("shortcutPath", "")}, sort_keys=True, ensure_ascii=False)
        inflight_event: Optional[threading.Event] = None
        inflight_owner = False
        did = str(dev["deviceId"])
        with self._lock:
            current = self._inflight.get(did)
            if current and current.get("config_sig") == config_sig:
                inflight_event = current["event"]
            else:
                inflight_event = threading.Event()
                self._inflight[did] = {"event": inflight_event, "config_sig": config_sig, "result": None, "error": None}
                inflight_owner = True
        if not inflight_owner:
            inflight_event.wait(timeout=min(35.0, max(0.0, float(wait_seconds or 0.0)) + 5.0))
            if current.get("error") is not None:
                raise current["error"]
            if current.get("result") is not None:
                return dict(current["result"])
            if client_id and self.hub.is_client_online(client_id):
                return {"ok": True, "launched": False, "alreadyOnline": False, "online": True, "pid": None, "deviceId": did, "clientId": client_id}
            raise BridgeError("浏览器拉起操作等待超时", error_code="LAUNCH_TIMEOUT", status_code=503)

        try:
            now = time.time()
            should_spawn = True
            with self._lock:
                prev = self._recent_launches.get(did)
                if isinstance(prev, tuple):
                    last_ts, last_sig = prev
                else:
                    last_ts, last_sig = float(prev or 0.0), ""
                if (now - last_ts) < self.LAUNCH_COOLDOWN_SECONDS and last_sig == config_sig:
                    should_spawn = False
                else:
                    self._recent_launches[did] = (now, config_sig)

            pid: Optional[int] = None
            if should_spawn:
                try:
                    if self._spawn_fn is not None:
                        pid = int(self._spawn_fn(exe, args) or 0)
                    else:
                        pid = int(self._default_spawn(exe, args, working_dir=working_dir) or 0)
                except Exception as exc:
                    with self._lock:
                        self._recent_launches.pop(did, None)
                    raise BridgeError(f"拉起浏览器进程失败：{exc}", error_code="LAUNCH_FAILED", status_code=500) from exc

            wait_s = min(30.0, max(0.0, float(wait_seconds or 0.0)))
            online = self.hub.wait_client_online(client_id, wait_s) if client_id and wait_s > 0 else bool(client_id and self.hub.is_client_online(client_id))
            result = {"ok": True, "launched": should_spawn, "alreadyOnline": False, "online": online, "pid": pid, "deviceId": did, "clientId": client_id}
            with self._lock:
                entry = self._inflight.get(did)
                if entry and entry.get("event") is inflight_event:
                    entry["result"] = result
            return result
        except BridgeError as exc:
            with self._lock:
                entry = self._inflight.get(did)
                if entry and entry.get("event") is inflight_event:
                    entry["error"] = exc
            raise
        finally:
            with self._lock:
                entry = self._inflight.get(did)
                if entry and entry.get("event") is inflight_event:
                    entry["event"].set()
                    self._inflight.pop(did, None)

    def ensure_client_online_for_task(
        self,
        client_id: Optional[str],
        action: str,
        *,
        wait_seconds: float = 18.0,
    ) -> Optional[Dict[str, Any]]:
        if str(action or "").strip() == "page.ping":
            return None
        target_cid = str(client_id or "").strip()
        if target_cid:
            if self.hub.is_client_online(target_cid):
                return None
            dev = self.paired_devices.get_active_device_by_client_id(target_cid)
            if not dev:
                return None
            lc = dev.get("launchConfig")
            if not isinstance(lc, dict) or not (lc.get("executable") or lc.get("shortcutPath")):
                return None
            if not lc.get("autoLaunch", True):
                raise BridgeError("指定的浏览器当前离线且未开启「离线自动拉起」，请先在浏览器管理中手动拉起或开启自动拉起", error_code="CLIENT_OFFLINE_MANUAL_LAUNCH", status_code=503)
            result = self.launch_device(dev["deviceId"], wait_seconds=wait_seconds)
            if not result.get("online"):
                raise BridgeError("已自动拉起浏览器进程，但等待插件重连超时，请检查该浏览器扩展是否已启用", error_code="LAUNCH_TIMEOUT", status_code=503)
            return result

        if self.hub.has_any_online_client():
            return None
        candidates = self.paired_devices.list_auto_launch_candidates()
        if len(candidates) > 1:
            raise BridgeError(f"当前无在线浏览器，且存在 {len(candidates)} 台支持自动拉起的浏览器，请在执行配置中指定具体目标浏览器", error_code="AMBIGUOUS_CLIENT", status_code=503)
        if not candidates:
            return None
        result = self.launch_device(candidates[0]["deviceId"], wait_seconds=wait_seconds)
        if not result.get("online"):
            raise BridgeError("已自动拉起浏览器进程，但等待插件重连超时，请检查该浏览器扩展是否已启用", error_code="LAUNCH_TIMEOUT", status_code=503)
        return result


class BridgeServer:
    """本地常驻桥接 HTTP + WebSocket 服务端（内置规则持久化与 Web 控制台）。"""

    def __init__(
        self,
        *,
        host: str = DEFAULT_HOST,
        port: int = DEFAULT_PORT,
        extension_token: str = "",
        api_token: str = "",
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
        data_dir: Optional[Path] = None,
        token_source: str = "",
    ):
        if host not in {"127.0.0.1", "localhost", "::1"}:
            raise ValueError("出于安全约束，BridgeServer 仅允许绑定本机回环地址（127.0.0.1 / localhost）")
        self.host = host
        self.port = int(port)
        ext_tok = str(extension_token or "").strip()
        api_tok = str(api_token or "").strip()
        generated = False
        if not ext_tok:
            ext_tok = "bb_ext_" + secrets.token_urlsafe(24)
            generated = True
        if not api_tok:
            api_tok = "bb_api_" + secrets.token_urlsafe(24)
            generated = True
        if hmac.compare_digest(ext_tok, api_tok):
            raise ValueError("出于安全隔离要求，extension_token 与 api_token 必须独立配置，禁止使用相同值")
        self.extension_token = ext_tok
        self.api_token = api_tok
        self.token_source = token_source or ("generated_ephemeral" if generated else "explicit")
        self.max_body_bytes = int(max_body_bytes)
        self.store = BridgeStore(data_dir=data_dir)
        self.studio_sessions = StudioSessionStore()
        self.paired_devices = PairedDeviceStore(self.store.data_dir)
        self.pairing = PairingManager()
        self.hub = BridgeHub(on_task_complete=self._on_task_complete)
        self.launcher = BrowserLauncher(self.hub, self.paired_devices)
        self._httpd: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._sweep_stop = threading.Event()
        self._sweep_thread: Optional[threading.Thread] = None

    def verify_extension_token(self, provided: str) -> Tuple[bool, Optional[Dict[str, Any]]]:
        tok = str(provided or "").strip()
        if not tok:
            return False, None
        if hmac.compare_digest(tok, self.extension_token):
            return True, None
        dev = self.paired_devices.verify_token(tok)
        if dev is not None:
            return True, dev
        return False, None

    def _on_task_complete(self, task: BridgeTask) -> None:
        if task.status != "completed":
            return
        if isinstance(task.data, dict) and isinstance(task.data.get("globalUpdates"), dict):
            self.store.merge_globals(task.data["globalUpdates"])
        self.store.record_run(
            {
                "taskId": task.task_id,
                "action": task.action,
                "ruleId": task.rule_id,
                "ruleName": task.display_name(),
                "source": task.source,
                "caller": task.caller,
                "url": str(task.payload.get("url") or (task.meta or {}).get("finalUrl") or ""),
                "state": task.state,
                "outcomeKnown": task.outcome_known,
                "ok": bool(task.ok),
                "error": task.error,
                "errorCode": task.error_code,
                "data": task.data,
                "meta": task.meta,
                "createdAt": task.created_at,
                "finishedAt": task.finished_at,
            }
        )

    @property
    def bound_port(self) -> int:
        if self._httpd is not None:
            return int(self._httpd.server_address[1])
        return self.port

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.bound_port}"

    def _make_handler(self):
        server_owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass  # 不把 URL 和 Token 写入默认 stderr 日志

            def _check_host(self) -> bool:
                if not is_loopback_host(self.headers.get("Host", "")):
                    self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_HOST", "error": "仅允许本机回环 Host 访问"})
                    return False
                return True

            def _check_origin(self, *, allow_extension: bool = True) -> bool:
                origin = (self.headers.get("Origin") or "").strip()
                if origin:
                    if not is_allowed_origin(
                        origin,
                        expected_port=server_owner.bound_port,
                        allow_extension=allow_extension,
                    ):
                        self._send_json(
                            403,
                            {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "非法或跨源请求 Origin 已被拒绝"},
                        )
                        return False
                    return True
                sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
                if sec_fetch_site == "cross-site":
                    self._send_json(
                        403,
                        {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "拒绝来自外部站点的跨源请求"},
                    )
                    return False
                return True

            def _bearer_token(self) -> str:
                auth = self.headers.get("Authorization", "")
                if auth.lower().startswith("bearer "):
                    return auth[7:].strip()
                return ""

            def _parse_cookies(self) -> Dict[str, str]:
                raw = self.headers.get("Cookie", "")
                out: Dict[str, str] = {}
                for part in raw.split(";"):
                    if "=" not in part:
                        continue
                    k, v = part.split("=", 1)
                    k = k.strip()
                    if k:
                        out[k] = v.strip()
                return out

            def _authorized_extension(
                self, *, allow_query_token: Optional[str] = None, send_error: bool = True
            ) -> Tuple[bool, Optional[Dict[str, Any]]]:
                provided = self._bearer_token() or (allow_query_token or "")
                ok, device = server_owner.verify_extension_token(provided)
                if ok:
                    return True, device
                if send_error:
                    self._send_json(401, {"ok": False, "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                return False, None

            def _check_extension_client(self, device: Optional[Dict[str, Any]], client_id: str) -> bool:
                if device and device.get("clientId") and device["clientId"] != client_id:
                    self._send_json(403, {"ok": False, "errorCode": "CLIENT_MISMATCH", "error": "clientId does not match paired device"})
                    return False
                return True

            def _authorized_control(self, *, require_csrf: bool = False, send_error: bool = True) -> bool:
                provided = self._bearer_token()
                if provided:
                    if hmac.compare_digest(provided, server_owner.api_token):
                        return True
                    if send_error:
                        self._send_json(401, {"ok": False, "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                    return False
                cookies = self._parse_cookies()
                sid = cookies.get("bb_studio_session", "")
                if sid:
                    origin = (self.headers.get("Origin") or "").strip()
                    sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
                    if origin and not is_allowed_origin(
                        origin, expected_port=server_owner.bound_port, allow_extension=False
                    ):
                        if send_error:
                            self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "非法或跨源请求 Origin 已被拒绝"})
                        return False
                    if sec_fetch_site == "cross-site":
                        if send_error:
                            self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "拒绝来自外部站点的跨源请求"})
                        return False
                    if require_csrf:
                        if not origin and sec_fetch_site != "same-origin":
                            if send_error:
                                self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "写操作缺少合法同源来源标识"})
                            return False
                        csrf = (self.headers.get("X-Bridge-CSRF") or "").strip()
                        if server_owner.studio_sessions.validate(sid, csrf_token=csrf, require_csrf=True):
                            return True
                    else:
                        if server_owner.studio_sessions.validate(sid, require_csrf=False):
                            return True
                if send_error:
                    self._send_json(401, {"ok": False, "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                return False

            def _authorized_control_or_extension(self) -> bool:
                if self._authorized_control(require_csrf=False, send_error=False):
                    return True
                ext_ok, _ = self._authorized_extension(send_error=False)
                if ext_ok:
                    return True
                self._send_json(401, {"ok": False, "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                return False

            def _read_json_body(self) -> Optional[Dict[str, Any]]:
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "无效的 Content-Length"})
                    return None
                if length < 0 or length > server_owner.max_body_bytes:
                    self._send_json(413, {"ok": False, "errorCode": "PAYLOAD_TOO_LARGE", "error": "请求体超过大小限制"})
                    return None
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    parsed = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    self._send_json(400, {"ok": False, "errorCode": "BAD_JSON", "error": "请求体不是有效 JSON"})
                    return None
                if not isinstance(parsed, dict):
                    self._send_json(400, {"ok": False, "errorCode": "BAD_JSON", "error": "请求体必须是 JSON 对象"})
                    return None
                return parsed

            def _send_static_file(self, file_path: Path, content_type: str) -> None:
                if not file_path.is_file():
                    self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "静态资源不存在"})
                    return
                body = file_path.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            def _send_json(
                self,
                status: int,
                payload: Dict[str, Any],
                *,
                extra_headers: Optional[List[Tuple[str, str]]] = None,
            ) -> None:
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Referrer-Policy", "no-referrer")
                if extra_headers:
                    for hk, hv in extra_headers:
                        self.send_header(hk, hv)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            def _handle_websocket(self, query: Dict[str, List[str]]) -> None:
                origin = (self.headers.get("Origin") or "").strip()
                if origin and not is_allowed_origin(
                    origin,
                    expected_port=server_owner.bound_port,
                    allow_extension=True,
                ):
                    self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "非法 WebSocket Origin"})
                    return
                header_token = self._bearer_token()
                query_token = (query.get("token") or [""])[0]
                pre_provided = header_token or query_token
                pre_authed = False
                paired_device: Optional[Dict[str, Any]] = None
                if pre_provided:
                    ext_ok, paired_device = server_owner.verify_extension_token(pre_provided)
                    if not ext_ok:
                        self._send_json(401, {"ok": False, "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                        return
                    if not self._check_extension_client(paired_device, (query.get("clientId") or [""])[0]):
                        return
                    pre_authed = True
                key = self.headers.get("Sec-WebSocket-Key", "").strip()
                if not key or self.headers.get("Upgrade", "").lower() != "websocket":
                    self._send_json(400, {"ok": False, "errorCode": "BAD_WS", "error": "无效的 WebSocket 握手请求"})
                    return

                accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
                handshake = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                )
                self.connection.sendall(handshake.encode("ascii"))
                self.close_connection = True

                client_id = (query.get("clientId") or [f"ws_{secrets.token_hex(4)}"])[0][:80]
                name = (query.get("name") or [client_id])[0][:80]
                version = (query.get("version") or ["1.0.0"])[0][:40]
                try:
                    max_conc = max(1, min(10, int((query.get("maxConcurrency") or ["1"])[0])))
                except ValueError:
                    max_conc = 1

                ws = WebSocketConn(self.connection, max_frame_bytes=server_owner.max_body_bytes)
                registered = False
                try:
                    if not pre_authed:
                        # 支持首帧认证（{type: "auth", token: "..."}），避免将 Token 暴露在 URL query 中
                        self.connection.settimeout(5.0)
                        first_text = ws.recv_message()
                        if first_text is None:
                            return
                        try:
                            auth_msg = json.loads(first_text)
                        except ValueError:
                            ws.send_close(4001)
                            return
                        if not isinstance(auth_msg, dict) or auth_msg.get("type") != "auth":
                            ws.send_close(4001)
                            return
                        tok = str(auth_msg.get("token") or "").strip()
                        ext_ok, paired_device = server_owner.verify_extension_token(tok)
                        if not ext_ok:
                            ws.send_json({"type": "error", "errorCode": "UNAUTHORIZED", "error": "Token 无效或缺失"})
                            ws.send_close(4001)
                            return
                        client_id = str(auth_msg.get("clientId") or client_id)[:80]
                        if paired_device and paired_device.get("clientId") and paired_device["clientId"] != str(auth_msg.get("clientId") or (query.get("clientId") or [""])[0]):
                            ws.send_json({"type": "error", "errorCode": "CLIENT_MISMATCH"})
                            ws.send_close(4003)
                            return
                        name = str(auth_msg.get("name") or name)[:80]
                        version = str(auth_msg.get("version") or version)[:40]
                        if auth_msg.get("maxConcurrency"):
                            try:
                                max_conc = max(1, min(10, int(auth_msg.get("maxConcurrency"))))
                            except (ValueError, TypeError):
                                pass
                        caps = auth_msg.get("capabilities") if isinstance(auth_msg.get("capabilities"), list) else None
                        server_owner.hub.register_ws_client(
                            client_id,
                            ws,
                            name=name,
                            version=version,
                            capabilities=caps,
                            max_concurrency=max_conc,
                            paired_device_id=paired_device["deviceId"] if paired_device else None,
                            peer_ip=str(self.client_address[0] or "") if isinstance(self.client_address, tuple) else "",
                            peer_port=int(self.client_address[1] or 0) if isinstance(self.client_address, tuple) and len(self.client_address) > 1 else 0,
                        )
                        registered = True
                    else:
                        server_owner.hub.register_ws_client(
                            client_id,
                            ws,
                            name=name,
                            version=version,
                            max_concurrency=max_conc,
                            paired_device_id=paired_device["deviceId"] if paired_device else None,
                            peer_ip=str(self.client_address[0] or "") if isinstance(self.client_address, tuple) else "",
                            peer_port=int(self.client_address[1] or 0) if isinstance(self.client_address, tuple) and len(self.client_address) > 1 else 0,
                        )
                        registered = True

                    # 两种认证路径（首帧 auth 与 pre_authed）注册成功后均触发本机浏览器启动配置自动探测
                    if registered and paired_device and isinstance(self.client_address, tuple) and len(self.client_address) >= 2:
                        peer_ip = str(self.client_address[0] or "")
                        peer_port = int(self.client_address[1] or 0)
                        if peer_ip in {"127.0.0.1", "::1", "::ffff:127.0.0.1"} and peer_port > 0:
                            dev_id_for_detect = paired_device["deviceId"]
                            cid_for_detect = client_id
                            srv_port = server_owner.bound_port
                            ws_ref = ws

                            server_owner.launcher.schedule_auto_detect_for_ws(dev_id_for_detect, cid_for_detect, ws_ref, peer_ip, peer_port, srv_port)
                    ws.send_json(
                        {
                            "type": "welcome",
                            "protocolVersion": PROTOCOL_VERSION,
                            "clientId": client_id,
                        }
                    )
                    self.connection.settimeout(60.0)
                    while not ws.closed:
                        try:
                            text = ws.recv_message()
                        except socket.timeout:
                            continue
                        if text is None:
                            break
                        try:
                            msg = json.loads(text)
                        except ValueError:
                            continue
                        if not isinstance(msg, dict):
                            continue
                        mtype = msg.get("type")
                        if mtype == "ping":
                            server_owner.hub.touch_client(
                                client_id,
                                name=str(msg.get("name") or name),
                                version=str(msg.get("version") or version),
                                capabilities=msg.get("capabilities") if isinstance(msg.get("capabilities"), list) else None,
                                max_concurrency=int(msg.get("maxConcurrency") or max_conc),
                                transport="ws",
                            )
                            ws.send_json({"type": "pong", "protocolVersion": PROTOCOL_VERSION, "ts": time.time()})
                        elif mtype == "hello":
                            server_owner.hub.touch_client(
                                client_id,
                                name=str(msg.get("name") or name),
                                version=str(msg.get("version") or version),
                                capabilities=msg.get("capabilities") if isinstance(msg.get("capabilities"), list) else None,
                                max_concurrency=int(msg.get("maxConcurrency") or max_conc),
                                transport="ws",
                            )
                        elif mtype == "task_heartbeat":
                            server_owner.hub.heartbeat_task(str(msg.get("taskId") or ""), client_id=client_id)
                        elif mtype == "step_progress":
                            raw_top = msg.get("topIndex")
                            raw_no = msg.get("stepNo")
                            server_owner.hub.update_task_progress(
                                str(msg.get("taskId") or ""),
                                client_id=client_id,
                                top_index=int(raw_top) if isinstance(raw_top, int) else None,
                                step_no=int(raw_no) if isinstance(raw_no, int) else None,
                                step_type=str(msg.get("stepType") or ""),
                            )
                        elif mtype == "result":
                            server_owner.hub.complete_task(
                                str(msg.get("taskId") or ""),
                                client_id=client_id,
                                ok=bool(msg.get("ok")),
                                data=msg.get("data"),
                                error=msg.get("error"),
                                error_code=msg.get("errorCode"),
                                meta=msg.get("meta") if isinstance(msg.get("meta"), dict) else {},
                                outcome=msg.get("outcome"),
                            )
                        elif mtype == "cancel_ack":
                            server_owner.hub.confirm_cancel(
                                str(msg.get("taskId") or ""),
                                client_id=client_id,
                                cleaned_up=bool(msg.get("cleanedUp", True)),
                                reason=str(msg.get("reason") or "") or None,
                            )
                except (ConnectionError, OSError, ValueError):
                    pass
                finally:
                    ws.closed = True
                    if registered:
                        server_owner.hub.unregister_ws_client(client_id, ws)

            def do_GET(self) -> None:
                if not self._check_host():
                    return
                parsed = urlsplit(self.path)
                path = parsed.path
                query = parse_qs(parsed.query)

                if path == "/bridge/ws":
                    self._handle_websocket(query)
                    return

                if path.startswith("/bridge/") and not self._check_origin(allow_extension=True):
                    return

                if path == "/" or path == "/index.html":
                    self._send_static_file(WEB_DIR / "index.html", "text/html; charset=utf-8")
                    return

                if path == "/web/app.css":
                    self._send_static_file(WEB_DIR / "app.css", "text/css; charset=utf-8")
                    return

                if path.startswith("/web/js/") and path.endswith(".js"):
                    js_name = path[len("/web/js/") :]
                    if re.fullmatch(r"[A-Za-z0-9_-]+\.js", js_name):
                        self._send_static_file(WEB_DIR / "js" / js_name, "application/javascript; charset=utf-8")
                        return

                if path == "/web/i18n.js":
                    self._send_static_file(PROJECT_ROOT / "extension" / "i18n.js", "application/javascript; charset=utf-8")
                    return

                if path == "/bridge/health":
                    if not self._authorized_control_or_extension():
                        return
                    clients = server_owner.hub.list_clients()
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "protocolVersion": PROTOCOL_VERSION,
                            "onlineClients": len(clients),
                            "ruleCount": len(server_owner.store.list_rules()),
                        },
                    )
                    return

                if path == "/bridge/pair/pending":
                    if not self._authorized_control(require_csrf=False):
                        return
                    self._send_json(200, {"ok": True, "requests": server_owner.pairing.list_pending()})
                    return

                if path == "/bridge/paired-clients":
                    if not self._authorized_control(require_csrf=False):
                        return
                    self._send_json(200, {"ok": True, "devices": [server_owner.launcher.enrich_device_view(d) for d in server_owner.paired_devices.list_devices()]})
                    return

                if path.startswith("/bridge/paired-clients/") and path.endswith("/launch-config"):
                    if not self._authorized_control(require_csrf=False):
                        return
                    device_id = unquote(path[len("/bridge/paired-clients/") : -len("/launch-config")].strip("/"))
                    dev = server_owner.paired_devices.get_device(device_id)
                    if not dev or dev.get("revoked"):
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "已配对浏览器不存在或已撤销"})
                        return
                    self._send_json(200, {"ok": True, "device": server_owner.launcher.enrich_device_view(dev)})
                    return

                if path == "/bridge/rules":
                    if not self._authorized_control_or_extension():
                        return
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "protocolVersion": PROTOCOL_VERSION,
                            "rules": server_owner.store.list_rules(),
                        },
                    )
                    return

                if path == "/bridge/elements":
                    if not self._authorized_control_or_extension():
                        return
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "protocolVersion": PROTOCOL_VERSION,
                            "elements": server_owner.store.list_elements(),
                        },
                    )
                    return

                if path == "/bridge/element-groups":
                    if not self._authorized_control_or_extension():
                        return
                    self._send_json(200, {"ok": True, "groups": server_owner.store.list_element_groups()})
                    return

                if path == "/bridge/runs":
                    if not self._authorized_control(require_csrf=False):
                        return
                    active_runs = server_owner.hub.list_active_runs()
                    active_ids = {r.get("taskId") for r in active_runs if r.get("taskId")}
                    history_runs = [r for r in server_owner.store.list_runs() if r.get("taskId") not in active_ids]
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "protocolVersion": PROTOCOL_VERSION,
                            "activeCount": len(active_runs),
                            "runs": active_runs + history_runs,
                        },
                    )
                    return

                if path == "/bridge/clients":
                    if not self._authorized_control(require_csrf=False):
                        return
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "protocolVersion": PROTOCOL_VERSION,
                            "clients": server_owner.hub.list_clients(),
                        },
                    )
                    return

                if path.startswith("/bridge/rules/") and path.endswith("/versions"):
                    if not self._authorized_control(require_csrf=False):
                        return
                    rule_id = unquote(path[len("/bridge/rules/") : -len("/versions")].strip("/"))
                    rule = server_owner.store.get_rule(rule_id)
                    if rule is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "流程不存在"})
                        return
                    versions, head_commit_id = server_owner.store.list_rule_versions(rule["id"])
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "currentVersion": int(rule.get("version") or 1),
                            "headCommitId": head_commit_id,
                            "hasUnpublishedChanges": rule["hasUnpublishedChanges"],
                            "updatedAt": rule.get("updatedAt") or "",
                            "versions": versions,
                        },
                    )
                    return

                if path.startswith("/bridge/rules/"):
                    if not self._authorized_control(require_csrf=False):
                        return
                    rule_id = unquote(path[len("/bridge/rules/") :].strip("/"))
                    rule = server_owner.store.get_rule(rule_id)
                    if rule is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "流程不存在"})
                        return
                    self._send_json(200, {"ok": True, "rule": rule})
                    return

                if path.startswith("/bridge/elements/"):
                    if not self._authorized_control(require_csrf=False):
                        return
                    el_id = unquote(path[len("/bridge/elements/") :].strip("/"))
                    el = server_owner.store.get_element(el_id)
                    if el is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "元素不存在"})
                        return
                    self._send_json(200, {"ok": True, "element": el})
                    return

                if path == "/bridge/registry":
                    if not self._authorized_control(require_csrf=False):
                        return
                    self._send_json(200, {"ok": True, **get_registry_snapshot()})
                    return

                if path == "/bridge/globals":
                    if not self._authorized_control(require_csrf=False):
                        return
                    self._send_json(200, {"ok": True, "globals": server_owner.store.get_globals()})
                    return

                if path.startswith("/bridge/tasks/"):
                    if not self._authorized_control(require_csrf=False):
                        return
                    task_id = path[len("/bridge/tasks/") :].strip("/")
                    try:
                        wait_s = float((query.get("wait") or ["0"])[0])
                    except ValueError:
                        wait_s = 0.0
                    task = server_owner.hub.get_task(task_id, wait_seconds=max(0.0, min(120.0, wait_s)))
                    if task is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "任务不存在"})
                        return
                    self._send_json(200, task.to_status_dict())
                    return

                self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "未知接口"})

            def do_POST(self) -> None:
                if not self._check_host():
                    return
                if not self._check_origin(allow_extension=True):
                    return
                parsed = urlsplit(self.path)
                path = parsed.path

                if path == "/bridge/studio/session":
                    origin = (self.headers.get("Origin") or "").strip()
                    sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
                    init_hdr = (self.headers.get("X-Bridge-Studio-Init") or "").strip()
                    if not origin or not is_allowed_origin(
                        origin, expected_port=server_owner.bound_port, allow_extension=False
                    ):
                        self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "仅允许本机工作台同源页面初始化会话"})
                        return
                    if sec_fetch_site and sec_fetch_site != "same-origin":
                        self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_ORIGIN", "error": "拒绝跨站会话初始化请求"})
                        return
                    if init_hdr != "1":
                        self._send_json(403, {"ok": False, "errorCode": "FORBIDDEN_INIT", "error": "缺少工作台会话初始化安全请求头"})
                        return
                    session = server_owner.studio_sessions.get_session(self._parse_cookies().get("bb_studio_session", ""))
                    if session is not None:
                        self._send_json(200, {"ok": True, "csrfToken": session["csrf_token"], "expiresAt": session["expires_at"], "mode": "studio_session"})
                        return
                    sid, csrf, expires_at = server_owner.studio_sessions.create_session()
                    self._send_json(
                        200,
                        {"ok": True, "csrfToken": csrf, "expiresAt": expires_at, "mode": "studio_session"},
                        extra_headers=[
                            ("Set-Cookie", f"bb_studio_session={sid}; HttpOnly; SameSite=Strict; Path=/"),
                        ],
                    )
                    return

                if path == "/bridge/pair/request":
                    body = self._read_json_body()
                    if body is None:
                        return
                    status, res = server_owner.pairing.create_request(
                        str(body.get("clientId") or ""),
                        str(body.get("instanceName") or ""),
                        str(body.get("challengeSecret") or ""),
                    )
                    self._send_json(status, res)
                    return

                if path == "/bridge/pair/claim":
                    body = self._read_json_body()
                    if body is None:
                        return
                    status, res = server_owner.pairing.claim(
                        str(body.get("requestId") or ""),
                        str(body.get("challengeSecret") or ""),
                    )
                    self._send_json(status, res)
                    return

                if path == "/bridge/pair/approve":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    status, res = server_owner.pairing.approve(
                        str(body.get("requestId") or ""),
                        str(body.get("pairCode") or ""),
                        server_owner.paired_devices,
                    )
                    if status == 200:
                        for old_id in res["old_device_ids"]:
                            server_owner.hub.disconnect_paired_device(old_id)
                    self._send_json(status, res)
                    return

                if path == "/bridge/pair/reject":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    status, res = server_owner.pairing.reject(str(body.get("requestId") or ""))
                    self._send_json(status, res)
                    return

                if path == "/bridge/paired-clients/resolve-shortcut":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    try:
                        resolved = resolve_windows_shortcut(str(body.get("shortcutPath") or ""))
                    except BridgeError as exc:
                        self._send_json(exc.status_code, {"ok": False, "errorCode": exc.error_code, "error": str(exc)})
                        return
                    self._send_json(200, {"ok": True, **resolved})
                    return

                if path.startswith("/bridge/paired-clients/") and path.endswith("/launch-config"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    device_id = unquote(path[len("/bridge/paired-clients/") : -len("/launch-config")].strip("/"))
                    body = self._read_json_body()
                    if body is None:
                        return
                    if body.get("clear"):
                        updated = server_owner.paired_devices.clear_launch_config(device_id)
                        if not updated:
                            self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "已配对浏览器不存在或已撤销"})
                            return
                        server_owner.launcher.reset_detect_state(device_id)
                        self._send_json(200, {"ok": True, "device": server_owner.launcher.enrich_device_view(updated)})
                        return
                    shortcut_path = _strip_outer_quotes(str(body.get("shortcutPath") or ""))
                    executable = _strip_outer_quotes(str(body.get("executable") or ""))
                    args_str = str(body.get("args") or "").strip()
                    working_dir = _strip_outer_quotes(str(body.get("workingDirectory") or ""))
                    auto_launch = True if body.get("autoLaunch") is None else bool(body.get("autoLaunch"))
                    try:
                        if shortcut_path and not executable:
                            resolved = resolve_windows_shortcut(
                                shortcut_path,
                                check_exists=server_owner.launcher._check_exists,
                            )
                            executable = resolved["executable"]
                            if not args_str:
                                args_str = resolved["args"]
                            if not working_dir:
                                working_dir = resolved.get("workingDirectory", "")
                        executable = validate_browser_executable(
                            executable,
                            check_exists=server_owner.launcher._check_exists,
                        )
                        args_str = clean_browser_launch_args(args_str)
                        parse_browser_launch_argv(args_str)
                    except BridgeError as exc:
                        self._send_json(exc.status_code, {"ok": False, "errorCode": exc.error_code, "error": str(exc)})
                        return
                    updated = server_owner.paired_devices.update_launch_config(
                        device_id,
                        executable=executable,
                        args=args_str,
                        shortcut_path=shortcut_path,
                        working_directory=working_dir,
                        auto_launch=auto_launch,
                        source="manual",
                    )
                    if not updated:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "已配对浏览器不存在或已撤销"})
                        return
                    self._send_json(200, {"ok": True, "device": server_owner.launcher.enrich_device_view(updated)})
                    return

                if path.startswith("/bridge/paired-clients/") and path.endswith("/redetect"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    if self._read_json_body() is None:
                        return
                    device_id = unquote(path[len("/bridge/paired-clients/") : -len("/redetect")].strip("/"))
                    dev = server_owner.paired_devices.get_device(device_id)
                    if not dev or dev.get("revoked"):
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "已配对浏览器不存在或已撤销"})
                        return
                    endpoint = server_owner.hub.get_ws_client_endpoint(str(dev.get("clientId") or ""))
                    if not endpoint:
                        self._send_json(400, {"ok": False, "errorCode": "CLIENT_OFFLINE", "error": "该浏览器当前不在线，请先打开浏览器并连接后再重新探测"})
                        return
                    peer_ip, peer_port, ws = endpoint
                    if peer_ip not in {"127.0.0.1", "::1", "::ffff:127.0.0.1"} or peer_port <= 0:
                        self._send_json(400, {"ok": False, "errorCode": "NON_LOCAL_CLIENT", "error": "仅支持本机浏览器连接重新探测"})
                        return
                    detected = server_owner.launcher.detect_local_browser_process(device_id, peer_port, server_owner.bound_port)
                    if not detected or not detected.get("executable") or not server_owner.hub.is_same_ws_client(str(dev.get("clientId") or ""), ws):
                        self._send_json(400, {"ok": False, "errorCode": "DETECT_FAILED", "error": "未能探测到浏览器启动路径，请使用手动配置或 .lnk"})
                        return
                    updated = server_owner.paired_devices.force_auto_launch_config(device_id, executable=detected["executable"], args=detected.get("args", ""))
                    if not updated:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "已配对浏览器不存在或已撤销"})
                        return
                    self._send_json(200, {"ok": True, "device": server_owner.launcher.enrich_device_view(updated)})
                    return

                if path.startswith("/bridge/paired-clients/") and path.endswith("/launch"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    device_id = unquote(path[len("/bridge/paired-clients/") : -len("/launch")].strip("/"))
                    body = self._read_json_body()
                    if body is None:
                        return
                    raw_wait = body.get("waitSeconds")
                    if raw_wait is None:
                        wait_seconds = 15.0
                    else:
                        try:
                            parsed_wait = float(raw_wait)
                        except (ValueError, TypeError):
                            self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "waitSeconds 必须是有效数字"})
                            return
                        if not math.isfinite(parsed_wait):
                            self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "waitSeconds 必须是有限数值"})
                            return
                        wait_seconds = min(30.0, max(0.0, parsed_wait))
                    try:
                        res = server_owner.launcher.launch_device(device_id, wait_seconds=wait_seconds)
                    except BridgeError as exc:
                        self._send_json(exc.status_code, {"ok": False, "errorCode": exc.error_code, "error": str(exc)})
                        return
                    self._send_json(200, res)
                    return

                if path == "/bridge/heartbeat":
                    ext_ok, paired_device = self._authorized_extension()
                    if not ext_ok:
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    client_id = str(body.get("clientId") or "").strip()[:80]
                    if not self._check_extension_client(paired_device, client_id):
                        return
                    if not client_id or not body.get("taskId"):
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 clientId 或 taskId"})
                        return
                    accepted = server_owner.hub.heartbeat_task(str(body["taskId"]), client_id=client_id)
                    self._send_json(200, {"ok": True, "accepted": accepted})
                    return

                if path == "/bridge/poll":
                    ext_ok, paired_device = self._authorized_extension()
                    if not ext_ok:
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    if not self._check_extension_client(paired_device, str(body.get("clientId") or "")):
                        return
                    client_id = str(body.get("clientId") or "").strip()[:80]
                    if not client_id:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 clientId"})
                        return
                    raw_poll_wait = body.get("waitSeconds")
                    task, cancel_ids = server_owner.hub.poll_task(
                        client_id,
                        name=str(body.get("name") or client_id)[:80],
                        version=str(body.get("version") or "1.0.0")[:40],
                        capabilities=body.get("capabilities") if isinstance(body.get("capabilities"), list) else None,
                        max_concurrency=int(body.get("maxConcurrency") or 1),
                        wait_seconds=float(raw_poll_wait if raw_poll_wait is not None else DEFAULT_POLL_TIMEOUT),
                        paired_device_id=paired_device["deviceId"] if paired_device else None,
                    )
                    self._send_json(
                        200,
                        {
                            "protocolVersion": PROTOCOL_VERSION,
                            "task": task.to_wire_task() if task else None,
                            "cancelTaskIds": cancel_ids,
                        },
                    )
                    return

                if path == "/bridge/cancel-ack":
                    ext_ok, paired_device = self._authorized_extension()
                    if not ext_ok:
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    if not self._check_extension_client(paired_device, str(body.get("clientId") or "")):
                        return
                    task_id = str(body.get("taskId") or "").strip()
                    if not task_id:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 taskId"})
                        return
                    accepted = server_owner.hub.confirm_cancel(
                        task_id,
                        client_id=str(body.get("clientId") or "") or None,
                        cleaned_up=bool(body.get("cleanedUp", True)),
                        reason=str(body.get("reason") or "") or None,
                    )
                    self._send_json(200, {"ok": True, "accepted": accepted})
                    return

                if path == "/bridge/result":
                    ext_ok, paired_device = self._authorized_extension()
                    if not ext_ok:
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    if not self._check_extension_client(paired_device, str(body.get("clientId") or "")):
                        return
                    task_id = str(body.get("taskId") or "").strip()
                    if not task_id:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少 taskId"})
                        return
                    accepted = server_owner.hub.complete_task(
                        task_id,
                        client_id=str(body.get("clientId") or "") or None,
                        ok=bool(body.get("ok")),
                        data=body.get("data"),
                        error=body.get("error"),
                        error_code=body.get("errorCode"),
                        meta=body.get("meta") if isinstance(body.get("meta"), dict) else {},
                        outcome=body.get("outcome"),
                    )
                    self._send_json(200, {"ok": True, "accepted": accepted})
                    return

                if path == "/bridge/rules":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    try:
                        saved = server_owner.store.upsert_rule(body)
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_RULE", "error": str(exc)})
                        return
                    self._send_json(200, {"ok": True, "rule": saved})
                    return

                if path == "/bridge/elements":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    try:
                        saved = server_owner.store.upsert_element(body)
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_ELEMENT", "error": str(exc)})
                        return
                    self._send_json(200, {"ok": True, "element": saved})
                    return

                if path == "/bridge/element-groups":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None: return
                    try: grp = server_owner.store.create_element_group(str(body.get("name") or ""))
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": str(exc)}); return
                    self._send_json(200, {"ok": True, "group": grp, "groups": server_owner.store.list_element_groups()}); return

                if path == "/bridge/element-groups/auto-by-page":
                    if not self._authorized_control(require_csrf=True): return
                    body = self._read_json_body()
                    if body is None: return
                    self._send_json(200, server_owner.store.auto_group_elements_by_page(bool(body.get("onlyDefault", True)))); return

                if path == "/bridge/elements/move":
                    if not self._authorized_control(require_csrf=True): return
                    body = self._read_json_body()
                    if body is None: return
                    try: result = server_owner.store.move_elements_to_group(body.get("elementIds") if isinstance(body.get("elementIds"), list) else [], str(body.get("groupId") or ""))
                    except KeyError:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "分组不存在"}); return
                    self._send_json(200, {"ok": True, **result, "groups": server_owner.store.list_element_groups()}); return

                if path.startswith("/bridge/element-groups/") and path.endswith("/rename"):
                    if not self._authorized_control(require_csrf=True): return
                    gid = unquote(path[len("/bridge/element-groups/"):-len("/rename")].strip("/"))
                    body = self._read_json_body()
                    if body is None: return
                    try: grp = server_owner.store.rename_element_group(gid, str(body.get("name") or ""))
                    except KeyError:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "分组不存在"}); return
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": str(exc)}); return
                    self._send_json(200, {"ok": True, "group": grp, "groups": server_owner.store.list_element_groups()}); return

                if path == "/bridge/globals":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    raw_g = body.get("globals") if isinstance(body.get("globals"), dict) else body
                    try:
                        saved = server_owner.store.set_globals(raw_g)
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_GLOBALS", "error": str(exc)})
                        return
                    self._send_json(200, {"ok": True, "globals": saved})
                    return

                if path.startswith("/bridge/rules/") and path.endswith("/versions"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    rule_id = unquote(path[len("/bridge/rules/") : -len("/versions")].strip("/"))
                    result = server_owner.store.publish_rule_version(rule_id, message=str(body.get("message") or ""))
                    status = 200 if result["ok"] else (404 if result["errorCode"] == "NOT_FOUND" else 400)
                    self._send_json(status, result)
                    return

                if path.startswith("/bridge/rules/") and "/versions/" in path and (path.endswith("/restore") or path.endswith("/checkout")):
                    if not self._authorized_control(require_csrf=True):
                        return
                    suffix = "/checkout" if path.endswith("/checkout") else "/restore"
                    inner = path[len("/bridge/rules/") : -len(suffix)].strip("/")
                    parts = inner.split("/versions/", 1)
                    if len(parts) != 2 or not parts[0] or not parts[1]:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "无效的版本切换路径"})
                        return
                    rule_id = unquote(parts[0].strip("/"))
                    commit_id = unquote(parts[1].strip("/"))
                    checked_out = server_owner.store.checkout_rule_version(rule_id, commit_id)
                    if checked_out is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "流程或提交版本不存在"})
                        return
                    self._send_json(200, {"ok": True, "rule": checked_out})
                    return

                if path.startswith("/bridge/rules/") and path.endswith("/run"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    raw_key = unquote(path[len("/bridge/rules/") : -len("/run")].strip("/"))
                    rule = server_owner.store.get_rule(raw_key)
                    if rule is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": f"规则不存在: {raw_key}"})
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    # 阶段 6 支持平台按指定版本或 commitId 运行流程（默认运行当前 HEAD）
                    selected_commit_id = str(body.get("commitId") or "").strip()
                    selected_version = body.get("version")
                    effective_payload = dict(rule.get("payload") or {})
                    effective_version = int(rule.get("version") or 1)
                    effective_commit_id = str(rule.get("headCommitId") or "")
                    if selected_commit_id or selected_version is not None:
                        with server_owner.store._lock:
                            commits, _ = server_owner.store._ensure_head_commit_locked(rule)
                            matched_commit = None
                            if selected_commit_id:
                                matched_commit = next(
                                    (c for c in commits if c.get("commitId") == selected_commit_id or c.get("versionId") == selected_commit_id),
                                    None,
                                )
                            elif selected_version is not None:
                                try:
                                    want_v = int(selected_version)
                                except (TypeError, ValueError):
                                    self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "无效的流程版本号"})
                                    return
                                matched_commit = next((c for c in commits if int(c.get("version") or 0) == want_v), None)
                            if matched_commit is None or not isinstance(matched_commit.get("snapshot"), dict):
                                self._send_json(404, {"ok": False, "errorCode": "VERSION_NOT_FOUND", "error": "指定的流程版本不存在"})
                                return
                            snap_payload = matched_commit["snapshot"].get("payload")
                            effective_payload = json.loads(json.dumps(snap_payload or {"steps": []}, ensure_ascii=False))
                            effective_version = int(matched_commit.get("version") or effective_version)
                            effective_commit_id = str(matched_commit.get("commitId") or "")
                    payload = server_owner.store.resolve_payload_elements(effective_payload)
                    merged_params: Dict[str, Any] = server_owner.store.get_globals()
                    if isinstance(payload.get("params"), dict):
                        merged_params.update(payload["params"])
                    if isinstance(body.get("params"), dict):
                        merged_params.update(body["params"])
                    if merged_params:
                        payload["params"] = merged_params
                    if body.get("url"):
                        payload["url"] = str(body["url"]).strip()
                    if merged_params and isinstance(payload.get("url"), str):
                        def _sub_url(m: re.Match) -> str:
                            k = m.group(1).strip()
                            return str(merged_params.get(k, m.group(0)))
                        payload["url"] = re.sub(r"\{\{\s*([^}]+?)\s*\}\}", _sub_url, payload["url"])
                    if body.get("silentMode"):
                        payload["silentMode"] = str(body["silentMode"]).strip()
                    if body.get("attachExisting") is not None:
                        payload["attachExisting"] = bool(body.get("attachExisting"))
                    action = "page.replay"
                    timeout_ms = _normalize_task_timeout(body.get("timeoutMs"))
                    raw_wait = body.get("waitSeconds")
                    wait_seconds = min(305.0, max(0.0, float(raw_wait if raw_wait is not None else (timeout_ms / 1000.0 + 2.0 if timeout_ms else 30.0))))
                    client_id = str(body.get("clientId") or "").strip() or None
                    is_studio_req = bool(server_owner.studio_sessions.get_session(self._parse_cookies().get("bb_studio_session", "")))
                    req_source = str(body.get("source") or self.headers.get("X-Bridge-Source") or ("studio" if is_studio_req else "api")).strip()[:32]
                    req_caller = str(body.get("caller") or self.headers.get("X-Bridge-Caller") or "").strip()[:120]
                    try:
                        server_owner.launcher.ensure_client_online_for_task(client_id, action)
                    except BridgeError as exc:
                        self._send_json(exc.status_code, {"ok": False, "errorCode": exc.error_code, "error": str(exc)})
                        return
                    try:
                        task = server_owner.hub.submit_task(
                            action,
                            payload,
                            timeout_ms=timeout_ms,
                            client_id=client_id,
                            rule_id=rule["id"],
                            rule_name=rule["name"],
                            source=req_source,
                            caller=req_caller,
                        )
                    except BridgeError as exc:
                        self._send_json(
                            exc.status_code,
                            {"ok": False, "errorCode": exc.error_code, "error": str(exc)},
                        )
                        return
                    if wait_seconds > 0:
                        done = server_owner.hub.get_task(task.task_id, wait_seconds=wait_seconds)
                        assert done is not None
                        out = done.to_status_dict()
                        out["ruleId"] = rule["id"]
                        out["ruleName"] = rule["name"]
                        out["ruleVersion"] = effective_version
                        out["commitId"] = effective_commit_id
                        self._send_json(200, out)
                    else:
                        out = task.to_status_dict()
                        out["ruleId"] = rule["id"]
                        out["ruleName"] = rule["name"]
                        out["ruleVersion"] = effective_version
                        out["commitId"] = effective_commit_id
                        self._send_json(202, out)
                    return

                if path.startswith("/bridge/tasks/") and path.endswith("/cancel"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    task_id = unquote(path[len("/bridge/tasks/") : -len("/cancel")].strip("/"))
                    cancelled = server_owner.hub.cancel_task(task_id)
                    if cancelled is None:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "任务不存在"})
                        return
                    self._send_json(200, {"ok": True, "task": cancelled.to_status_dict()})
                    return

                if path == "/bridge/tasks":
                    if not self._authorized_control(require_csrf=True):
                        return
                    body = self._read_json_body()
                    if body is None:
                        return
                    action = str(body.get("action") or "").strip()
                    payload = body.get("payload")
                    if not action or not isinstance(payload, dict):
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": "缺少有效的 action 或 payload"})
                        return
                    if action == "page.replay":
                        val = validate_flow_payload(payload, strict_save=False)
                        if not val["ok"]:
                            self._send_json(
                                400,
                                {
                                    "ok": False,
                                    "errorCode": val["errors"][0]["code"],
                                    "error": val["errors"][0]["message"],
                                    "errors": val["errors"],
                                },
                            )
                            return
                    payload = server_owner.store.resolve_payload_elements(payload)
                    if action == "page.replay":
                        merged_g = server_owner.store.get_globals()
                        if isinstance(payload.get("params"), dict):
                            merged_g.update(payload["params"])
                        if merged_g:
                            payload["params"] = merged_g
                    timeout_ms = _normalize_task_timeout(body.get("timeoutMs"))
                    wait_seconds = min(305.0, max(0.0, float(body.get("waitSeconds") or 0.0)))
                    client_id = str(body.get("clientId") or "").strip() or None
                    is_studio_req = bool(server_owner.studio_sessions.get_session(self._parse_cookies().get("bb_studio_session", "")))
                    req_source = str(body.get("source") or self.headers.get("X-Bridge-Source") or ("studio" if is_studio_req else "api")).strip()[:32]
                    req_caller = str(body.get("caller") or self.headers.get("X-Bridge-Caller") or "").strip()[:120]
                    req_task_name = str(body.get("taskName") or "").strip()[:120]
                    try:
                        server_owner.launcher.ensure_client_online_for_task(client_id, action)
                    except BridgeError as exc:
                        self._send_json(exc.status_code, {"ok": False, "errorCode": exc.error_code, "error": str(exc)})
                        return
                    try:
                        task = server_owner.hub.submit_task(
                            action,
                            payload,
                            timeout_ms=timeout_ms,
                            client_id=client_id,
                            source=req_source,
                            caller=req_caller,
                            task_name=req_task_name,
                        )
                    except BridgeError as exc:
                        self._send_json(
                            exc.status_code,
                            {"ok": False, "errorCode": exc.error_code, "error": str(exc)},
                        )
                        return

                    if wait_seconds > 0:
                        done = server_owner.hub.get_task(task.task_id, wait_seconds=wait_seconds)
                        assert done is not None
                        self._send_json(200, done.to_status_dict())
                    else:
                        self._send_json(202, task.to_status_dict())
                    return

                self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "未知接口"})

            def do_PATCH(self) -> None:
                if not self._check_host() or not self._check_origin(allow_extension=True):
                    return
                path = urlsplit(self.path).path
                if path.startswith("/bridge/element-groups/"):
                    if not self._authorized_control(require_csrf=True): return
                    gid = unquote(path[len("/bridge/element-groups/") :].strip("/"))
                    body = self._read_json_body()
                    if body is None: return
                    try: grp = server_owner.store.rename_element_group(gid, str(body.get("name") or ""))
                    except KeyError:
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "分组不存在"}); return
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": str(exc)}); return
                    self._send_json(200, {"ok": True, "group": grp, "groups": server_owner.store.list_element_groups()}); return
                self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "未知接口"})

            def do_DELETE(self) -> None:
                if not self._check_host():
                    return
                if not self._check_origin(allow_extension=True):
                    return
                parsed = urlsplit(self.path)
                path = parsed.path

                if path == "/bridge/studio/session":
                    sid = self._parse_cookies().get("bb_studio_session", "")
                    if not self._authorized_control(require_csrf=True):
                        return
                    if sid:
                        server_owner.studio_sessions.revoke(sid)
                    self._send_json(
                        200,
                        {"ok": True},
                        extra_headers=[
                            ("Set-Cookie", "bb_studio_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
                        ],
                    )
                    return

                if path.startswith("/bridge/paired-clients/"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    dev_id = unquote(path[len("/bridge/paired-clients/") :].strip("/"))
                    revoked = server_owner.paired_devices.revoke_device(dev_id)
                    disconnected = server_owner.hub.disconnect_paired_device(dev_id) if revoked else 0
                    self._send_json(200, {"ok": True, "revoked": revoked, "disconnected": disconnected})
                    return

                if path.startswith("/bridge/rules/"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    rule_id = unquote(path[len("/bridge/rules/") :].strip("/"))
                    deleted = server_owner.store.delete_rule(rule_id)
                    self._send_json(200, {"ok": True, "deleted": deleted})
                    return

                if path.startswith("/bridge/elements/"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    el_id = unquote(path[len("/bridge/elements/") :].strip("/"))
                    deleted = server_owner.store.delete_element(el_id)
                    self._send_json(200, {"ok": True, "deleted": deleted})
                    return

                if path.startswith("/bridge/element-groups/"):
                    if not self._authorized_control(require_csrf=True):
                        return
                    gid = unquote(path[len("/bridge/element-groups/") :].strip("/"))
                    try:
                        result = server_owner.store.delete_element_group(gid)
                    except ValueError as exc:
                        self._send_json(400, {"ok": False, "errorCode": "BAD_REQUEST", "error": str(exc)}); return
                    if not result.get("deleted"):
                        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "分组不存在"}); return
                    self._send_json(200, {"ok": True, **result, "groups": server_owner.store.list_element_groups()}); return

                if path == "/bridge/runs":
                    if not self._authorized_control(require_csrf=True):
                        return
                    server_owner.store.clear_runs()
                    self._send_json(200, {"ok": True})
                    return

                self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "error": "未知接口"})

        return Handler

    def start(self) -> "BridgeServer":
        if self._httpd is not None:
            return self

        class _BridgeHTTPServer(ThreadingHTTPServer):
            allow_reuse_address = os.name != "nt"

            def server_bind(self) -> None:
                if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                    try:
                        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                    except OSError:
                        pass
                super().server_bind()

        httpd = _BridgeHTTPServer((self.host, self.port), self._make_handler())
        httpd.daemon_threads = True
        self._httpd = httpd
        self._thread = threading.Thread(target=httpd.serve_forever, name="browser-bridge-server", daemon=True)
        self._thread.start()
        self._sweep_stop.clear()
        self._sweep_thread = threading.Thread(target=self._sweep_loop, name="browser-bridge-watchdog", daemon=True)
        self._sweep_thread.start()
        return self

    def _sweep_loop(self) -> None:
        while not self._sweep_stop.wait(1.0):
            self.hub.sweep_tasks()

    def stop(self) -> None:
        self._sweep_stop.set()
        if self._sweep_thread is not None:
            self._sweep_thread.join(timeout=3)
            self._sweep_thread = None
        if self._httpd is None:
            return
        self._httpd.shutdown()
        self._httpd.server_close()
        self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None

    def serve_forever(self) -> None:
        self.start()
        try:
            while self._thread and self._thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            self.stop()

    def __enter__(self) -> "BridgeServer":
        return self.start()

    def __exit__(self, *args: Any) -> None:
        self.stop()


class BridgeClient:
    """调用方客户端 SDK：连接已运行的常驻 BridgeServer（绕过系统代理直连回环地址）。"""

    def __init__(
        self,
        *,
        base_url: str = f"http://{DEFAULT_HOST}:{DEFAULT_PORT}",
        api_token: str = "",
        default_timeout_ms: Optional[int] = None,
    ):
        raw_base = (base_url or "").strip().rstrip("/")
        parsed = urlsplit(raw_base)
        if (
            parsed.scheme != "http"
            or parsed.username is not None
            or parsed.password is not None
            or "@" in parsed.netloc
            or not is_loopback_host(parsed.netloc)
        ):
            raise ValueError("BridgeClient 仅允许连接本机回环 http://127.0.0.1 或 http://localhost")
        self.base_url = raw_base
        self.api_token = api_token
        self.default_timeout_ms = _normalize_task_timeout(default_timeout_ms)
        self._opener = build_opener(ProxyHandler({}))

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        *,
        timeout: float = 30.0,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        headers = {"Authorization": f"Bearer {self.api_token}"}
        if data is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                err = json.loads(raw)
            except ValueError:
                err = {}
            raise BridgeError(
                str(err.get("error") or f"HTTP {exc.code}"),
                error_code=str(err.get("errorCode") or f"HTTP_{exc.code}"),
                status_code=exc.code,
            ) from None
        except URLError as exc:
            raise BridgeError(
                f"无法连接本地桥接服务（{self.base_url}）：{exc.reason}",
                error_code="SERVER_UNAVAILABLE",
                status_code=503,
            ) from None

    def health(self) -> Dict[str, Any]:
        return self._request("GET", "/bridge/health", timeout=5.0)

    def clients(self) -> List[Dict[str, Any]]:
        return list(self._request("GET", "/bridge/clients", timeout=5.0).get("clients") or [])

    def submit(
        self,
        action: str,
        payload: Dict[str, Any],
        *,
        timeout_ms: Optional[int] = None,
        client_id: Optional[str] = None,
        wait: bool = True,
    ) -> Dict[str, Any]:
        actual_timeout = _normalize_task_timeout(self.default_timeout_ms if timeout_ms is None else timeout_ms)
        wait_seconds = min(30.0, actual_timeout / 1000.0 + 2.0) if wait and actual_timeout else (30.0 if wait else 0.0)
        result = self._request(
            "POST",
            "/bridge/tasks",
            {
                "action": action,
                "payload": payload,
                "timeoutMs": actual_timeout,
                "clientId": client_id,
                "waitSeconds": wait_seconds,
            },
            timeout=max(10.0, wait_seconds + 5.0),
        )
        if wait and result.get("taskId") and not result.get("terminal") and result.get("status") != "completed":
            # 若任务刚好超时进入 cancelling，等待浏览器确认取消并拿到最终终态
            grace_deadline = time.monotonic() + actual_timeout / 1000.0 + 20.0 if actual_timeout else float("inf")
            while time.monotonic() < grace_deadline and not result.get("terminal") and result.get("status") != "completed":
                result = self.get_task(str(result["taskId"]), wait_seconds=1.0)
        if wait and (result.get("terminal") or result.get("status") == "completed") and not result.get("ok"):
            raise BridgeError(
                str(result.get("error") or "浏览器任务执行失败"),
                error_code=str(result.get("errorCode") or "EXECUTION_ERROR"),
                status_code=500,
            )
        if wait and not result.get("terminal") and result.get("status") != "completed":
            raise BridgeError(
                f"任务尚未进入终态（当前状态: {result.get('state') or result.get('status')}）",
                error_code="TIMEOUT",
                status_code=504,
            )
        return result

    def get_task(self, task_id: str, *, wait_seconds: float = 0.0) -> Dict[str, Any]:
        return self._request(
            "GET",
            f"/bridge/tasks/{quote(task_id, safe='')}?wait={wait_seconds}",
            timeout=max(10.0, wait_seconds + 5.0),
        )

    def cancel_task(self, task_id: str, *, wait_confirm: bool = False, wait_seconds: float = 5.0) -> Dict[str, Any]:
        resp = self._request(
            "POST",
            f"/bridge/tasks/{quote(task_id, safe='')}/cancel",
            {},
            timeout=5.0,
        )
        if wait_confirm and resp.get("task") and not resp["task"].get("terminal"):
            deadline = time.monotonic() + max(0.2, float(wait_seconds))
            while time.monotonic() < deadline:
                rem = max(0.1, deadline - time.monotonic())
                cur = self.get_task(task_id, wait_seconds=min(1.0, rem))
                resp["task"] = cur
                if cur.get("terminal"):
                    break
        return resp

    def ping(self, *, client_id: Optional[str] = None, timeout_ms: int = 10000) -> Dict[str, Any]:
        return self.submit("page.ping", {}, timeout_ms=timeout_ms, client_id=client_id, wait=True)

    def extract(
        self,
        url: str,
        fields: List[Dict[str, Any]],
        *,
        wait_for_selector: str = "",
        wait_ms: int = 1200,
        silent_mode: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        client_id: Optional[str] = None,
        retries: int = 0,
        retry_delay: float = 1.0,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "url": url,
            "fields": fields,
            "waitForSelector": wait_for_selector,
            "waitMs": int(wait_ms),
        }
        if silent_mode:
            payload["silentMode"] = silent_mode
        attempts = max(0, int(retries or 0)) + 1
        last_exc: Optional[BridgeError] = None
        for attempt in range(attempts):
            try:
                return self.submit("page.extract", payload, timeout_ms=timeout_ms, client_id=client_id, wait=True)
            except BridgeError as exc:
                last_exc = exc
                if attempt + 1 >= attempts or exc.error_code not in {"TIMEOUT", "CLIENT_DISCONNECTED", "EXECUTION_ERROR"}:
                    raise
                time.sleep(max(0.1, float(retry_delay)))
        assert last_exc is not None
        raise last_exc

    def replay(
        self,
        url: str,
        steps: List[Dict[str, Any]],
        *,
        wait_ms: int = 1000,
        silent_mode: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        client_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "url": url,
            "steps": steps,
            "waitMs": int(wait_ms),
        }
        if silent_mode:
            payload["silentMode"] = silent_mode
        return self.submit("page.replay", payload, timeout_ms=timeout_ms, client_id=client_id, wait=True)

    def registry(self) -> Dict[str, Any]:
        return self._request("GET", "/bridge/registry", timeout=5.0)

    def list_rules(self) -> List[Dict[str, Any]]:
        return list(self._request("GET", "/bridge/rules", timeout=5.0).get("rules") or [])

    def save_rule(self, rule: Dict[str, Any]) -> Dict[str, Any]:
        return dict(self._request("POST", "/bridge/rules", rule, timeout=10.0).get("rule") or {})

    def publish_rule_version(self, rule_id: str, *, message: str = "") -> Dict[str, Any]:
        return self._request("POST", f"/bridge/rules/{quote(rule_id, safe='')}/versions",
                             {"message": message}, timeout=10.0)

    def delete_rule(self, rule_id: str) -> bool:
        return bool(self._request("DELETE", f"/bridge/rules/{quote(rule_id, safe='')}", timeout=5.0).get("deleted"))

    def run_rule(
        self,
        rule_id_or_name: str,
        *,
        url: Optional[str] = None,
        params: Optional[Dict[str, Any]] = None,
        attach_existing: Optional[bool] = None,
        silent_mode: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        client_id: Optional[str] = None,
        version: Optional[int] = None,
        commit_id: Optional[str] = None,
        wait: bool = True,
    ) -> Dict[str, Any]:
        actual_timeout = _normalize_task_timeout(self.default_timeout_ms if timeout_ms is None else timeout_ms)
        wait_seconds = min(30.0, actual_timeout / 1000.0 + 2.0) if wait and actual_timeout else (30.0 if wait else 0.0)
        body: Dict[str, Any] = {
            "timeoutMs": actual_timeout,
            "waitSeconds": wait_seconds,
        }
        if url:
            body["url"] = url
        if params:
            body["params"] = params
        if attach_existing is not None:
            body["attachExisting"] = bool(attach_existing)
        if silent_mode:
            body["silentMode"] = silent_mode
        if client_id:
            body["clientId"] = client_id
        if version is not None:
            body["version"] = int(version)
        if commit_id:
            body["commitId"] = str(commit_id).strip()
        result = self._request(
            "POST",
            f"/bridge/rules/{quote(rule_id_or_name, safe='')}/run",
            body,
            timeout=max(10.0, wait_seconds + 5.0),
        )
        if wait and result.get("taskId") and not result.get("terminal") and result.get("status") != "completed":
            grace_deadline = time.monotonic() + actual_timeout / 1000.0 + 20.0 if actual_timeout else float("inf")
            while time.monotonic() < grace_deadline and not result.get("terminal") and result.get("status") != "completed":
                result = self.get_task(str(result["taskId"]), wait_seconds=1.0)
        if wait and (result.get("terminal") or result.get("status") == "completed") and not result.get("ok"):
            raise BridgeError(
                str(result.get("error") or "规则执行失败"),
                error_code=str(result.get("errorCode") or "EXECUTION_ERROR"),
                status_code=500,
            )
        return result

    def list_runs(self) -> List[Dict[str, Any]]:
        return list(self._request("GET", "/bridge/runs", timeout=5.0).get("runs") or [])

    def list_elements(self) -> List[Dict[str, Any]]:
        return list(self._request("GET", "/bridge/elements", timeout=5.0).get("elements") or [])

    def save_element(self, element: Dict[str, Any]) -> Dict[str, Any]:
        return dict(self._request("POST", "/bridge/elements", element, timeout=10.0).get("element") or {})

    def delete_element(self, element_id: str) -> bool:
        return bool(self._request("DELETE", f"/bridge/elements/{quote(element_id, safe='')}", timeout=5.0).get("deleted"))

    def pick_element(
        self,
        *,
        url: str = "",
        prompt: str = "",
        timeout_ms: int = 120000,
        client_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self.submit(
            "page.pick_element",
            {"url": url, "prompt": prompt},
            timeout_ms=timeout_ms,
            client_id=client_id,
            wait=True,
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="Browser Bridge 常驻本地桥接服务")
    parser.add_argument("--host", default=os.environ.get("BRIDGE_HOST", DEFAULT_HOST))
    parser.add_argument("--port", type=int, default=int(os.environ.get("BRIDGE_PORT", DEFAULT_PORT)))
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("BRIDGE_DATA_DIR", ""),
        help="数据存储目录（默认 ./data）",
    )
    parser.add_argument(
        "--extension-token",
        default=os.environ.get("BRIDGE_EXTENSION_TOKEN", ""),
        help="浏览器插件连接使用的 Token（留空则首次启动自动随机生成并保存至 data/tokens.json）",
    )
    parser.add_argument(
        "--api-token",
        default=os.environ.get("BRIDGE_API_TOKEN", ""),
        help="业务程序与工作台使用的 Token（必须与 Extension Token 不同；留空则自动生成）",
    )
    parser.add_argument(
        "--print-tokens",
        action="store_true",
        help="在启动终端打印完整 Token（默认仅首次生成时提示凭据文件路径，避免日志泄露）",
    )
    args = parser.parse_args()

    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR
    ext_token = str(args.extension_token or "").strip()
    api_token = str(args.api_token or "").strip()
    created_now = False
    token_file: Optional[Path] = None
    if ext_token and api_token:
        token_source = "cli_or_env"
    elif not ext_token and not api_token:
        ext_token, api_token, created_now, token_file = load_or_create_tokens(data_dir)
        token_source = "generated_file"
    else:
        # 仅显式提供其中之一时，另一项也自动随机生成，强制双 Token 隔离
        gen_ext, gen_api, created_now, token_file = load_or_create_tokens(data_dir)
        if not ext_token:
            ext_token = gen_ext
        if not api_token:
            api_token = gen_api
        token_source = "mixed_generated"

    server = BridgeServer(
        host=args.host,
        port=args.port,
        extension_token=ext_token,
        api_token=api_token,
        data_dir=data_dir,
        token_source=token_source,
    )
    print("=" * 60, flush=True)
    print(" Browser Bridge Server started", flush=True)
    print(f" Web Console    : http://{args.host}:{args.port}/", flush=True)
    print(f" Token Source   : {token_source}", flush=True)
    if token_file is not None:
        print(f" Tokens File    : {token_file}", flush=True)
        if created_now:
            print(" [首次启动] 已自动生成随机双 Token 并保存至上方 tokens.json。", flush=True)
            print("           请将 extensionToken 填入插件弹窗，将 apiToken 填入工作台配置。", flush=True)
    if args.print_tokens:
        print(f" Extension Token: {ext_token}", flush=True)
        print(f" API Token      : {api_token}", flush=True)
    else:
        print(" Credentials    : (已隐藏，避免日志泄露；查看 tokens.json 或加 --print-tokens)", flush=True)
    print(f" Rules Storage  : {server.store.rules_path}", flush=True)
    print(" Press Ctrl+C to stop", flush=True)
    print("=" * 60, flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
