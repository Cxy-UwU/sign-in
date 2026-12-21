from __future__ import annotations

import asyncio
import os
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles


# ---------------------------------------------------------------------------
# Configuration (via environment variables)
# ---------------------------------------------------------------------------
def _int_env(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


ROOM_TTL_SECONDS = _int_env("ROOM_TTL_SECONDS", 7200)
MAX_ROOMS = _int_env("MAX_ROOMS", 200)
MAX_VIEWERS_PER_ROOM = _int_env("MAX_VIEWERS_PER_ROOM", 100)
MAX_PAYLOAD_LEN = _int_env("MAX_PAYLOAD_LEN", 2048)
CREATE_RATE_LIMIT_PER_MIN = _int_env("CREATE_RATE_LIMIT_PER_MIN", 8)
MAX_WS_PER_IP = _int_env("MAX_WS_PER_IP", 12)
PUSH_RATE_LIMIT_PER_SEC = _int_env("PUSH_RATE_LIMIT_PER_SEC", 5)
SERVE_FRONTEND = os.getenv("SERVE_FRONTEND", "1").strip() not in ("0", "false", "False")

_raw_origins = os.getenv("ALLOWED_ORIGINS", "*").strip()
ALLOWED_ORIGINS: list[str] = (
    ["*"]
    if not _raw_origins or _raw_origins == "*"
    else [o.strip().rstrip("/") for o in _raw_origins.split(",") if o.strip()]
)


def is_origin_allowed(origin: str | None) -> bool:
    if "*" in ALLOWED_ORIGINS:
        return True
    if not origin:
        return False
    return origin.rstrip("/") in ALLOWED_ORIGINS


def get_client_ip(headers: Any, client_host: str | None) -> str:
    cf_ip = headers.get("cf-connecting-ip")
    if cf_ip:
        return cf_ip.strip()
    xff = headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return client_host or "unknown"


# ---------------------------------------------------------------------------
# In-memory Room & Rate-Limit State
# ---------------------------------------------------------------------------
@dataclass
class Room:
    room_id: str
    host_token: str
    created_at: float
    last_active_at: float
    seq: int = 0
    latest_payload: str | None = None
    latest_ts: float | None = None
    host_ws: WebSocket | None = None
    viewers: set[WebSocket] = field(default_factory=set)
    push_timestamps: deque[float] = field(default_factory=deque)

    def touch(self) -> None:
        self.last_active_at = time.time()

    def stats_message(self) -> dict[str, Any]:
        return {
            "type": "stats",
            "viewer_count": len(self.viewers),
            "host_online": self.host_ws is not None,
        }

    def state_message(self, role: str) -> dict[str, Any]:
        return {
            "type": "room_state",
            "room_id": self.room_id,
            "role": role,
            "viewer_count": len(self.viewers),
            "host_online": self.host_ws is not None,
            "seq": self.seq,
            "latest_payload": self.latest_payload,
            "latest_ts": self.latest_ts,
        }


class RoomManager:
    def __init__(self) -> None:
        self.rooms: dict[str, Room] = {}
        self.create_hits: dict[str, deque[float]] = defaultdict(deque)
        self.ws_count_by_ip: dict[str, int] = defaultdict(int)

    def check_create_rate_limit(self, ip: str) -> bool:
        now = time.time()
        hits = self.create_hits[ip]
        while hits and now - hits[0] > 60.0:
            hits.popleft()
        if len(hits) >= CREATE_RATE_LIMIT_PER_MIN:
            return False
        hits.append(now)
        return True

    def create_room(self, ip: str) -> Room:
        if not self.check_create_rate_limit(ip):
            raise HTTPException(status_code=429, detail="创建房间过于频繁，请稍后再试")
        if len(self.rooms) >= MAX_ROOMS:
            self.purge_expired_sync()
            if len(self.rooms) >= MAX_ROOMS:
                raise HTTPException(status_code=503, detail="当前活跃房间已达上限，请稍后再试")

        room_id = self._generate_room_id()
        now = time.time()
        room = Room(
            room_id=room_id,
            host_token=secrets.token_urlsafe(24),
            created_at=now,
            last_active_at=now,
        )
        self.rooms[room_id] = room
        return room

    def _generate_room_id(self) -> str:
        for _ in range(50):
            code = f"{secrets.randbelow(900000) + 100000}"
            if code not in self.rooms:
                return code
        raise HTTPException(status_code=503, detail="无法分配房间码，请稍后再试")

    def get_room(self, room_id: str) -> Room | None:
        room = self.rooms.get(room_id)
        if room is None:
            return None
        if time.time() - room.last_active_at > ROOM_TTL_SECONDS:
            self.rooms.pop(room_id, None)
            return None
        return room

    def purge_expired_sync(self) -> list[Room]:
        now = time.time()
        expired: list[Room] = []
        for rid in list(self.rooms.keys()):
            room = self.rooms[rid]
            if now - room.last_active_at > ROOM_TTL_SECONDS:
                expired.append(self.rooms.pop(rid))
        return expired

    async def purge_expired_async(self) -> None:
        expired = self.purge_expired_sync()
        for room in expired:
            sockets: list[WebSocket] = list(room.viewers)
            if room.host_ws is not None:
                sockets.append(room.host_ws)
            for ws in sockets:
                try:
                    await ws.close(code=4004, reason="Room expired")
                except Exception:
                    pass

    async def broadcast(self, room: Room, message: dict[str, Any], include_host: bool = True) -> None:
        targets: list[WebSocket] = list(room.viewers)
        if include_host and room.host_ws is not None:
            targets.append(room.host_ws)
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            room.viewers.discard(ws)
            if room.host_ws is ws:
                room.host_ws = None


manager = RoomManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    stop_event = asyncio.Event()

    async def _cleanup_loop() -> None:
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=60.0)
            except asyncio.TimeoutError:
                await manager.purge_expired_async()

    task = asyncio.create_task(_cleanup_loop())
    try:
        yield
    finally:
        stop_event.set()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="Dynamic QR Relay", docs_url=None, redoc_url=None, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
)


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------
@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {"status": "ok", "rooms": len(manager.rooms)}


