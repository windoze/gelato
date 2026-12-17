"""从已下载的 npm 发布包提取服务端使用的 React 生产模块，不运行安装脚本。"""
import base64
import hashlib
from pathlib import Path
import sys
import tarfile

VERSION = "19.3.1"
PACKAGES = {
    "react": (
        "QNhWdt7nrgVWWQG58QuGsAR3jv3Hbe4mb4vz7w2csnHavciZJgda1CPNaldF6eVxv90ud3jUXpKlHL69gO38yw==",
        ["react", "react-jsx-runtime"],
    ),
    "react-dom": (
        "Y0bARz53lhEC1NMCASs0/j+faB/zqt3R8hpvg1e8+61ZVJ4UL0UdC4cBbXfZMcIuhrfgeILTLe+ZeBCavQPtKQ==",
        ["react-dom", "react-dom-server.edge", "react-dom-server-legacy.browser"],
    ),
}


def main():
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.cwd()
    vendor = Path(__file__).resolve().parents[1] / "bridge/vendor/react"
    vendor.mkdir(parents=True, exist_ok=True)
    for package, (checksum, files) in PACKAGES.items():
        filename = directory / f"{package}-{VERSION}.tgz"
        if hashlib.sha512(filename.read_bytes()).digest() != base64.b64decode(checksum):
            raise SystemExit(f"SHA-512 mismatch: {filename}")
        with tarfile.open(filename) as archive:
            for module in files:
                name = module + ".production.js"
                (vendor / name).write_bytes(archive.extractfile("package/cjs/" + name).read())
            (vendor / ("LICENSE-" + package)).write_bytes(archive.extractfile("package/LICENSE").read())


if __name__ == "__main__":
    main()
