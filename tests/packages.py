"""在隔离的本地项目中测试 npm 包、CommonJS、React 和单文件发布。"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from textwrap import dedent

BINARY = Path(sys.argv.pop(1)).resolve()
PROJECT = Path(__file__).resolve().parents[1]


class Packages(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gelato 模块 ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(dedent(text).lstrip(), encoding="utf-8")
        return file

    def package(self, name, **fields):
        return self.write(f"node_modules/{name}/package.json", json.dumps(dict(name=name, **fields)))

    def invoke(self, *args, binary=BINARY, success=True, **env):
        config = dict(os.environ, NODE_ENV="production", GELATO_NO_CACHE="1")
        config.update(env)
        result = subprocess.run([binary, *args], cwd=self.root, timeout=15,
                                capture_output=True, encoding="utf-8", env=config)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return (result.stdout if success else result.stderr).strip().splitlines()

    def test_scoped_package_exports_imports_and_self(self):
        self.package("@shop/menu", type="module", exports={
            ".": {"import": "./esm.js", "require": "./index.cjs"},
            "./item/*": "./src/*.js", "./private": None,
        }, imports={"#price": "./price.js"})
        self.write("node_modules/@shop/menu/esm.js", """
            import { name } from "@shop/menu/item/tea"
            import price from "#price"
            export default name + price
        """)
        self.write("node_modules/@shop/menu/price.js", "export default 5")
        self.write("node_modules/@shop/menu/src/tea.js", 'export const name = "tea"')
        self.write("node_modules/@shop/menu/index.cjs", 'module.exports = "require"')
        self.write("node_modules/@shop/menu/private.js", "export default false")
        entry = self.write("sub/main.ts", """
            import menu from "@shop/menu"
            import {createRequire} from "node:module"
            const require = createRequire(import.meta.url)
            console.log(menu, require("@shop/menu"), (await import("@shop/menu/item/tea")).name)
            try { require("@shop/menu/private") } catch (err) { console.log(err.code) }
            try { await import("@shop/menu/price.js") } catch (err) {
              console.log(err.message.includes("not exported"))
            }
        """)
        self.assertEqual(self.invoke(entry), ["tea5 require tea", "ERR_PACKAGE_PATH_NOT_EXPORTED", "true"])

    def test_main_module_index_and_nested_dependencies(self):
        self.write("package.json", '{"type":"module"}')
        self.package("dual", main="./c.js", module="./e.mjs")
        self.write("node_modules/dual/e.mjs", 'export default "esm"')
        self.write("node_modules/dual/c.js", 'module.exports = require("value")')
        self.write("node_modules/dual/node_modules/value/index.js", 'module.exports = "nested"')
        self.write("node_modules/value/index.js", 'module.exports = "root"')
        self.write("local/package.json", '{"type":"commonjs", "main":"src"}')
        self.write("local/src.js", 'module.exports = "local"')
        entry = self.write("main.js", """
            import dual from "dual"
            import {createRequire} from "module"
            const require = createRequire(import.meta.url)
            console.log(dual, require("dual"), require("value"), require("./local"))
            try { require("missing") } catch (e) { console.log(e.code) }
        """)
        self.assertEqual(self.invoke(entry), ["esm nested root local", "MODULE_NOT_FOUND"])

    def test_commonjs_globals_cache_and_cycles(self):
        self.write("a.cjs", """
            exports.ready = false
            const b = require("./b")
            exports.ready = true
            exports.saw = b.saw
            exports.parent = module.parent === require.main
        """)
        self.write("b.js", 'exports.saw = require("./a.cjs").ready')
        self.write("counter.cjs", """
            global.count = (global.count || 0) + 1
            if (global.count === 1) throw Error("retry")
            module.exports = global.count
        """)
        entry = self.write("main.cjs", """
            #!/usr/bin/env gelato
            const path = require("node:path")
            const a = module.require("./a")
            const file = require.resolve("./a.cjs")
            console.log(module === require.main, module.loaded, __dirname === path.dirname(__filename),
                        path.basename(file), this === exports)
            console.log(require.cache[file].loaded, a === require("./a"), a.ready, a.saw, a.parent)
            try { require("./counter") } catch (err) { console.log(err.message) }
            console.log(require("./counter"), require("./counter"))
            delete require.cache[require.resolve("./counter")]
            console.log(require("./counter"), process.env.NODE_ENV, require("process") === process)
        """)
        self.assertEqual(self.invoke(entry), [
            "true false true a.cjs true", "true true true false true", "retry", "2 2", "3 production true"
        ])

    def test_require_in_esm_uses_the_referring_file(self):
        self.write("sub/value.json", '{"id":42}')
        self.write("sub/read.ts", 'export const read = (): number => require("./value").id')
        self.write("value.json", '{"id":17}')
        self.write("shadow.mjs", 'const require = () => 7; export const other = require()')
        entry = self.write("main.mjs", """
            import {read} from "./sub/read.ts"
            import {other} from "./shadow.mjs"
            console.log(read(), require("./value.json").id, other, require.main)
        """)
        self.assertEqual(self.invoke(entry), ["42 17 7 undefined"])
        plain = self.write("local.js", 'const require = () => "custom"; console.log(require())')
        self.assertEqual(self.invoke(plain), ["custom"])

    def test_commonjs_facades_and_identity(self):
        self.write("base.cjs", """
            module.exports = { name: "tea", total(n) { return n * 5 } }
            Object.defineProperty(module.exports, "size", { value: 42 })
            module.exports.extra = "extra"
        """)
        self.write("proxy.js", 'module.exports = require("./base")')
        entry = self.write("main.mjs", """
            import item, {name, total, size, extra} from "./proxy.js"
            import {createRequire} from "node:module"
            const r = createRequire(import.meta.url)
            console.log(item === r("./base"), item === (await import("./base.cjs")).default)
            item.name = "coffee"
            console.log(name, total(4), size, extra, r("./proxy").name)
        """)
        self.assertEqual(self.invoke(entry), ["true true", "tea 20 42 extra coffee"])

    def test_json_and_cached_import_attributes(self):
        self.write("meta.json", '\ufeff{"id": 7, "__proto__": 42}')
        entry = self.write("main.mjs", """
            import data from "./meta.json" with { type: "json" }
            import {createRequire} from "node:module"
            const r = createRequire(new URL(import.meta.url))
            console.log(data.id, data.__proto__, data === r("./meta.json"))
            for (const [path, type] of [["./meta.json", "css"],["node:path", "json"]]) {
              try { await import(path, { with: {type} }) }
              catch(e) { console.log(e.message.includes("Unsupported import attribute")) }
            }
        """)
        self.assertEqual(self.invoke(entry), ["7 42 true", "true", "true"])

    def test_require_esm_sync_dynamic_and_tla(self):
        self.write("value.mts", 'export const answer: number = 42')
        self.write("async.mjs", 'globalThis.started = true; export default await 73')
        self.write("middle.mjs", 'export { default } from "./async.mjs"')
        entry = self.write("main.cjs", """
            const sync = require("./value.mts")
            try { require("./middle.mjs") }
            catch (e) { console.log(e.code, globalThis.started) }
            import("./value.mts").then(async ns => {
              console.log(sync === ns, sync.answer, (await import("./middle.mjs")).default)
            })
        """)
        self.assertEqual(self.invoke(entry), ["ERR_REQUIRE_ASYNC_MODULE undefined", "true 42 73"])

    def test_link_failure_does_not_evaluate_commonjs(self):
        self.write("side.cjs", 'throw Error("executed too early")')
        entry = self.write("main.mjs", 'import "./side.cjs"; import "nonexistent-package"')
        error = "\n".join(self.invoke(entry, success=False))
        self.assertIn("nonexistent-package", error)
        self.assertNotIn("executed too early", error)

    def test_file_url_round_trip(self):
        entry = self.write("菜单 #%.mjs", """
            import {fileURLToPath, pathToFileURL} from "node:url"
            import {createRequire} from "node:module"
            const require = createRequire(fileURLToPath(import.meta.url))
            const file = new URL("./item.cjs", import.meta.url)
            console.log(pathToFileURL(fileURLToPath(import.meta.url)).href === import.meta.url,
                        fileURLToPath(file) === require.resolve("./item"),
                        require("url").URL === URL, require("./item"))
        """)
        self.write("item.cjs", "module.exports = 7")
        self.assertEqual(self.invoke(entry), ["true true true 7"])

    def test_react_hooks_context_and_html(self):
        entry = self.write("index.tsx", """
            import React, { createContext, useContext, useState } from "react"
            import { renderToString, renderToStaticMarkup } from "react-dom/server"
            const Shop = createContext("")
            function Title({ n }: {n: number}) {
              const [label] = useState(useContext(Shop) + n)
              return <b className="title">{label}</b>
            }
            const page = <Shop.Provider value="<Tea>"><Title n={3} /></Shop.Provider>
            console.log(React.version, React.isValidElement(page))
            console.log(renderToString(page))
            console.log(renderToStaticMarkup(page))
        """)
        html = '<b class="title">&lt;Tea&gt;3</b>'
        expected = ["19.3.1 true", html, html]
        self.assertEqual(self.invoke(entry), expected)
        self.write("tsconfig.json", '{"compilerOptions":{"jsx":"react-jsxdev"}}')
        self.assertEqual(self.invoke(entry), expected)

    def test_react_development_mode_and_cache(self):
        self.package("react", exports={"./jsx-runtime": "./prod.cjs", "./jsx-dev-runtime": "./dev.cjs"})
        self.write("node_modules/react/prod.cjs", 'exports.jsx = () => "production"')
        self.write("node_modules/react/dev.cjs", 'exports.jsxDEV = () => "development"')
        self.write("tsconfig.json", '{"compilerOptions":{"jsx":"react-jsxdev"}}')
        entry = self.write("main.jsx", "console.log(<div />)")
        for mode in ["production", "development", "production"]:
            self.assertEqual(self.invoke(entry, NODE_ENV=mode, GELATO_NO_CACHE="0",
                                         GELATO_CACHE_DIR=str(self.root / "cache")), [mode])

    def test_require_resolved_builtin(self):
        entry = self.write("main.cjs", """
            for (const name of ["react", "react/jsx-runtime", "react-dom/server", "node:path", "module"]) {
              if (require(require.resolve(name)) !== require(name)) throw Error(name)
            }
            console.log(require.resolve("node:path"), require.resolve("module"))
        """)
        self.assertEqual(self.invoke(entry), ["node:path module"])

    def test_react_suspense_stream(self):
        entry = self.write("app.jsx", """
            import { Suspense, use } from "react"
            import { renderToReadableStream } from "react-dom/server"
            let ready
            const data = new Promise(resolve => ready = resolve)
            function Item() { return <b>{use(data)}</b> }
            const stream = await renderToReadableStream(
              <section><Suspense fallback={<i>wait</i>}><Item /></Suspense></section>
            )
            const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
            const first = await reader.read()
            console.log(first.value.includes("<i>wait</i>"))
            ready("done")
            let rest = ""
            for (;;) {
              const {value, done} = await reader.read()
              if (done) break
              rest += value
            }
            await stream.allReady
            console.log(rest.includes("<b>done</b>"))
        """)
        self.assertEqual(self.invoke(entry), ["true", "true"])

    def test_local_react_and_renderer_share_hooks(self):
        # 只提供 React。内嵌 React DOM 必须和项目使用同一个实例。
        root = self.package("react", main="index.js").parent
        shutil.copyfile(PROJECT / "bridge/vendor/react/react.production.js", root / "index.js")
        entry = self.write("main.cjs", """
            const {createElement, useState} = require("react")
            const {renderToStaticMarkup} = require("react-dom/server")
            function App() { return createElement("b", null, useState(42)[0]) }
            console.log(require.resolve("react").endsWith("index.js"), renderToStaticMarkup(createElement(App)))
        """)
        self.assertEqual(self.invoke(entry), ["true <b>42</b>"])

    def test_prefer_local_packages_and_respect_exports(self):
        self.package("react", exports={".": "./index.cjs"})
        self.write("node_modules/react/index.cjs", 'module.exports = {version: "local"}')
        self.package("react-dom", exports={"./server": {"edge-light": "./edge.js", "default": "./other.js"}})
        self.write("node_modules/react-dom/edge.js", 'exports.version = "edge"')
        entry = self.write("main.mjs", """
            import React from "react"
            import {version} from "react-dom/server"
            console.log(React.version, version)
            try { await import("react/jsx-runtime") }
            catch(e) { console.log(e.message.includes("not exported")) }
        """)
        self.assertEqual(self.invoke(entry), ["local edge", "true"])

    def test_single_executable_without_node_or_vendor_tree(self):
        binary = self.root / BINARY.name
        shutil.copy2(BINARY, binary)
        entry = self.write("main.tsx", """
            import {renderToStaticMarkup} from "react-dom/server"
            console.log(renderToStaticMarkup(<h1>Gelato</h1>))
        """)
        self.assertEqual(self.invoke(entry, binary=binary, PATH=""), ["<h1>Gelato</h1>"])
        notices = "\n".join(self.invoke("--licenses", binary=binary, PATH=""))
        self.assertIn("React DOM 19.3.1", notices)
        self.assertIn("oxc_resolver", notices)

    def test_examples(self):
        examples = PROJECT / "examples"
        self.assertEqual(self.invoke(examples / "commonjs/main.cjs"), ["Hello, Gelato! main.cjs true"])
        html = self.invoke(examples / "react/main.tsx")[0]
        self.assertIn("Gelato 🍨 · 今日菜单", html)
        self.assertIn("海盐 &amp; 焦糖", html)


if __name__ == "__main__":
    unittest.main()
