#!/usr/bin/env python3
"""The P1/A1 chamber camera over the printer's LAN live view (TLS JPEG stream, port 6000).

Works in cloud mode with "LAN Only Liveview" enabled on the printer. The access code comes from the
owner's own cloud device list (bambu_cloud.py's token), is kept in memory only and never printed; the
printer's IP is line 2 of ~/.config/bam-agent/printer. Read-only.

The camera takes ONE client, so `watch` connects only on demand: while the gateway has asked for a
frame in the last LINGER_S (it touches <camera dir>/want-direct on every camera request), and lets go
after, leaving the camera free for Bambu's own apps. Frames go to <camera dir>/printer.jpg (atomic
rename) for the gateway's /camera/stream, /camera/snapshot and latest-frame (no other camera source).

    p1_camera.py probe            # connect, read frames for 5 s, print count + size
    p1_camera.py snap OUT.jpg     # save one frame
    p1_camera.py watch            # the on-demand service (launchd: com.bambu-printer.p1-camera)
"""
import argparse, json, os, socket, ssl, struct, sys, time

try:
    from . import bambu_cloud, status_store
except ImportError:
    _HERE = os.path.dirname(os.path.abspath(__file__))
    if _HERE not in sys.path:
        sys.path.insert(0, _HERE)
    import bambu_cloud  # noqa: E402
    import status_store  # noqa: E402

CONF = os.path.expanduser("~/.config/bam-agent/printer")
_DEFAULT_TOKEN_FILE = status_store.token_file()
TOKEN_FILE = _DEFAULT_TOKEN_FILE


def _token_path():
    return TOKEN_FILE if TOKEN_FILE != _DEFAULT_TOKEN_FILE else status_store.token_file()
CAMERA_DIR = os.environ.get("PRINTER_GATEWAY_CAMERA_DIR") or os.path.expanduser(
    "~/Library/Application Support/printer-gateway/camera")
PORT = 6000
LINGER_S = 60          # keep the camera this long after the last request
OFF_BACKOFF_S = 30     # printer off / unreachable
AUTH_BACKOFF_S = 300   # dropped right after auth: LAN live view off, or the code changed

_code = None


def printer_ip():
    with open(CONF) as f:
        return f.read().splitlines()[1].strip()


def access_code(refresh=False):
    global _code
    if _code is None or refresh:
        tok = status_store.load_token(_token_path())
        _, bind, _ = bambu_cloud.api("GET", "/v1/iot-service/api/user/bind", token=tok["access_token"])
        dev = next(d for d in bind.get("devices", []) if d.get("dev_id") == tok["dev_id"])
        if not dev.get("dev_access_code"):
            raise RuntimeError("cloud device list has no access code")
        _code = dev["dev_access_code"]
    return _code


def auth_packet(code, user="bblp"):
    return (struct.pack("<IIII", 0x40, 0x3000, 0, 0)
            + user.encode().ljust(32, b"\0") + code.encode().ljust(32, b"\0"))


class AuthDropped(ConnectionError):
    pass


def _read(sock, n, first=False):
    b = bytearray()
    while len(b) < n:
        chunk = sock.recv(n - len(b))
        if not chunk:
            raise (AuthDropped if first else ConnectionError)("camera closed the connection")
        b += chunk
    return bytes(b)


def frames(timeout=15, refresh_code=False):
    """Yield JPEG frames until the connection drops. Connects before asking the cloud for the code,
    so an unreachable printer costs no API call."""
    ip = printer_ip()
    raw = socket.create_connection((ip, PORT), timeout=timeout)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE          # the printer's certificate is self-signed
    with ctx.wrap_socket(raw, server_hostname=ip) as s:
        s.sendall(auth_packet(access_code(refresh_code)))
        first = True
        while True:
            hdr = _read(s, 16, first)
            first = False
            size = struct.unpack("<I", hdr[:4])[0]
            if not 0 < size < 5_000_000:
                raise ValueError("bad frame header (size %d)" % size)
            jpg = _read(s, size)
            if not (jpg[:2] == b"\xff\xd8" and jpg[-2:] == b"\xff\xd9"):
                raise ValueError("frame is not a JPEG")
            yield jpg


def _demand():
    try:
        return time.time() - os.path.getmtime(os.path.join(CAMERA_DIR, "want-direct")) < LINGER_S
    except OSError:
        return False


def _state(**kw):
    kw["t"] = time.time()
    tmp = os.path.join(CAMERA_DIR, ".printer-state.tmp")
    with open(tmp, "w") as f:
        json.dump(kw, f)
    os.replace(tmp, os.path.join(CAMERA_DIR, "printer-state.json"))


def watch(source=None):
    source = source or frames
    os.makedirs(CAMERA_DIR, exist_ok=True)
    out, tmp = os.path.join(CAMERA_DIR, "printer.jpg"), os.path.join(CAMERA_DIR, ".printer.jpg.tmp")
    refresh = False
    _state(status="idle")
    while True:
        if not _demand():
            time.sleep(1)
            continue
        t0, n = time.time(), 0
        try:
            for jpg in source(refresh_code=refresh):
                refresh = False
                with open(tmp, "wb") as f:
                    f.write(jpg)
                os.replace(tmp, out)
                n += 1
                if n == 1 or n % 30 == 0:
                    _state(status="streaming", frames=n, fps=round(n / max(time.time() - t0, 0.1), 2), bytes=len(jpg))
                if not _demand():
                    break
            _state(status="idle", last_frames=n)
            print(time.strftime("%H:%M:%S"), "released camera after %d frames (%.1f fps)" % (n, n / max(time.time() - t0, 0.1)), flush=True)
        except AuthDropped:
            refresh = True          # next attempt re-reads the code from the cloud
            _state(status="error", error="dropped after auth (LAN live view off, or code changed)")
            print(time.strftime("%H:%M:%S"), "dropped after auth; will refresh the code", flush=True)
            time.sleep(AUTH_BACKOFF_S if n == 0 else 5)
        except (OSError, ValueError) as e:
            _state(status="error", error="%s: %s" % (type(e).__name__, e))
            time.sleep(OFF_BACKOFF_S if n == 0 else 5)
        except Exception as e:          # cloud API trouble etc.: never die, launchd would just restart us
            _state(status="error", error="%s: %s" % (type(e).__name__, e))
            print(time.strftime("%H:%M:%S"), "error: %s: %s" % (type(e).__name__, e), flush=True)
            time.sleep(OFF_BACKOFF_S)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("probe")
    sp = sub.add_parser("snap"); sp.add_argument("out")
    sub.add_parser("watch")
    a = ap.parse_args()
    if a.cmd == "watch":
        return watch()
    t0, n, first = time.time(), 0, None
    for j in frames():
        n += 1
        first = first or j
        if a.cmd == "snap":
            with open(a.out, "wb") as f:
                f.write(j)
            print("saved %d bytes" % len(j))
            return 0
        if time.time() - t0 > 5:
            break
    print("ok: %d frames in %.1fs (%.1f fps), first %d bytes" % (n, time.time() - t0, n / (time.time() - t0), len(first)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
