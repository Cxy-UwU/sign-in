from fastapi.testclient import TestClient

from app import app, manager


def setup_function() -> None:
    manager.rooms.clear()
    manager.create_hits.clear()
    manager.ws_count_by_ip.clear()


def test_health_and_room_lifecycle() -> None:
    client = TestClient(app)

    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    create = client.post("/api/rooms")
    assert create.status_code == 200
    body = create.json()
    room_id = body["room_id"]
    host_token = body["host_token"]
    assert len(room_id) == 6 and room_id.isdigit()
    assert len(host_token) >= 20

    info = client.get(f"/api/rooms/{room_id}")
    assert info.status_code == 200
    assert info.json()["exists"] is True

    missing = client.get("/api/rooms/000000")
    assert missing.status_code == 404


def test_host_push_and_viewer_receive_and_dedup() -> None:
    client = TestClient(app)
    created = client.post("/api/rooms").json()
    room_id = created["room_id"]
    host_token = created["host_token"]

    with client.websocket_connect(f"/ws/{room_id}?role=host&token={host_token}") as host_ws:
        host_state = host_ws.receive_json()
        assert host_state["type"] == "room_state"
        assert host_state["role"] == "host"
        _host_stats = host_ws.receive_json()

        with client.websocket_connect(f"/ws/{room_id}?role=viewer") as viewer_ws:
            viewer_state = viewer_ws.receive_json()
            assert viewer_state["type"] == "room_state"
            assert viewer_state["viewer_count"] == 1
            assert viewer_state["host_online"] is True
            _viewer_stats = viewer_ws.receive_json()
            host_join_stats = host_ws.receive_json()
            assert host_join_stats["viewer_count"] == 1

            # Viewer cannot push
            viewer_ws.send_json({"type": "push", "payload": "https://evil.example/a"})
            err = viewer_ws.receive_json()
            assert err["type"] == "error"
            assert err["code"] == "forbidden"

            # Host pushes a QR URL
            host_ws.send_json({"type": "push", "payload": "https://signin.example/1"})
            v_update = viewer_ws.receive_json()
            h_update = host_ws.receive_json()
            h_ack = host_ws.receive_json()
            assert v_update["type"] == "qr_update"
            assert v_update["seq"] == 1
            assert v_update["payload"] == "https://signin.example/1"
            assert h_update["seq"] == 1
            assert h_ack == {"type": "push_ack", "seq": 1, "deduped": False}

            # Duplicate push is deduplicated
            host_ws.send_json({"type": "push", "payload": "https://signin.example/1"})
            dedup_ack = host_ws.receive_json()
            assert dedup_ack == {"type": "push_ack", "seq": 1, "deduped": True}

            # Forced resend increments seq and broadcasts
            host_ws.send_json({"type": "push", "payload": "https://signin.example/1", "force": True})
            v_update2 = viewer_ws.receive_json()
            _h_update2 = host_ws.receive_json()
            h_ack2 = host_ws.receive_json()
            assert v_update2["seq"] == 2
            assert h_ack2 == {"type": "push_ack", "seq": 2, "deduped": False}


def test_invalid_host_token_rejected() -> None:
    client = TestClient(app)
    created = client.post("/api/rooms").json()
    room_id = created["room_id"]

    with client.websocket_connect(f"/ws/{room_id}?role=host&token=wrong") as ws:
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "unauthorized"