@app.post("/api/rooms")
async def create_room(request: Request) -> dict[str, Any]:
    origin = request.headers.get("origin")
    if origin and not is_origin_allowed(origin):
        raise HTTPException(status_code=403, detail="Origin not allowed")
    ip = get_client_ip(request.headers, request.client.host if request.client else None)
    room = manager.create_room(ip)
    return {
        "room_id": room.room_id,
        "host_token": room.host_token,
        "expires_in": ROOM_TTL_SECONDS,
    }


@app.get("/api/rooms/{room_id}")
async def get_room_info(room_id: str) -> dict[str, Any]:
    room = manager.get_room(room_id.strip())
    if room is None:
        raise HTTPException(status_code=404, detail="房间不存在或已过期")
    return {
        "exists": True,
        "room_id": room.room_id,
        "viewer_count": len(room.viewers),
        "host_online": room.host_ws is not None,
        "seq": room.seq,
        "latest_ts": room.latest_ts,
    }


# ---------------------------------------------------------------------------
# WebSocket Endpoint
# ---------------------------------------------------------------------------
@app.websocket("/ws/{room_id}")
async def room_websocket(
    websocket: WebSocket,
    room_id: str,
    role: str = Query(default="viewer"),
    token: str = Query(default=""),
) -> None:
    origin = websocket.headers.get("origin")
    if not is_origin_allowed(origin):
        await websocket.close(code=1008, reason="Origin not allowed")
        return

    room = manager.get_room(room_id.strip())
    if room is None:
        await websocket.accept()
        await websocket.send_json({"type": "error", "code": "room_not_found", "message": "房间不存在或已过期"})
        await websocket.close(code=4004, reason="Room not found")
        return

    if role not in ("host", "viewer"):
        await websocket.close(code=1008, reason="Invalid role")
        return

    if role == "host" and not secrets.compare_digest(token, room.host_token):
        await websocket.accept()
        await websocket.send_json({"type": "error", "code": "unauthorized", "message": "房主凭证无效"})
        await websocket.close(code=4003, reason="Invalid host token")
        return

    ip = get_client_ip(websocket.headers, websocket.client.host if websocket.client else None)
    if manager.ws_count_by_ip[ip] >= MAX_WS_PER_IP:
        await websocket.close(code=1008, reason="Too many connections from IP")
        return

    if role == "viewer" and len(room.viewers) >= MAX_VIEWERS_PER_ROOM:
        await websocket.accept()
        await websocket.send_json({"type": "error", "code": "room_full", "message": "房间人数已满"})
        await websocket.close(code=4005, reason="Room full")
        return

    await websocket.accept()
    manager.ws_count_by_ip[ip] += 1
    room.touch()

    try:
        if role == "host":
            old_host = room.host_ws
            room.host_ws = websocket
            if old_host is not None and old_host is not websocket:
                try:
                    await old_host.close(code=4001, reason="Replaced by new host connection")
                except Exception:
                    pass
        else:
            room.viewers.add(websocket)

        await websocket.send_json(room.state_message(role))
        await manager.broadcast(room, room.stats_message(), include_host=True)

        while True:
            data = await websocket.receive_json()
            if not isinstance(data, dict):
                continue
            msg_type = data.get("type")

            if msg_type == "ping":
                room.touch()
                await websocket.send_json({"type": "pong", "ts": time.time()})
                continue

            if msg_type == "push":
                if role != "host":
                    await websocket.send_json(
                        {"type": "error", "code": "forbidden", "message": "仅房主可推送二维码"}
                    )
                    continue

                payload = data.get("payload")
                force = bool(data.get("force", False))
                if not isinstance(payload, str):
                    continue
                payload = payload.strip()
                if not payload or len(payload) > MAX_PAYLOAD_LEN:
                    await websocket.send_json(
                        {"type": "error", "code": "invalid_payload", "message": "二维码内容为空或过长"}
                    )
                    continue

                now = time.time()
                while room.push_timestamps and now - room.push_timestamps[0] > 1.0:
                    room.push_timestamps.popleft()
                if len(room.push_timestamps) >= PUSH_RATE_LIMIT_PER_SEC:
                    await websocket.send_json(
                        {"type": "error", "code": "rate_limited", "message": "推送过快，已自动节流"}
                    )
                    continue

                room.touch()
                if not force and payload == room.latest_payload:
                    await websocket.send_json({"type": "push_ack", "seq": room.seq, "deduped": True})
                    continue

                room.push_timestamps.append(now)
                room.seq += 1
                room.latest_payload = payload
                room.latest_ts = now

                update_msg = {
                    "type": "qr_update",
                    "seq": room.seq,
                    "payload": payload,
                    "ts": now,
                }
                await manager.broadcast(room, update_msg, include_host=True)
                await websocket.send_json({"type": "push_ack", "seq": room.seq, "deduped": False})

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        manager.ws_count_by_ip[ip] = max(0, manager.ws_count_by_ip[ip] - 1)
        if manager.ws_count_by_ip[ip] == 0:
            manager.ws_count_by_ip.pop(ip, None)

        if role == "host":
            if room.host_ws is websocket:
                room.host_ws = None
        else:
            room.viewers.discard(websocket)

        if room.room_id in manager.rooms:
            await manager.broadcast(room, room.stats_message(), include_host=True)


# ---------------------------------------------------------------------------
# Optional static frontend mount for local single-command testing
# ---------------------------------------------------------------------------
_docs_dir = Path(__file__).resolve().parent.parent / "docs"
if SERVE_FRONTEND and _docs_dir.is_dir():
    app.mount("/", StaticFiles(directory=str(_docs_dir), html=True), name="frontend")
