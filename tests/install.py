"""以隔离的 npm 仓库验证单文件包管理器，全程只连接本机回环地址。"""

import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

BINARY = Path(sys.argv.pop(1)).resolve()


class Registry(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = unquote(self.path)
        self.server.requests.append(path)
        data = self.server.routes.get(path)
        if data is None:
            self.send_error(404)
            return
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class RegistryCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Registry)
        cls.registry = "http://127.0.0.1:%d/npm/" % cls.server.server_port
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join()
        cls.server.server_close()

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gelato 安装 ")
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        self.cache = self.temp / "cache"
        self.root = self.temp / "app"
        self.root.mkdir()
        self.manifest = self.root / "package.json"
        self.lock = self.root / "gelato.lock"
        self.modules = self.root / "node_modules"
        self.server.routes = {}
        self.server.requests = []

    def publish(self, name, version, deps=None, tag="latest", code=None, extra=None, files=None, bad=None):
        meta = dict(name=name, version=version, dependencies=deps or {}, main="index.js")
        meta.update(extra or {})
        blob = io.BytesIO()
        with tarfile.open(mode="w:gz", fileobj=blob) as tar:
            content = {"package.json": json.dumps(meta), "index.js": code or f'module.exports = "{version}"'}
            content.update(files or {})
            for path, text in content.items():
                entry = tarfile.TarInfo("package/" + path)
                if bad == "mode" and path.startswith("./"):
                    entry.mode = 0o755
                entry.size = len(text.encode())
                tar.addfile(entry, io.BytesIO(text.encode()))
            if bad == "link":
                entry = tarfile.TarInfo("package/bad-link")
                entry.type = tarfile.SYMTYPE
                entry.linkname = "../../../../outside"
                tar.addfile(entry)
        archive = blob.getvalue()
        route = "/archives/%s-%s.tgz" % (name, version)
        self.server.routes[route] = archive
        digest = hashlib.sha512(archive if bad != "integrity" else b"bad").digest()
        meta["dist"] = dict(tarball=self.registry[:-5] + route,
                            integrity="sha512-" + base64.b64encode(digest).decode())
        doc = self.server.routes.setdefault("/npm/" + name, {"versions": {}, "dist-tags": {}})
        doc["versions"][version] = meta
        if tag:
            doc["dist-tags"][tag] = version
        return meta

    def invoke(self, *args, status=0, root=None, cache=None, binary=BINARY):
        env = dict(os.environ, GELATO_REGISTRY=self.registry, GELATO_CACHE_DIR=str(cache or self.cache),
                   GELATO_NO_CACHE="1", PATH="")
        result = subprocess.run([binary, *args], env=env, cwd=root or self.root,
                                capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return (result.stdout if status == 0 else result.stderr).strip()

    def write(self, **data):
        self.manifest.write_text(json.dumps(data), encoding="utf-8")

    def read(self, path):
        return json.loads(path.read_text(encoding="utf-8"))


class InstallTests(RegistryCase):
    def test_add_remove_and_run(self):
        self.publish("leaf", "1.0.0")
        self.publish("@shop/menu", "2.1.0", {"leaf": "^1"}, code='module.exports = require("leaf")')
        self.publish("tool", "1.0.0")
        self.invoke("add", "@shop/menu")
        self.invoke("add", "-D", "-E", "tool")
        self.assertEqual(self.read(self.manifest), {
            "private": True, "dependencies": {"@shop/menu": "^2.1.0"}, "devDependencies": {"tool": "1.0.0"}
        })
        (self.root / "main.ts").write_text('import m from "@shop/menu"; console.log(m, require("tool"))')
        self.assertEqual(self.invoke("main.ts"), "1.0.0 1.0.0")
        (self.modules / "@shop/keep").mkdir()
        self.invoke("remove", "--offline", "@shop/menu")
        self.assertFalse((self.modules / "@shop/menu").exists())
        self.assertFalse((self.modules / "leaf").exists())
        self.assertTrue((self.modules / "@shop/keep").is_dir())
        self.assertEqual(list(self.read(self.lock)["packages"]), ["tool@1.0.0"])

    def test_semver_tags_aliases_and_prerelease(self):
        for version in ["0.2.3", "0.2.9", "0.3.0", "1.0.0", "1.1.4", "1.2.0", "2.0.0"]:
            self.publish("lib", version)
        self.publish("lib", "3.0.0-rc.1", tag="next")
        self.invoke("add", "lib", "beta@npm:lib@next", "small@npm:lib@^0.2.3",
                    "patch@npm:lib@~1.1.0", "range@npm:lib@>=1.0 <1.2 || 0.3.x",
                    "star@npm:lib@*", "dash@npm:lib@1.0 - 1.2")
        for name, version in {"lib": "2.0.0", "beta": "3.0.0-rc.1", "small": "0.2.9",
                              "patch": "1.1.4", "range": "1.1.4", "star": "2.0.0", "dash": "1.2.0"}.items():
            self.assertEqual(self.read(self.modules / name / "package.json")["version"], version)
        self.assertEqual(self.server.requests.count("/npm/lib"), 1)
        self.assertIn("No matching version", self.invoke("add", "lib@^8", status=1))

    def test_hoist_conflicting_versions_and_cycles(self):
        self.publish("leaf", "1.0.0")
        self.publish("leaf", "2.0.0")
        self.publish("a", "1.0.0", {"leaf": "1.x", "b": "^1"}, code='module.exports = require("leaf")')
        self.publish("b", "1.0.0", {"leaf": "^2", "a": "*"}, code='module.exports = require("leaf")')
        self.write(name="demo", dependencies={"leaf": "^2", "a": "*", "b": "1"})
        before = self.manifest.read_bytes()
        self.invoke("install")
        self.assertEqual(self.manifest.read_bytes(), before)
        self.assertTrue((self.modules / "a/node_modules/leaf/index.js").exists())
        self.assertFalse((self.modules / "b/node_modules/leaf").exists())
        (self.root / "main.cjs").write_text('console.log(require("a"), require("b"), require("leaf"))')
        self.assertEqual(self.invoke("main.cjs"), "1.0.0 2.0.0 2.0.0")

    def test_offline_and_frozen_lockfile(self):
        self.publish("xlib", "1.0.0")
        self.write(dependencies={"xlib": "^1"})
        self.invoke("install", "--frozen-lockfile", status=1)
        self.invoke("install")
        saved = self.lock.read_bytes()
        self.publish("xlib", "1.4.0")
        self.server.requests.clear()
        shutil.rmtree(self.modules)
        self.invoke("install", "--frozen-lockfile")
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.lock.read_bytes(), saved)
        self.assertEqual(self.read(self.modules / "xlib/package.json")["version"], "1.0.0")
        self.write(dependencies={"xlib": "1.4.0"})
        self.assertIn("frozen", self.invoke("install", "--frozen-lockfile", status=1))
        self.assertEqual(self.lock.read_bytes(), saved)
        self.assertEqual(self.server.requests, [])
        self.invoke("install")
        self.assertNotEqual(self.lock.read_bytes(), saved)

    def test_global_cache_shared_between_projects(self):
        self.publish("lib", "1.0.0")
        self.invoke("add", "lib")
        second = self.temp / "second"
        second.mkdir()
        self.server.requests.clear()
        self.invoke("add", "--offline", "lib", root=second)
        self.assertEqual((second / "gelato.lock").read_bytes(), self.lock.read_bytes())
        self.assertEqual(len(list(self.cache.rglob("*.tgz"))), 1)
        self.invoke("install", "--offline", cache=self.temp / "empty", status=1)
        self.assertEqual(self.server.requests, [])

    def test_frozen_cold_cache_downloads_only_locked_tarballs(self):
        self.publish("lib", "1.0.0")
        self.invoke("add", "lib")
        self.server.requests.clear()
        self.invoke("install", "--frozen-lockfile", cache=self.temp / "cold")
        self.assertEqual(self.server.requests, ["/archives/lib-1.0.0.tgz"])

    def test_integrity_and_failed_changes(self):
        self.publish("ok", "1.0.0")
        self.invoke("add", "ok")
        before = self.lock.read_bytes(), self.manifest.read_bytes()
        self.publish("wrong", "1.0.0", bad="integrity")
        self.assertIn("integrity", self.invoke("add", "wrong", status=1))
        self.invoke("remove", "ok", "unknown", status=1)
        self.assertEqual(before, (self.lock.read_bytes(), self.manifest.read_bytes()))
        self.assertFalse((self.modules / "wrong").exists())
        self.assertTrue((self.modules / "ok/index.js").exists())
        archive = next(self.cache.rglob("*.tgz"))
        archive.write_bytes(b"damaged")
        self.assertIn("integrity", self.invoke("install", "--offline", status=1))
        self.invoke("install")
        self.assertNotEqual(archive.read_bytes(), b"damaged")

    def test_identical_dot_segments(self):
        payload = "const label = 'gelato'\n" * 600
        self.publish("dotted", "1.0.0", files={"./dist/item.js": payload, "dist/item.js": payload})
        self.invoke("add", "dotted")
        self.assertEqual((self.modules / "dotted/dist/item.js").read_text(), payload)

    def test_normalized_conflicts_are_rejected(self):
        payload = "a" * 9000
        self.publish("conflict", "1.0.0", files={"dist/item.js": payload, "dist/./item.js": payload[:-1] + "b"})
        self.assertIn("Conflicting archive entry", self.invoke("add", "conflict", status=1))
        self.assertFalse(self.lock.exists())
        self.assertFalse(self.modules.exists())

    def test_normalized_executable_conflict(self):
        self.publish("mode", "1.0.0", files={"bin/run": "x", "./bin/run": "x"}, bad="mode")
        self.assertIn("Conflicting archive entry", self.invoke("add", "mode", status=1))
        self.assertFalse(self.lock.exists())
        self.assertFalse(self.modules.exists())

    def test_unsafe_archives_are_rejected(self):
        self.publish("escape", "1.0.0", files={"../../outside": "bad"})
        self.publish("link", "1.0.0", bad="link")
        for name in ["escape", "link"]:
            self.invoke("add", name, status=1)
            self.assertFalse(self.manifest.exists())
            self.assertFalse(self.lock.exists())
            self.assertFalse((self.root / "outside").exists())
            self.assertFalse(list(self.root.glob(".gelato-*")))

    def test_development_and_optional_dependencies(self):
        self.publish("lib", "1.0.0")
        self.publish("dev", "1.0.0")
        self.publish("native", "1.0.0", extra={"os":["other"]})
        self.write(dependencies={"lib": "*"}, devDependencies={"dev": "*"}, optionalDependencies={"native": "*"})
        self.invoke("install", "--production")
        self.assertFalse((self.modules / "dev").exists())
        self.assertFalse((self.modules / "native").exists())
        self.assertFalse(any("dev-" in req or "native-" in req for req in self.server.requests))
        saved = self.lock.read_bytes()
        self.invoke("install", "--frozen-lockfile")
        self.assertTrue((self.modules / "dev/index.js").exists())
        self.invoke("install", "--prod", "--offline")
        self.assertFalse((self.modules / "dev").exists())
        self.assertEqual(self.lock.read_bytes(), saved)

    def test_missing_optional_has_a_stable_lock_entry(self):
        self.publish("lib", "1.0.0", extra={"optionalDependencies": {"missing": "1"}})
        self.invoke("add", "lib")
        self.assertEqual(self.read(self.lock)["skipped"], ["missing@1"])
        self.server.requests.clear()
        self.invoke("install", "--offline", "--frozen-lockfile")
        self.assertEqual(self.server.requests, [])
        self.invoke("add", "missing@1", status=1)

    @unittest.skipIf(os.name == "nt", "POSIX bin links")
    def test_bin_links_are_relative_and_removed(self):
        self.publish("@demo/hello", "1.0.0", extra={"bin": {"say-hi": "./cli.cjs"}},
                     files={"cli.cjs": '#!/usr/bin/env node\nconsole.log("hi")'})
        self.invoke("add", "@demo/hello")
        link = self.modules / ".bin/say-hi"
        self.assertTrue(link.is_symlink())
        self.assertFalse(os.path.isabs(os.readlink(link)))
        self.assertTrue(os.access(link, os.X_OK))
        self.assertEqual(self.invoke(link), "hi")
        self.invoke("install", "--offline")
        self.assertEqual(self.invoke(link), "hi")
        self.invoke("remove", "@demo/hello")
        self.assertFalse(link.is_symlink())

    def test_peer_dependencies(self):
        self.publish("host", "1.2.0")
        self.publish("host", "2.0.0")
        self.publish("plugin", "1.0.0", extra={
            "peerDependencies": {"host": "^1", "absent": "*"},
            "peerDependenciesMeta": {"absent": {"optional": True}},
        })
        self.invoke("add", "plugin")
        self.assertEqual(self.read(self.modules / "host/package.json")["version"], "1.2.0")
        self.assertIn("peer dependency", self.invoke("add", "host@2", status=1))
        self.assertEqual(self.read(self.modules / "host/package.json")["version"], "1.2.0")

    def test_legacy_shasum_and_ignored_install_script(self):
        meta = self.publish("legacy", "1.0.0", extra={"scripts": {"postinstall": "exit 19"}})
        del meta["dist"]["integrity"]
        meta["dist"]["shasum"] = hashlib.sha1(self.server.routes["/archives/legacy-1.0.0.tgz"]).hexdigest()
        self.invoke("install", "legacy")
        self.assertTrue(self.read(self.lock)["packages"]["legacy@1.0.0"]["integrity"].startswith("sha1-"))

    def test_concurrent_projects(self):
        self.publish("lib", "1.0.0")
        roots = [self.temp / f"project-{i}" for i in range(3)]
        for root in roots:
            root.mkdir()
        with ThreadPoolExecutor(max_workers=3) as pool:
            list(pool.map(lambda root: self.invoke("add", "lib", root=root), roots))
        self.assertEqual(len(list(self.cache.rglob("*.tgz"))), 1)
        self.assertEqual(len({(root / "gelato.lock").read_bytes() for root in roots}), 1)

    def test_unmanaged_paths_and_cli_errors(self):
        self.publish("@foo/one", "1.0.0")
        self.modules.mkdir()
        other = self.temp / "external"
        other.mkdir()
        (self.modules / "@foo").symlink_to(other, target_is_directory=True)
        self.invoke("add", "@foo/one", status=1)
        self.assertFalse(list(other.iterdir()))
        for invalid in [("add", "../bad"), ("remove", "@s/.."), ("add", "--bogus"),
                        ("install", "--registry"), ("remove",), ("add", "-D", "-O", "lib")]:
            self.invoke(*invalid, status=2)
        self.assertIn("--frozen-lockfile", self.invoke("install", "--help"))
        self.assertFalse(self.manifest.exists())

    def test_invalid_manifest_or_lock(self):
        self.write(dependencies={"bad": "file:../bad"})
        self.invoke("install", status=1)
        self.write(dependencies={"bad": False})
        self.invoke("install", status=1)
        self.write(dependencies={})
        self.lock.write_text("{bad")
        self.invoke("install", status=1)
        self.assertEqual(self.lock.read_text(), "{bad")
        self.assertEqual(self.server.requests, [])

    def test_standalone_install_and_execute(self):
        self.publish("lib", "1.2.3")
        binary = self.temp / BINARY.name
        shutil.copy2(BINARY, binary)
        self.invoke("add", "lib", binary=binary)
        (self.root / "main.ts").write_text('import lib from "lib"; console.log(lib)')
        self.assertEqual(self.invoke("main.ts", binary=binary), "1.2.3")
        self.invoke("remove", "lib", binary=binary)
        self.assertFalse((self.modules / "lib").exists())


if __name__ == "__main__":
    unittest.main()
