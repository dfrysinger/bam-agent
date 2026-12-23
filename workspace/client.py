"""Client helpers for starting and communicating with workspace/server.py."""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))
SERVER_SCRIPT = os.path.join(HERE, "server.py")
DEFAULT_PORT = int(os.environ.get("BAM_WORKSPACE_PORT") or 8012)


def base_url(port=None):
    return "http://127.0.0.1:%d" % (port or DEFAULT_PORT)


def req_json(method, path, body=None, port=None, timeout=15):
    url = base_url(port) + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(url, data=data, method=method,
                               headers={"Content-Type": "application/json"} if data is not None else {})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {"ok": False, "error": "HTTP %d" % e.code}
    except (urllib.error.URLError, ConnectionError, OSError):
        return None, None


def is_running(port=None):
    code, data = req_json("GET", "/health", port=port, timeout=2)
    return code == 200 and isinstance(data, dict) and data.get("ok") is True


def ensure_running(port=None, wait_s=6.0):
    p = port or DEFAULT_PORT
    if is_running(p):
        return base_url(p)
    log_dir = os.path.expanduser("~/Library/Application Support/printer-gateway")
    os.makedirs(log_dir, exist_ok=True)
    with open(os.path.join(log_dir, "workspace.log"), "ab") as log_file:
        subprocess.Popen(
            [sys.executable, SERVER_SCRIPT, "--port", str(p)],
            stdout=log_file, stderr=log_file, stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
    deadline = time.time() + wait_s
    while time.time() < deadline:
        if is_running(p):
            return base_url(p)
        time.sleep(0.15)
    raise RuntimeError("workspace server failed to start on port %d" % p)


def open_browser(url):
    if sys.platform == "darwin":
        subprocess.Popen(["open", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
