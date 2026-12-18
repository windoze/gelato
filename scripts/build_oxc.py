"""Build the locked Rust static library for Gelato's current host platform."""
import argparse
import json
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    "aarch64-apple-darwin": "aarch64-apple-darwin",
    "x86_64-unknown-linux-gnu": "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu": "aarch64-unknown-linux-gnu",
    "x86_64-pc-windows-msvc": "x86_64-pc-windows-msvc-ucrt",
}


def notices(host, offline, v8_root):
    # 只读取公开许可证及包名，不将本机 Cargo 目录写进二进制文件。
    command = ["cargo", "metadata", "--locked", "--format-version", "1", "--filter-platform", host]
    if offline:
        command.append("--offline")
    metadata = json.loads(subprocess.check_output(command, cwd=ROOT / "bridge"))
    vendor = ROOT / "bridge" / "vendor"
    files = [(v8_root / "native/THIRD_PARTY_NOTICES.txt", "scoop-v8 / V8"),
             (ROOT / "js/vendor/web-streams-polyfill/LICENSE", "web-streams-polyfill")]
    files.extend((path, "@oxc-project/runtime") for path in sorted((vendor / "oxc-runtime").glob("LICENSE*")))
    files.extend((path, "React DOM 19.3.1" if path.name == "LICENSE-react-dom" else "React 19.3.1") for path in sorted((vendor / "react").glob("LICENSE*")))
    contents = {}
    for pkg in sorted(metadata["packages"], key=lambda pkg: pkg["id"]):
        if pkg["name"] == "gelato_oxc":
            continue
        directory = Path(pkg["manifest_path"]).parent
        names = ("license", "licence", "copying", "notice")
        found = [p for p in sorted(directory.iterdir())
                 if p.name.lower().startswith(names) and p.is_file()]
        if not found and pkg["repository"]:
            fallback = vendor / "licenses" / (pkg["repository"].rsplit("/", 1)[-1] + ".txt")
            if fallback.exists():
                found.append(fallback)
        title = f"{pkg['name']} {pkg['version']} ({pkg['license']})"
        if not found:
            contents.setdefault(title, []).append("Rust")
        for path in found:
            files.append((path, title))
    for path, name in files:
        contents.setdefault(path.read_text(encoding="utf-8").strip(), []).append(name)
    text = "".join(f"--- {', '.join(names)} ---\n\n{body}\n\n" for body, names in contents.items())
    (ROOT / "native/THIRD_PARTY_NOTICES.txt").write_text(text, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--v8-root", type=Path, default=ROOT.parent / "scoop-v8")
    args = parser.parse_args()
    info = subprocess.check_output(["rustc", "-vV"], encoding="utf-8", cwd=ROOT / "bridge")
    host = next(line.split(": ", 1)[1] for line in info.splitlines() if line.startswith("host: "))
    if host not in TARGETS:
        parser.error(f"Unsupported host {host}")
    if host == "aarch64-apple-darwin":
        # ring 包含 C 和汇编代码。使用与 scoop-v8 相同的最低系统版本。
        os.environ["MACOSX_DEPLOYMENT_TARGET"] = "12.0"
    target = ROOT / "bridge" / "target"
    command = ["cargo", "build", "--release", "--locked", "--target-dir", str(target)]
    if args.offline:
        command.append("--offline")
    subprocess.run(command, cwd=ROOT / "bridge", check=True)
    name = "gelato_oxc.lib" if host.endswith("msvc") else "libgelato_oxc.a"
    dest = ROOT / "native" / TARGETS[host] / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(f".{os.getpid()}.tmp")
    try:
        shutil.copyfile(target / "release" / name, tmp)
        tmp.replace(dest)
    finally:
        tmp.unlink(missing_ok=True)
    notices(host, args.offline, args.v8_root)
    print(dest)


if __name__ == "__main__":
    main()
