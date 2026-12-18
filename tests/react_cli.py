"""Run the locked TSX app via the public CLI, with only Gelato on the child PATH."""
import argparse
from contextlib import contextmanager
import gzip
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import socket
import subprocess
import tempfile
import termios
import time
from urllib.request import Request, urlopen

FIXTURE = Path(__file__).parent / "frameworks" / "react-cli"


def until(check, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(.1)
    raise TimeoutError("CLI did not reach the expected state")


def port_free(port):
    with socket.socket() as s:
        s.settimeout(.2)
        return s.connect_ex(("127.0.0.1", port)) != 0


def browser(base, root, hmr):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.environ.get("GELATO_BROWSER", "chromium"))
        try:
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            if hmr:
                with page.expect_event("console", predicate=lambda msg: msg.text == "[vite] connected."):
                    page.goto(base)
            else:
                page.goto(base)
            page.get_by_role("button", name="Scoops 0").click(timeout=15000)
            page.get_by_role("button", name="Scoops 1").wait_for(timeout=10000)
            if hmr:
                source = root / "App.tsx"
                for before, after in [("Scoops", "Gelato"), ("Gelato", "Scoops")]:
                    time.sleep(.15)
                    source.write_text(source.read_text().replace(before, after))
                    page.get_by_role("button", name=after + " 1").wait_for(timeout=15000)
            assert not errors, errors
            print("Browser Fast Refresh preserved count" if hmr else "Browser preview OK", flush=True)
        finally:
            browser.close()


def keyboard_exit(binary, root, env, name, ready, keys):
    master, slave = pty.openpty()
    try:
        original = termios.tcgetattr(slave)
        options = dict(env, TERM="xterm-256color")
        p = subprocess.Popen([binary, "run", name], cwd=root, env=options, start_new_session=True,
                             stdin=slave, stdout=slave, stderr=slave)
        data = bytearray()
        try:
            def running():
                if select.select([master], [], [], .1)[0]:
                    data.extend(os.read(master, 65536))
                assert p.poll() is None, bytes(data[-2000:])
                return ready in data
            until(running)
            os.write(master, keys)
            assert p.wait(timeout=15) == 0, bytes(data[-1000:])
            # macOS can set PENDIN when switching back to canonical mode.
            flags = termios.ECHO | termios.ICANON | termios.ISIG | termios.IEXTEN
            assert (termios.tcgetattr(slave)[3] ^ original[3]) & flags == 0
        finally:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
    finally:
        os.close(master)
        os.close(slave)


