"""Prepare a private build using local, tested ARM64 base Cones before publication."""

import argparse
import os
import shutil
from pathlib import Path
import tomllib

import tomli_w

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "target/linux-arm64"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "base", type=Path, help="workspace prepared by test_linux_arm64.py"
    )
    base = parser.parse_args().base.resolve()
    workspace = tomllib.loads((base / "Cone.toml").read_text(encoding="utf-8"))
    overrides = {
        name: {"path": os.path.relpath(base / dep["path"], OUT)}
        for name, dep in workspace["overrides"].items()
    }
    if "scoop:scoop.crypto" not in overrides:
        parser.error("expected the prepared ARM64 workspace, not the source checkout")
    app = OUT / "gelato"
    app.mkdir(parents=True, exist_ok=True)
    # Scoop resolves includeStr paths before checking the Cone boundary.
    for sub in ("src", "js", "tests", "native"):
        dest = app / sub
        if dest.is_symlink():
            raise ValueError(f"Unexpected symlink {dest}")
        shutil.copytree(
            ROOT / sub,
            dest,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns("__pycache__", "node_modules"),
        )
    bridge = OUT / "scoop-v8"
    source = ROOT.parent / "scoop-v8"
    if not bridge.is_symlink():
        bridge.symlink_to(source, target_is_directory=True)
    if bridge.resolve() != source.resolve():
        raise ValueError(f"Unexpected build directory {bridge}")
    (app / "Cone.toml").write_bytes((ROOT / "Cone.toml").read_bytes())
    manifest = {
        "schema": 1,
        "workspace": {"members": ["gelato"]},
        "overrides": overrides,
    }
    (OUT / "Cone.toml").write_text(tomli_w.dumps(manifest), encoding="utf-8")
    print(app)


if __name__ == "__main__":
    main()
