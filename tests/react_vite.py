"""Test a real React app with Vite 4 or 8, prebundling, Fast Refresh and production builds."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

FIXTURE = Path(__file__).parent / "frameworks" / "react-vite"


def browser_test(base, root):
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.environ.get("GELATO_BROWSER", "chromium"))
        try:
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
            # Load the emitted files separately from the development middleware.
            handler = partial(SimpleHTTPRequestHandler, directory=str(root / "dist"))
            with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    page.goto(f"http://127.0.0.1:{server.server_port}/")
                    page.get_by_role("button", name="Scoops 0").click(timeout=10000)
                    page.get_by_role("button", name="Scoops 1").wait_for(timeout=10000)
                    print("Production React bundle OK", flush=True)
                finally:
                    server.shutdown()
                    thread.join()
            for before, after in [("Scoops", "Gelato"), ("Gelato", "Scoops")]:
                # Rendering can finish before the new HMR WebSocket is ready.
                with page.expect_event("console", predicate=lambda msg: msg.text == "[vite] connected.",
                                       timeout=15000):
                    page.goto(base)
                page.get_by_role("button", name=before + " 0").click()
                page.get_by_role("button", name=before + " 1").wait_for()
                app = root / "App.jsx"
                app.write_text(app.read_text().replace(before, after))
                page.get_by_role("button", name=after + " 1").wait_for(timeout=15000)
                print("React Fast Refresh OK", before, "1 ->", after, "1", flush=True)
            page.close()
            if errors:
                raise AssertionError(errors)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--browser", action="store_true", help="Also verify React state in Chromium")
    parser.add_argument("--vite8", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="gelato-vite-") as temp:
        binary = shutil.copy2(args.binary.resolve(), Path(temp) / "gelato")
        root = shutil.copytree(FIXTURE, Path(temp) / "app", ignore=shutil.ignore_patterns("node_modules", "dist"))
        if args.vite8:
            for name in ("package.json", "gelato.lock"):
                shutil.copy2(FIXTURE.with_name("react-vite8") / name, root / name)
        env = dict(os.environ, PATH="", NODE_ENV="development", GELATO_REACT_TEST="1")
        install = [binary, "install", "--frozen-lockfile"]
        if args.offline:
            install.append("--offline")
        subprocess.run(install, env=env, cwd=root, check=True, timeout=360)
        subprocess.run([binary, "build.mjs"], env=dict(env, NODE_ENV="production"),
                       cwd=root, check=True, timeout=90)
        assert (root / "dist/index.html").exists()
        assert any((root / "dist/assets").glob("*.js"))
        server = subprocess.Popen([binary, "dev.mjs"], env=env, cwd=root)
        try:
            address = root / ".address"
            for _ in range(300):
                if server.poll() is not None:
                    raise RuntimeError("Vite exited during startup")
                if address.exists() and address.stat().st_size:
                    break
                time.sleep(.1)
            else:
                raise TimeoutError("Vite did not start")
            subprocess.run([binary, "hmr.mjs"], env=env, cwd=root, check=True, timeout=45)
            metadata = json.loads((root / "node_modules/.vite/deps/_metadata.json").read_text())
            for dependency in ("react", "react-dom/client", "react/jsx-dev-runtime"):
                assert dependency in metadata["optimized"], dependency
            if args.browser:
                browser_test(address.read_text(), root)
        finally:
            (root / ".stop").touch()
            try:
                server.wait(timeout=15)
            finally:
                if server.poll() is None:
                    server.kill()
                    server.wait()
        if server.returncode:
            raise RuntimeError(f"Vite exited with {server.returncode}")


if __name__ == "__main__":
    main()
