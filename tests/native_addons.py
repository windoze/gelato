"""Run an independent C addon and real locked npm binaries with an empty PATH."""
import argparse
from collections import Counter
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests/addons"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="gelato-addons-") as folder:
        temp = Path(folder)
        binary = shutil.copy2(args.binary.resolve(), temp / "gelato")
        env = dict(os.environ, PATH="", GELATO_NO_CACHE="1")
        link = ["-bundle", "-undefined", "dynamic_lookup"] if sys.platform == "darwin" else ["-shared"]

        def compile_addon(name, source):
            subprocess.run(["cc", "-fPIC", "-DNAPI_VERSION=10", *link,
                            "-I", ROOT / "addons/vendor",
                            "-I", ROOT / "target/deps/libuv-v1.51.0/include",
                            "-x", "c", "-", "-o", temp / (name + ".node")],
                           input=source, check=True, text=True, timeout=60)

        compile_addon("fixture", (FIXTURES / "fixture.c").read_text())
        compile_addon("legacy", "void init(void) {}")
        compile_addon("unsupported", """
            int node_api_module_get_api_version_v1(void) { return 999; }
            void napi_register_module_v1(void) {}
        """)
        (temp / "broken.node").write_bytes(b"invalid")
        shutil.copy2(FIXTURES / "check.mjs", temp)
        subprocess.run([binary, "check.mjs"], cwd=temp, env=env, check=True, timeout=30)
        assert Counter((temp / "cleanup.log").read_text().splitlines()) == {
            "sync": 3, "async": 3, "external": 3,
        }

        project = shutil.copytree(ROOT / "tests/frameworks/native-addons", temp / "app",
                                  ignore=shutil.ignore_patterns("node_modules"))
        install = [binary, "install", "--frozen-lockfile"]
        if args.offline:
            install.append("--offline")
        subprocess.run(install, cwd=project, env=env, check=True, timeout=600)
        subprocess.run([binary, "app.mjs"], cwd=project, env=env, check=True, timeout=90)


if __name__ == "__main__":
    main()
