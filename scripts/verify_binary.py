"""Check the native release and its registry inputs, then smoke-test a copy by itself."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib


def main():
    binary = Path(sys.argv[1]).resolve()
    target = sys.argv[2]
    root = Path(__file__).resolve().parents[1]
    resolutions = tomllib.loads((root / "Cone.lock").read_text())["resolutions"]
    selected = [r for r in resolutions if r["target"] == target and r["root"] == "."]
    assert {r["purpose"] for r in selected} == {"production", "test"}
    for resolution in selected:
        packages = set()
        for node in resolution["nodes"]:
            if node["coordinate"] == resolution["root-coordinate"]:
                continue
            source = node["source"]
            assert source["kind"] in ("registry", "sysroot"), node
            if source["kind"] == "registry":
                packages.add(node["coordinate"].split(":")[1])
        assert {"scoop.v8", "scoop.v8.asyncio"} <= packages
        print(resolution["purpose"], target, len(packages), "registry packages")

    info = subprocess.check_output(["file", binary], text=True)
    arch = {"aarch64-apple-darwin": "arm64", "aarch64-unknown-linux-gnu": "ARM aarch64",
            "x86_64-unknown-linux-gnu": "x86-64"}[target]
    print(info.strip())
    assert arch in info
    tool = ["otool", "-L"] if sys.platform == "darwin" else ["ldd"]
    libs = subprocess.check_output([*tool, binary.name], text=True, cwd=binary.parent)
    print(libs)
    for line in libs.splitlines():
        assert not any(s in line.lower() for s in ("not found", "libv8", "libnode", "libuv", "gelato_addons", "gelato_oxc"))
    with tempfile.TemporaryDirectory() as d:
        copy = shutil.copy2(binary, Path(d) / "gelato")

        def run(*args):
            return subprocess.check_output([copy, *args], cwd=d, timeout=15, text=True,
                                           env={"PATH": "", "HOME": d, "GELATO_NO_CACHE": "1"})

        assert run("-p", "6 * 7").strip() == "42"
        assert run("-p", "process.versions.napi").strip() == "10"
        assert run("-e", 'import {Session} from "node:inspector/promises";'
                   'const s = new Session(); s.connect();'
                   'console.log((await s.post("Runtime.evaluate",{expression:"21 * 2"})).result.value);'
                   's.disconnect()').strip() == "42"
        notices = run("--licenses")
        for package in ("This license applies to all parts of V8", "oxc ", "notify ", "Node.js v24.14.0 Node-API", "libuv 1.51.0"):
            assert package in notices, package
        page = Path(d) / "page.tsx"
        page.write_text('import {renderToStaticMarkup} from "react-dom/server"; console.log(renderToStaticMarkup(<b>{42}</b>))')
        assert run("page.tsx").strip() == "<b>42</b>"
    with binary.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    binary.with_suffix(".sha256").write_text(f"{checksum}  {binary.name}\n")
    print(checksum)


if __name__ == "__main__":
    main()
