"""The Signer against a fake mishmar binary: a script that serves the local API the way the real signer does."""

import hashlib
import io
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import textwrap
import time
from datetime import datetime, timedelta, timezone

import pytest

from mishmar import (
    DeadlineTooShort,
    EngineError,
    Signer,
    download_binary,
    find_binary,
)

FAKE = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    # A stand-in for `mishmar signer run --local ADDR`: serves the local API.
    import json, os, socketserver, sys, time
    from datetime import datetime, timedelta, timezone
    from http.server import BaseHTTPRequestHandler, HTTPServer

    args = sys.argv[1:]
    addr = args[args.index("--local") + 1]
    config = args[args.index("--config") + 1] if "--config" in args else ""
    token = os.environ.get("MISHMAR_LOCAL_TOKEN", "")
    if os.environ.get("FAKE_EXIT"):
        sys.stderr.write("fake signer: refusing to start\\n")
        sys.exit(3)
    if "--exit-on-stdin-close" in args:
        import threading
        def watch():
            try:
                while sys.stdin.buffer.read(65536):
                    pass
            except Exception:
                pass
            os._exit(0)
        threading.Thread(target=watch, daemon=True).start()

    class H(BaseHTTPRequestHandler):
        held, reads, soon = 0, 0, None
        def log_message(self, *a):
            pass
        def _send(self, status, body):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(data)
        def _ok_auth(self):
            if not addr.startswith("unix:") and self.headers.get("Authorization") != "Bearer " + token:
                self._send(401, {"code": "unauthorized", "message": "token"})
                return False
            return True
        def do_GET(self):
            if not self._ok_auth():
                return
            path = self.path.split("?")[0]
            if path == "/health":
                self._send(200, {"agentId": "agt_1", "keyId": "key_1", "engine": "http://e/v1", "venueKeys": ["vk_1"], "config": config, "args": args, "apiKey": os.environ.get("MISHMAR_API_KEY", "")})
            elif path == "/positions":
                self._send(200, [{"symbol": "BTC", "size": "0.001"}])
            elif path == "/held":
                self._send(200, {"proposals": H.held})
            elif path == "/decisions/dec_soon":
                # Waits for a person, and its deadline is 0.6 s after the
                # first read of it.
                H.reads += 1
                if H.soon is None:
                    H.soon = datetime.now(timezone.utc) + timedelta(seconds=0.6)
                self._send(200, {"id": "dec_soon", "verdict": "require_approval", "reads": H.reads,
                                 "proposal": {"kind": "order", "expiresAt": H.soon.isoformat()}})
            elif path == "/decisions/dec_bad":
                self._send(422, {"code": "validation", "message": "no such decision"})
            elif path.startswith("/decisions/"):
                self._send(200, {"id": path.rsplit("/", 1)[1], "verdict": "allow", "query": self.path})
            elif path == "/decisions":
                self._send(200, {"items": [], "query": self.path})
            elif path == "/me" or path.startswith("/connected-accounts"):
                self._send(200, {"read": self.path})
            else:
                self._send(404, {"code": "not_found", "message": path})
        def do_POST(self):
            if not self._ok_auth():
                return
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n) or b"{}")
            if self.path == "/propose" and body.get("symbol") == "HELD":
                # An order a rule sent to a person, as the engine records it:
                # the deadline counted from the proposal's own time, and the
                # one-step message unless the intent asked for the channel.
                H.held += 1
                at = datetime(2026, 11, 24, 9, 0, 0, tzinfo=timezone.utc)
                end = at + timedelta(seconds=body["validForSeconds"])
                d = {"id": "dec_held", "verdict": "require_approval", "approvalId": "apr_1",
                     "proposal": {"kind": "order", "expiresAt": end.isoformat().replace("+00:00", "Z")},
                     "submission": {"proposedAt": "2026-11-24T09:00:00Z"}}
                if not body.get("channel"):
                    d["submission"]["venueMessage"] = {"venueKeyId": "vk_1"}
                self._send(200, d)
            elif self.path == "/propose":
                self._send(200, {"id": "dec_1", "verdict": "allow", "intent": body})
            else:
                self._send(404, {"code": "not_found", "message": self.path})

    sys.stderr.write("fake signer: local API listening on " + addr + "\\n")
    sys.stderr.flush()
    if addr.startswith("unix:"):
        class Srv(socketserver.UnixStreamServer):
            def server_bind(self):
                socketserver.UnixStreamServer.server_bind(self)
        srv = Srv(addr[len("unix:"):], H)
    else:
        host, _, port = addr.rpartition(":")
        srv = HTTPServer((host, int(port)), H)
    srv.serve_forever()
    """
)


@pytest.fixture
def fake_binary(tmp_path):
    path = tmp_path / "mishmar"
    path.write_text(FAKE)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


def test_signer_runs_the_binary_and_proposes_through_it(fake_binary, tmp_path):
    config = tmp_path / "agent.json"
    config.write_text("{}")
    with Signer(str(config), binary=fake_binary, start_timeout=10) as s:
        assert s.process is not None and s.process.poll() is None
        assert s.address.startswith("unix:")
        h = s.health()
        assert h["agentId"] == "agt_1" and h["config"] == str(config)
        d = s.order("ta_1", "BTC", "buy", "0.001", price="79500", valid_for=30)
        assert d["verdict"] == "allow"
        assert d["intent"] == {
            "connectedAccountId": "ta_1",
            "symbol": "BTC",
            "side": "buy",
            "size": "0.001",
            "orderType": "limit",
            "reduceOnly": False,
            "validForSeconds": 30,
            "channel": False,
            "price": "79500",
        }
        c = s.cancel("ta_1", "BTC", "msh-1-abc")
        assert (
            c["intent"]["kind"] == "cancel"
            and c["intent"]["targetClientOrderId"] == "msh-1-abc"
        )
        # Without valid_for an order's deadline is 300 seconds and a cancel's 60.
        assert c["intent"]["validForSeconds"] == 60
        d = s.order("ta_1", "BTC", "buy", "0.001", price="79500")
        assert d["intent"]["validForSeconds"] == 300
        d = s.order("ta_1", "BTC", "buy", "0.001", price="79500", valid_for=900)
        assert d["intent"]["validForSeconds"] == 900
        assert s.positions() == [{"symbol": "BTC", "size": "0.001"}]
        assert s.decision("dec_7")["id"] == "dec_7"
        assert (
            "connectedAccountId=ta_1"
            in s.decisions(connected_account_id="ta_1", limit=5)["query"]
        )
        with pytest.raises(EngineError) as err:
            s.decision("dec_bad")
        assert err.value.status == 422 and err.value.code == "validation"
        # wait() returns at once for a decision that is not parked.
        assert s.wait("dec_7", timeout=1)["id"] == "dec_7"
        process = s.process
    assert process.poll() is not None, "the child was stopped"
    assert s.process is None and s.address is None


def test_signer_reads_connected_account_data_through_the_child(fake_binary):
    since = datetime(2026, 11, 1, 2, 0, tzinfo=timezone(timedelta(hours=2)))
    with Signer(binary=fake_binary, start_timeout=10) as s:
        assert s.me()["read"] == "/me"
        assert s.connected_accounts()["read"] == "/connected-accounts"
        assert s.account_balances("ta_1")["read"] == "/connected-accounts/ta_1/balances"
        assert (
            s.account_positions("ta_1", at="2026-11-01")["read"]
            == "/connected-accounts/ta_1/positions?at=2026-11-01"
        )
        assert (
            s.account_transactions("ta_1", since=since, kind="trade", limit=5)["read"]
            == "/connected-accounts/ta_1/transactions?from=2026-11-01T00%3A00%3A00Z&kind=trade&limit=5"
        )
        assert (
            s.account_equity("ta_1", resolution="day")["read"]
            == "/connected-accounts/ta_1/equity?resolution=day"
        )


def test_signer_over_localhost_with_a_token(fake_binary):
    s = Signer(binary=fake_binary, address="127.0.0.1:0")
    # The fake binds the port the SDK chose.
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        s.address = f"127.0.0.1:{sock.getsockname()[1]}"
    with s:
        assert s.token and len(s.token) > 20
        assert s.health()["agentId"] == "agt_1"
        # Without the token the child refuses.
        s.token, saved = "wrong", s.token
        with pytest.raises(EngineError) as err:
            s.health()
        assert err.value.status == 401
        s.token = saved


def test_signer_reports_a_child_that_exits(fake_binary, monkeypatch):
    monkeypatch.setenv("FAKE_EXIT", "1")
    with pytest.raises(RuntimeError) as err:
        Signer(binary=fake_binary).start()
    assert "status 3" in str(err.value) and "refusing to start" in str(err.value)


def test_order_fails_at_once_when_it_can_never_be_approved_in_time(
    fake_binary, tmp_path
):
    config = tmp_path / "agent.json"
    config.write_text("{}")
    with Signer(str(config), binary=fake_binary, start_timeout=10) as s:
        # Sent in one step, needs approval, 60 seconds: it will not be sent.
        with pytest.raises(DeadlineTooShort) as err:
            s.order("ta_1", "HELD", "buy", "0.001", price="79500", valid_for=60)
        assert str(err.value) == (
            "This order needs approval, and its deadline (60 s) is too short: an "
            "approved order is sent no sooner than 70 seconds after it was proposed, "
            "so this one will not be sent. Propose it again with a deadline of at "
            "least 180 seconds."
        )
        assert err.value.valid_for == 60
        assert err.value.decision["id"] == "dec_held"
        assert err.value.decision["approvalId"] == "apr_1"
        # Nothing was proposed a second time on its account.
        assert s._request("GET", "/held") == {"proposals": 1}
        with pytest.raises(DeadlineTooShort) as err:
            s.order("ta_1", "HELD", "buy", "0.001", price="79500", valid_for=69)
        assert err.value.valid_for == 69
        # Seventy seconds or more leaves room for an approval: the decision
        # comes back as it is, and so does the default's.
        for valid_for in (70, 179, 300):
            d = s.order(
                "ta_1", "HELD", "buy", "0.001", price="79500", valid_for=valid_for
            )
            assert d["verdict"] == "require_approval"
        assert s.order("ta_1", "HELD", "buy", "0.001", price="1")["id"] == "dec_held"
        # Signed through the channel, an order is not held: no error.
        d = s.order(
            "ta_1", "HELD", "buy", "0.001", price="79500", valid_for=60, channel=True
        )
        assert (
            d["verdict"] == "require_approval" and "venueMessage" not in d["submission"]
        )
        # propose() hands the decision back whatever it says.
        d = s.propose(
            {
                "connectedAccountId": "ta_1",
                "symbol": "HELD",
                "side": "buy",
                "size": "0.001",
                "price": "79500",
                "validForSeconds": 60,
            }
        )
        assert d["id"] == "dec_held"
        assert s._request("GET", "/held") == {"proposals": 8}


def test_wait_without_a_timeout_ends_at_the_orders_deadline(fake_binary, tmp_path):
    config = tmp_path / "agent.json"
    config.write_text("{}")
    with Signer(str(config), binary=fake_binary, start_timeout=10) as s:
        started = time.monotonic()
        d = s.wait("dec_soon", interval=0.05)
        took = time.monotonic() - started
        # The deadline is 0.6 s after the first read: it was polled until
        # then, not once and not for a minute.
        assert d["verdict"] == "require_approval" and d["reads"] >= 5
        assert 0.5 <= took < 5
        # A timeout that is given is used as given, whatever the deadline.
        started = time.monotonic()
        s.wait("dec_soon", timeout=0, interval=0.05)
        assert time.monotonic() - started < 0.5


def test_find_binary_order(fake_binary, tmp_path, monkeypatch):
    monkeypatch.delenv("MISHMAR_BIN", raising=False)
    monkeypatch.setenv("PATH", str(tmp_path / "nowhere"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    assert find_binary(fake_binary) == fake_binary
    with pytest.raises(FileNotFoundError):
        find_binary()
    monkeypatch.setenv("MISHMAR_BIN", fake_binary)
    assert find_binary() == fake_binary
    monkeypatch.delenv("MISHMAR_BIN")
    home_bin = tmp_path / "home" / ".mishmar" / "bin" / "v0.1.0"
    home_bin.mkdir(parents=True)
    installed = home_bin / "mishmar"
    installed.write_text(FAKE)
    installed.chmod(0o755)
    assert find_binary() == str(installed)


def release_found_among(tmp_path, monkeypatch, *folders):
    """The folder find_binary takes from a HOME of its own holding ``folders``
    under .mishmar/bin, each with an executable mishmar, and no binary in
    MISHMAR_BIN or on the PATH."""
    home_bin = tmp_path / "home" / ".mishmar" / "bin"
    for f in folders:
        (home_bin / f).mkdir(parents=True)
        (home_bin / f / "mishmar").write_text("#!/bin/sh\n")
        (home_bin / f / "mishmar").chmod(0o755)
    monkeypatch.delenv("MISHMAR_BIN", raising=False)
    monkeypatch.setenv("PATH", str(tmp_path / "nowhere"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    return os.path.relpath(os.path.dirname(find_binary()), home_bin)


def test_find_binary_takes_the_newest_release_by_number(tmp_path, monkeypatch):
    assert release_found_among(tmp_path, monkeypatch, "v0.5.9", "v0.5.10") == "v0.5.10"


def test_unchanged_find_binary_takes_a_newer_minor_over_a_higher_patch(
    tmp_path, monkeypatch
):
    assert release_found_among(tmp_path, monkeypatch, "v0.5.10", "v0.6.0") == "v0.6.0"


def test_find_binary_takes_a_release_over_its_pre_release(tmp_path, monkeypatch):
    assert (
        release_found_among(tmp_path, monkeypatch, "v0.6.0-rc1", "v0.6.0") == "v0.6.0"
    )


def test_find_binary_takes_a_release_over_a_name_later_by_text(tmp_path, monkeypatch):
    assert release_found_among(tmp_path, monkeypatch, "work", "v0.5.1") == "v0.5.1"


def test_unchanged_with_no_release_find_binary_takes_the_last_name_by_text(
    tmp_path, monkeypatch
):
    folders = ("custom", "latest", "Zed", "build-2")
    assert release_found_among(tmp_path, monkeypatch, *folders) == "latest"


def test_download_binary_checks_the_release_checksum(tmp_path):
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        data = b"#!/bin/sh\necho mishmar\n"
        info = tarfile.TarInfo("mishmar")
        info.size = len(data)
        info.mode = 0o755
        tar.addfile(info, io.BytesIO(data))
    blob = archive.getvalue()
    from mishmar.signer import platform_name

    name = f"mishmar_v0.1.0_{platform_name()}.tar.gz"
    sums = f"{hashlib.sha256(blob).hexdigest()}  {name}\n0000  other.tar.gz\n"

    class Res(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return None

    fetched = []

    def opener(url, timeout=0):
        fetched.append(url)
        if url.endswith("SHA256SUMS"):
            return Res(sums.encode())
        if url.endswith(name):
            return Res(blob)
        raise AssertionError(url)

    path = download_binary("v0.1.0", str(tmp_path / "bin"), opener=opener)
    assert os.path.isfile(path) and os.access(path, os.X_OK)
    assert fetched == [
        "https://github.com/mishmar-io/mishmar/releases/download/v0.1.0/SHA256SUMS",
        f"https://github.com/mishmar-io/mishmar/releases/download/v0.1.0/{name}",
    ]

    # A tampered archive is refused.
    def bad_opener(url, timeout=0):
        return Res(sums.encode()) if url.endswith("SHA256SUMS") else Res(blob + b"x")

    with pytest.raises(RuntimeError, match="checksum"):
        download_binary("v0.1.0", str(tmp_path / "bin2"), opener=bad_opener)


SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src")


def _gone(pid: int, within: float) -> bool:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


def test_the_child_is_told_to_stop_with_this_process(fake_binary):
    with Signer(binary=fake_binary) as s:
        assert "--exit-on-stdin-close" in s.health()["args"]
        assert s.process.stdin is not None


@pytest.mark.skipif(sys.platform == "win32", reason="SIGKILL")
def test_the_child_dies_with_a_killed_parent(fake_binary, tmp_path):
    parent = subprocess.Popen(
        [
            sys.executable,
            "-c",
            textwrap.dedent(
                f"""\
                import sys, time
                sys.path.insert(0, {SRC!r})
                from mishmar import Signer
                s = Signer(binary={fake_binary!r}).start()
                print(s.process.pid, flush=True)
                time.sleep(60)
                """
            ),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    child = None
    try:
        child = int(parent.stdout.readline())
        os.kill(child, 0)  # running
        parent.kill()  # SIGKILL: no cleanup runs in the parent
        parent.wait(timeout=5)
        assert _gone(child, 10), "the signer outlived the process that started it"
    finally:
        parent.kill()
        parent.stdout.close()
        if child is not None:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass


@pytest.mark.skipif(sys.platform == "win32", reason="Unix socket")
def test_connect_speaks_to_a_running_signer_and_leaves_it_running(fake_binary):
    # A short path: a Unix socket's path is limited to about a hundred bytes.
    short = tempfile.mkdtemp(prefix="mishmar-")
    sock = os.path.join(short, "signer.sock")
    running = subprocess.Popen(
        [fake_binary, "signer", "run", "--local", f"unix:{sock}"],
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        with Signer.connect(f"unix:{sock}", start_timeout=10) as s:
            assert s.process is None, "connect starts nothing"
            h = s.health()
            assert h["agentId"] == "agt_1" and "--exit-on-stdin-close" not in h["args"]
            assert (
                s.order("ta_1", "BTC", "buy", "0.001", price="1")["verdict"] == "allow"
            )
        assert running.poll() is None, "stop() left the signer running"
        # It can be spoken to again.
        assert Signer.connect(f"unix:{sock}").positions() == [
            {"symbol": "BTC", "size": "0.001"}
        ]
    finally:
        running.kill()
        running.wait(timeout=5)
        shutil.rmtree(short, ignore_errors=True)


def test_connect_over_tcp_needs_the_token(fake_binary, monkeypatch):
    monkeypatch.delenv("MISHMAR_LOCAL_TOKEN", raising=False)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with pytest.raises(ValueError, match="token"):
        Signer.connect(f"127.0.0.1:{port}")
    env = dict(os.environ, MISHMAR_LOCAL_TOKEN="t0ken")
    running = subprocess.Popen(
        [fake_binary, "signer", "run", "--local", f"127.0.0.1:{port}"],
        env=env,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        s = Signer.connect(f"127.0.0.1:{port}", token="t0ken", start_timeout=10)
        assert s.health()["agentId"] == "agt_1"
        # A wrong token is refused at once, not retried until the timeout.
        start = time.monotonic()
        with pytest.raises(EngineError) as err:
            Signer.connect(f"127.0.0.1:{port}", token="wrong", start_timeout=10)
        assert err.value.status == 401 and time.monotonic() - start < 5
    finally:
        running.kill()
        running.wait(timeout=5)


def test_signer_hands_the_api_key_to_the_child(fake_binary, monkeypatch):
    monkeypatch.delenv("MISHMAR_API_KEY", raising=False)
    key = "msk_self_main_abcdefgh2345_" + "A" * 43
    with Signer(binary=fake_binary, api_key=key, start_timeout=10) as s:
        assert s.health()["apiKey"] == key
    # Without the option the child's environment is this process's: nothing set.
    with Signer(binary=fake_binary, start_timeout=10) as s:
        assert s.health()["apiKey"] == ""