def concurrent_build(binary, root, env):
    # Pause after the real Vite CLI has published the lock. A second build
    # must fail without removing the first process's lock.
    hold = root / ".hold-build"
    config = root / "lock.config.mjs"
    config.write_text("""
        import { existsSync, writeFileSync } from "node:fs"
        export default {plugins: [{name: "wait-for-test", async buildStart() {
          writeFileSync(".building", String(process.pid))
          for (let i=0; i<600 && existsSync(".hold-build"); ++i)
            await new Promise(resolve => setTimeout(resolve, 50))
        }}]}
    """)
    hold.touch()
    command = [binary, "x", "vite", "build", "--config", config.name]
    options = dict(env=env, cwd=root, stdin=subprocess.DEVNULL,
                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    with subprocess.Popen(command, **options) as first:
        try:
            marker = root / ".building"
            until(lambda: marker.exists() and marker.stat().st_size)
            pid = marker.read_text()
            other = subprocess.run(command, **options, timeout=20)
            assert other.returncode != 0 and "Found another Vite build" in other.stdout, other.stdout
            assert f"PID {pid}" in other.stdout, other.stdout
            assert any((root / "node_modules/.vite/lock").glob("*.json"))
        finally:
            hold.unlink()
            output, _ = first.communicate(timeout=45)
        assert first.returncode == 0, output
    marker.unlink()
    config.unlink()
    print("Concurrent Vite build refused, original build finished", flush=True)


def exercise(binary, root, offline, with_browser):
    env = dict(os.environ, PATH="", NO_COLOR="1")
    env.pop("CI", None)
    env.pop("NODE_ENV", None)
    lock_dir = root / "node_modules/.vite/lock"

    def unlocked():
        return not any(lock_dir.glob("*.json"))

    def run(*args, success=True):
        proc = subprocess.run([binary, *args], cwd=root, env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, timeout=360)
        assert (proc.returncode == 0) == success, (args, proc.returncode, proc.stdout)
        assert unlocked(), (args, list(lock_dir.iterdir()))
        return proc.stdout

    @contextmanager
    def service(name, *args, port=None):
        log = root.parent / (name + ".log")
        with log.open("wb") as out:
            proc = subprocess.Popen([binary, "run", name, *args], cwd=root, env=env,
                                    stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                    start_new_session=True)
            def wait(text, start=0):
                def ready():
                    assert proc.poll() is None, (name, proc.returncode)
                    return text in log.read_text(errors="replace")[start:]
                until(ready)
                return len(log.read_text(errors="replace"))
            try:
                yield wait
                proc.send_signal(signal.SIGINT)
                status = proc.wait(timeout=15)
                # After a failed run Vitest 5.1.2 exits with 1 on SIGINT, even
                # after a passing rerun. Linux /bin/sh can instead exit on
                # SIGINT itself (130). Both also occur with Node.
                if name == "test:watch":
                    assert status in (1, 130), status
                else:
                    assert status in (0, 130, -signal.SIGINT), status
                until(lambda: unlocked() and (not port or port_free(port)), 8)
            except BaseException:
                print(log.read_text(errors="replace")[-3500:], flush=True)
                raise
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()

    run("install", "--frozen-lockfile", *(["--offline"] if offline else []))
    assert "8.4.4" in run("x", "vite", "--version")
    run("run", "typecheck")
    print("Vite CLI version and TypeScript check OK", flush=True)
    info = root / "tsconfig.tsbuildinfo"
    index = root / "dist/index.html"
    concurrent_build(binary, root, env)
    assert unlocked()
    component = root / "App.tsx"
    source = component.read_text()
    for label in ("Scoops", "Pistachio"):
        component.write_text(source.replace("Scoops", label))
        run("run", "build")
        assert info.stat().st_size and "assets/" in index.read_text()
        assert any(label in p.read_text() for p in index.parent.glob("assets/*.js"))
        shutil.rmtree(index.parent)
    component.write_text(source)
    invalid = root / "broken.ts"
    invalid.write_text('export const count: number = "wrong"')
    assert "TS2322" in run("run", "build", success=False)
    assert not index.exists(), "Vite ran despite failed type check"
    invalid.unlink()
    run("run", "build")
    assert index.exists()
    print("Repeated builds, incremental output, type error and recovery OK", flush=True)

    for name in ("preview", "dev"):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        base = f"http://127.0.0.1:{port}"
        with service(name, "--host", "127.0.0.1", "--port", str(port), "--strictPort", port=port) as wait:
            wait("Local:")
            with urlopen(base, timeout=10) as response:
                html = response.read().decode()
            if name == "dev":
                assert "/@vite/client" in html
                (root / ".address").write_text(base)
                run_hmr = subprocess.run([binary, "hmr.mjs"], env=dict(env, NODE_ENV="development"),
                                         cwd=root, timeout=60)
                run_hmr.check_returncode()
                metadata = json.loads((root / "node_modules/.vite/deps/_metadata.json").read_text())
                for dep in ("react", "react-dom/client", "react/jsx-dev-runtime"):
                    assert dep in metadata["optimized"], dep
            else:
                assert "assets/" in html
                asset = next(index.parent.glob("assets/*.js"))
                request = Request(base + "/assets/" + asset.name, headers={"Accept-Encoding": "gzip"})
                with urlopen(request, timeout=15) as response:
                    assert response.headers["Content-Encoding"] == "gzip"
                    assert gzip.decompress(response.read()) == asset.read_bytes()
            if with_browser:
                browser(base, root, name == "dev")
        print(name, "OK, SIGINT released port and locks", flush=True)

    # Collect the actual worker PIDs outside the watched project.
    pids = root.parent / "test-pids"
    for test in root.glob("*.test.*"):
        with test.open("a") as file:
            file.write('\nimport {appendFileSync} from "node:fs"\n'
                       'appendFileSync("../test-pids", process.pid + "\\n")\n')

    def exited(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False

    def check_workers():
        ids = {int(n) for n in pids.read_text().splitlines()}
        assert ids
        until(lambda: all(exited(n) for n in ids), 10)
        pids.unlink()

    for pool in ([], ["--pool=threads"]):
        output = run("run", "test", "--reporter=verbose", "--logHeapUsage", *pool)
        for text in ("renders a React button", "addition", "Vite defines", "fake Node timers", "mocked flavor",
                     "click changes the counter", "cleanup and asynchronous updates", "7 passed"):
            assert text in output, output
        check_workers()
    src = root / "add.test.ts"
    original = src.read_text()
    broken = original.replace("toBe(42)", "toBe(43)")
    src.write_text(broken)
    failure = run("run", "test", success=False)
    assert "1 failed" in failure and "add.test.ts:" in failure, failure
    check_workers()
    src.write_text(original)
    print("Vitest forks, threads, TS, React SSR and failure reporting OK", flush=True)
    with service("test:watch", "--reporter=verbose") as wait:
        offset = wait("Waiting for file changes")
        time.sleep(.25)
        src.write_text(broken)
        offset = wait("Tests failed", offset)
        time.sleep(.25)
        src.write_text(original.replace("addition", "updated addition"))
        wait("updated addition", offset)
        offset = wait("Waiting for file changes", offset)
        ui = root / "ui.test.tsx"
        component = ui.read_text()
        time.sleep(.25)
        ui.write_text(component.replace("click changes", "rerun click changes"))
        wait("rerun click changes", offset)
        wait("Waiting for file changes", offset)
    ui.write_text(component)
    check_workers()
    print("Vitest watch passed, failed and recovered, workers exited", flush=True)
    src.write_text(original)
    keyboard_exit(binary, root, env, "dev", b"to show help", b"q\r")
    keyboard_exit(binary, root, env, "test:watch", b"Waiting for file changes", b"q")
    check_workers()
    assert unlocked()
    print("Vite and Vitest interactive quit restored the terminal", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--browser", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="gelato-cli-test-") as temp:
        binary = Path(temp) / "bin" / "gelato"
        binary.parent.mkdir()
        shutil.copy2(args.binary.resolve(), binary)
        root = shutil.copytree(FIXTURE, Path(temp) / "app",
                               ignore=shutil.ignore_patterns("node_modules", "dist", "coverage", "*.tsbuildinfo"))
        shutil.copy2(FIXTURE.with_name("react-vite") / "hmr.mjs", root)
        exercise(binary, root, args.offline, args.browser)


if __name__ == "__main__":
    main()
