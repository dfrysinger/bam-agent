#!/usr/bin/env python3
"""Pre-build & CI public-repository hygiene guard (CHK-01 / I6).

Scans workspace/, gui/, docs/, and tests/ in bam-agent for accidental personal
paths, Tailscale hostnames, personal smart-plug entity IDs, host hardware model
names, or raw secrets/tokens. Exits 0 when clean, 1 on any violation.
Run with `--self-test` to prove a synthetic violation fails closed.
"""
import argparse
import os
import re
import sys
import tempfile

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
SCAN_DIRS = ("workspace", "gui", "docs", "tests")
TEXT_EXTS = {
    ".py", ".js", ".mjs", ".html", ".css", ".md", ".json", ".txt", ".sh", ".yml", ".yaml", ".webmanifest",
}
SKIP_DIRS = {"vendor", "node_modules", "__pycache__", ".git"}

# Patterns constructed to avoid self-matching this guard file while catching real leaks.
RULES = [
    ("personal_home_path", re.compile(r"/" + "Users" + r"/[A-Za-z0-9._-]+")),
    ("tailscale_hostname", re.compile(r"[a-z0-9-]+\." + "ts" + r"\." + "net", re.I)),
    ("ha_switch_entity", re.compile(r"\b" + "switch" + r"\.[a-z0-9_]{6,}\b")),
    ("host_hw_model", re.compile(r"\b" + "mac" + r"\s+" + "mini" + r"\b", re.I)),
    ("bearer_jwt_token", re.compile(r"eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}")),
    ("github_pat", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b")),
    ("private_key_block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
]


def scan_text(rel_path, text):
    hits = []
    for lineno, line in enumerate(text.splitlines(), 1):
        for rule_name, rx in RULES:
            m = rx.search(line)
            if m:
                hits.append((rel_path, lineno, rule_name, m.group(0)[:40]))
    return hits


def scan_root(root, dirs=SCAN_DIRS):
    hits = []
    for d in dirs:
        base = os.path.join(root, d)
        if not os.path.isdir(base):
            continue
        for cur, subdirs, files in os.walk(base):
            subdirs[:] = [s for s in subdirs if s not in SKIP_DIRS]
            for fn in sorted(files):
                ext = os.path.splitext(fn)[1].lower()
                if ext not in TEXT_EXTS:
                    continue
                full = os.path.join(cur, fn)
                rel = os.path.relpath(full, root)
                try:
                    with open(full, "r", encoding="utf-8", errors="ignore") as f:
                        hits.extend(scan_text(rel, f.read()))
                except OSError:
                    continue
    return hits


def run_self_test():
    with tempfile.TemporaryDirectory() as td:
        sub = os.path.join(td, "workspace")
        os.makedirs(sub)
        bad = os.path.join(sub, "leak.txt")
        with open(bad, "w", encoding="utf-8") as f:
            f.write("bad path /" + "Users/alice/secret and host " + "Mac" + " mini\n")
        hits = scan_root(td, dirs=("workspace",))
        rule_names = {h[2] for h in hits}
        assert "personal_home_path" in rule_names, f"missed home path: {hits}"
        assert "host_hw_model" in rule_names, f"missed host model: {hits}"
    return True


def main(argv=None):
    ap = argparse.ArgumentParser(description="BamStudio public-repo hygiene guard (CHK-01)")
    ap.add_argument("--root", default=REPO_ROOT)
    ap.add_argument("--self-test", action="store_true", help="verify guard catches synthetic leaks")
    args = ap.parse_args(argv)
    if args.self_test:
        run_self_test()
        print("SELF_TEST_PASS: synthetic violations caught as expected")
    hits = scan_root(args.root)
    if hits:
        for rel, lineno, rule, snippet in hits:
            print(f"HYGIENE_FAIL {rel}:{lineno} [{rule}] matched {snippet!r}", file=sys.stderr)
        return 1
    print("HYGIENE_PASS: zero violations across workspace/, gui/, docs/, tests/")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
