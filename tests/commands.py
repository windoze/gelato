"""只使用临时项目、隔离仓库和当前 Gelato 可执行文件。"""
import json
import shutil
import unittest
from install import RegistryCase


class CommandTests(RegistryCase):
    def member(self, directory, name, **fields):
        d = self.root / directory
        d.mkdir(parents=True, exist_ok=True)
        data = {"name":name, "version":"1.0.0", **fields}
        (d/"package.json").write_text(json.dumps(data))
        return d

    def test_init_and_files(self):
        self.invoke("init", "-y", "--name", "shop")
        self.assertEqual(self.read(self.manifest)["name"], "shop")
        self.assertIn("start", self.invoke("run"))
        self.assertEqual(self.invoke("run", "start"), "Hello, Gelato!")
        self.assertEqual(self.invoke("run", "index.ts"), "Hello, Gelato!")
        self.invoke("init", status=1)
        self.invoke("init", "other")
        self.assertTrue((self.root / "other/package.json").exists())

    def test_run_scripts(self):
        self.write(name="app", scripts={"pretest":"echo pre", "test":"gelato args.ts",
            "posttest":"echo post", "fail":"exit 23", "postfail":"echo should-not-run"})
        (self.root / "args.ts").write_text('console.log(JSON.stringify(Gelato.args))')
        args = ["one word", "--option", "$(echo dangerous)", "'quoted'", "; exit 8"]
        out = self.invoke("run", "test", "--", *args).splitlines()
        self.assertEqual((out[0], out[-1]), ("pre", "post"))
        self.assertEqual(json.loads(out[1]), args)
        self.assertEqual(self.invoke("run", "fail", status=23), "")
        self.assertEqual(self.invoke("run", "--if-present", "none"), "")
        self.invoke("run", "none", status=1)

    def test_inline_scripts_without_node(self):
        self.write(name="shop", scripts={
            "check": """node -e 'console.log(process.env.npm_package_name, process.argv[1], require("./value.cjs"))'""",
            "version": """node -p 'require("./package.json").name'""",
        })
        (self.root / "value.cjs").write_text("module.exports = 42")
        self.assertEqual(self.invoke("run", "check", "two words"), "shop two words 42")
        self.assertEqual(self.invoke("run", "version"), "shop")
        self.assertEqual(self.invoke("--eval", 'import n from "./value.cjs"; console.log(await Promise.resolve(n))'), "42")
        self.assertEqual(self.invoke("--print", "6 * 7"), "42")
        self.invoke("-e", "process.exitCode=9", status=9)
        self.invoke("-e", status=2)
        self.assertEqual({p.name for p in self.root.iterdir()}, {"package.json","value.cjs"})

    def test_x_local_and_script_path(self):
        self.publish("tool", "1.0.0", extra={"bin": {"greet": "main.js"}},
                     files={"main.js": '#!/usr/bin/env node\nconsole.log("hello", ...Gelato.args)'})
        self.write(scripts={"start": "greet"})
        self.invoke("add", "tool")
        self.server.requests.clear()
        self.assertEqual(self.invoke("x", "greet", "A B"), "hello A B")
        self.assertEqual(self.invoke("run", "start", "gelato"), "hello gelato")
        self.assertEqual(self.invoke("x", "--no-install", "tool", "--flag"), "hello --flag")
        self.invoke("x", "--no-install", "absent", status=1)
        self.assertEqual(self.server.requests, [])

    def test_x_ephemeral_and_offline(self):
        self.publish("@shop/tools", "1.1.0", {"lib":"*"}, extra={"bin":{"say":"say.cjs"}},
            files={"say.cjs": 'console.log(require("lib"), ...Gelato.args)'})
        self.publish("lib", "1.0.0")
        self.assertEqual(self.invoke("x", "@shop/tools@^1", "a"), "1.0.0 a")
        self.server.requests.clear()
        self.assertEqual(self.invoke("x","--offline","-p","@shop/tools@1.1.0","say","b"),"1.0.0 b")
        self.assertEqual(self.server.requests, [])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_updates(self):
        for name in ["a","b"]:
            self.publish(name, "1.0.0")
        self.invoke("add","a","b")
        original = self.manifest.read_bytes()
        for name in ["a","b"]:
            self.publish(name,"1.2.0")
            self.publish(name,"2.0.0")
        self.invoke("update","a")
        self.assertEqual(self.manifest.read_bytes(),original)
        self.assertEqual(set(self.read(self.lock)["packages"]), {"a@1.2.0","b@1.0.0"})
        self.invoke("update")
        self.assertEqual(set(self.read(self.lock)["packages"]), {"a@1.2.0","b@1.2.0"})
        self.invoke("update","--latest","b")
        self.assertEqual(self.read(self.manifest)["dependencies"], {"a":"^1.0.0","b":"^2.0.0"})
        self.invoke("install","--offline","--frozen-lockfile")

    def test_local_workspace_and_frozen(self):
        self.write(workspaces={"packages":["packages/*","!packages/ignore"]})
        d = self.member("packages/lib", "@scope/lib", main="main.ts", scripts={"build":"echo lib"})
        (d/"main.ts").write_text('export const n: number = 42')
        app = self.member("packages/app","app", scripts={"build":"echo app","start":"gelato app.ts"})
        self.member("packages/ignore","ignored")
        (app/"app.ts").write_text('import {n} from "@scope/lib"; console.log(n)')
        self.invoke("add","@scope/lib@workspace:^",root=app)
        self.assertEqual((self.modules/"@scope/lib").resolve(),d.resolve())
        self.assertFalse((self.modules/"ignored").exists())
        self.assertEqual(self.invoke("run","--workspaces","build"),"lib\napp")
        self.assertEqual(self.invoke("run","-w","app","start"),"42")
        self.assertEqual(self.invoke("run","start",root=app),"42")
        self.assertFalse((app/"gelato.lock").exists())
        self.invoke("install","--frozen-lockfile","--offline",root=d)
        self.member("packages/lib","@scope/lib",version="2.0.0",main="main.ts")
        self.invoke("install","--frozen-lockfile",status=1)
        self.assertEqual(self.server.requests, [])

    def test_workspace_conflicts_and_remove(self):
        self.publish("lib","1.0.0")
        self.publish("lib","2.0.0")
        self.write(workspaces=["packages/**"],dependencies={"lib":"1"})
        app=self.member("packages/frontend/app","app")
        self.invoke("add","-w","app","lib@2")
        self.assertEqual(self.read(app/"node_modules/lib/package.json")["version"],"2.0.0")
        self.assertEqual(self.read(self.modules/"lib/package.json")["version"],"1.0.0")
        self.publish("lib","2.1.0")
        self.invoke("update","-w","app")
        self.assertEqual(self.read(app/"node_modules/lib/package.json")["version"],"2.1.0")
        self.invoke("remove","lib",root=app)
        self.assertFalse((app/"node_modules/lib").exists())
        self.assertTrue((self.modules/"lib/index.js").exists())
        shutil.rmtree(app)
        self.invoke("install","--offline")
        self.assertFalse((self.modules/"app").is_symlink())

    def test_local_workspace_bin(self):
        self.write(workspaces=["apps/*"], scripts={"test":"shop-greet"})
        lib = self.member("apps/tool's shop", "@shop/tool", bin={"shop-greet":"cli.js"})
        (lib/"cli.js").write_text('console.log("workspace",process.argv[2])')
        before = (lib / "cli.js").stat().st_mode
        self.invoke("install")
        self.assertEqual(self.invoke("x","--no-install","shop-greet","tea"),"workspace tea")
        self.assertEqual(self.invoke("run", "test", "ice tea"), "workspace ice tea")
        self.assertEqual((lib / "cli.js").stat().st_mode, before)
        self.assertEqual(self.server.requests, [])

    def test_bad_workspace_is_not_a_registry_request(self):
        self.write(workspaces=["packages/*"],dependencies={"abc":"workspace:^2"})
        self.member("packages/lib","abc")
        self.invoke("install",status=1)
        self.member("packages/dup","abc")
        self.invoke("install",status=1)
        self.assertFalse(self.lock.exists())
        self.assertEqual(self.server.requests, [])


if __name__ == "__main__":
    unittest.main()
