"""在独立目录安装锁定的真实 npm 包，清空 PATH 后测试单文件运行时。"""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent / "frameworks"
EXPECTED = {
    "express": '201 {"id":"42"}',
    "koa": '200 {"ok":42,"path":"/test","method":"GET"}',
    "hono": '200 {"hello":"Gelato"}',
    "vite4": "transform build serve",
    "vite": "8.4.4",
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument(
        "--vite8", action="store_true", help="单独检查 Vite 8 的原生绑定"
    )
    args = parser.parse_args()
    env = dict(os.environ, PATH="", GELATO_NO_CACHE="1")
    with tempfile.TemporaryDirectory(prefix="gelato-frameworks-") as temp:
        binary = shutil.copy2(args.binary.resolve(), Path(temp) / "gelato")
        install = [binary, "install", "--frozen-lockfile"]
        if args.offline:
            install.append("--offline")
        for name in ["vite"] if args.vite8 else ["express", "koa", "hono", "vite4"]:
            app = shutil.copytree(ROOT / name, Path(temp) / name, ignore=shutil.ignore_patterns("node_modules"))
            subprocess.run(install, cwd=app, env=env, timeout=240, check=True)
            result = subprocess.run(
                [binary, "app.mjs"],
                cwd=app,
                env=env,
                timeout=30,
                encoding="utf-8",
                stdout=subprocess.PIPE,
                check=True,
            )
            if result.stdout.strip() != EXPECTED[name]:
                raise AssertionError(f"{name} returned {result.stdout!r}")
            print(f"{name} OK  {result.stdout.strip()}", flush=True)


if __name__ == "__main__":
    main()
