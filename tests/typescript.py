"""用真实可执行文件和隔离的项目/缓存目录验证模块加载及 Oxc。"""

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from textwrap import dedent

BINARY = Path(sys.argv.pop(1)).resolve()
EXAMPLE = Path(__file__).resolve().parents[1] / "examples/typescript/main.tsx"


class TypeScriptTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gelato ts ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = self.root / "cache"

    def write(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(dedent(text).lstrip(), encoding="utf-8")
        return file

    def invoke(self, *args, status=0, debug=False, binary=BINARY, **env):
        config = dict(os.environ, GELATO_CACHE_DIR=str(self.cache),
                      GELATO_NO_CACHE="0", GELATO_CACHE_DEBUG="1" if debug else "0")
        config.update(env)
        p = subprocess.run([binary, *args], cwd=self.root, env=config, capture_output=True,
                           encoding="utf-8", timeout=12)
        self.assertEqual(p.returncode, status, (p.stdout, p.stderr))
        if not debug and status == 0:
            self.assertEqual(p.stderr, "")
        return p.stdout.strip(), p.stderr

    def test_mixed_modules(self):
        self.write("普通 100%.mts", """
            export interface Pair<T> { first: T, second: T }
            export enum Kind { Ice = "🍨" }
            export class Product<T> { constructor(public name: T) {} }
            export namespace Prices { export const price = 7 }
            globalThis.loads = (globalThis.loads ?? 0) + 1
        """)
        self.write("plain.js", "export const twice = n => n * 2")
        self.write("entry.ts", """
            import { Kind, Product, Prices } from "./普通%20100%25.mts"
            import { twice } from "./plain"
            import type { Missing } from "./does-not-exist"
            const item: Product<string> = new Product(Kind.Ice)
            const other = await import("./普通 100%25.mjs")
            console.log(item.name, other.Kind === Kind, loads, twice(Prices.price), Gelato.args[0])
        """)
        self.write("start.js", 'await import("./entry.js")')
        for entry in ["entry.ts", "start.js"]:
            self.assertEqual(self.invoke("run", entry, "--no-cache")[0], "🍨 true 1 14 --no-cache")

    def test_tsx_jsx_and_fragment(self):
        self.write("view.jsx", """
            export default function View({title}) {
              return <><label htmlFor="msg">{title}</label><br/></>
            }
        """)
        self.write("index.tsx", """
            import {renderToString} from "gelato:jsx"
            import View from "./view.jsx"
            const result: unknown = <div className="card"><View title={"<🍨> &"} /></div>
            console.log(renderToString(result))
        """)
        self.assertEqual(self.invoke("index.tsx")[0],
                         '<div class="card"><label for="msg">&lt;🍨&gt; &amp;</label><br></div>')

    def test_tsconfig_inheritance_aliases_and_helpers(self):
        self.write("settings/base.json", """
            {
              // 这些路径相对定义它们的文件
              "compilerOptions": {
                "baseUrl": "../lib", "target": "ES2017",
                "paths": {"app/*": ["missing/*", "common/*"], "app/price": ["price"]},
                "experimentalDecorators": true, "emitDecoratorMetadata": true,
              },
            }
        """)
        self.write("tsconfig.json", '{"extends":"./settings/base", "compilerOptions":{"jsx":"react-jsxdev"}}')
        self.write("lib/price.ts", "export const price: number = 42")
        self.write("lib/common/title/index.ts", "export const title = 'item'")
        self.write("lib/name.ts", "export const name = 'gelato'")
        self.write("src/deep/main.tsx", """
            import { price } from "app/price"
            import { title } from "app/title"
            import { name } from "name"
            import { renderToString } from "gelato:jsx"
            function decorate(ctor: any) { ctor.title = title }
            @decorate
            class Stock {
              #n = price
              get value() { return this.#n }
            }
            console.log(Stock.title, renderToString(<b>{name}:{new Stock().value}</b>))
        """)
        self.assertEqual(self.invoke("src/deep/main.tsx")[0], "item <b>gelato:42</b>")

    def test_classic_and_explicit_config(self):
        self.write("src/tsconfig.json", """
            {"compilerOptions":{"jsx":"react","jsxFactory":"h","jsxFragmentFactory":"F"}}
        """)
        self.write("override.json", """
            {"extends":["./src/tsconfig.json"],"compilerOptions":{"jsxFactory":"custom"}}
        """)
        self.write("src/main.tsx", """
            const F = "f"
            const h = (tag: string, _: unknown, child: string) => tag + child
            const custom = (...args) => "!" + h(...args)
            console.log(<><b>ok</b></>)
        """)
        self.assertEqual(self.invoke("src/main.tsx")[0], "fbok")
        for flags in [("--tsconfig", "override.json"), ("run", "--tsconfig=override.json")]:
            self.assertEqual(self.invoke(*flags, "src/main.tsx")[0], "!f!bok")

    def test_custom_jsx_import_source(self):
        self.write("tsconfig.json", """
            {"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"my-runtime",
              "paths":{"my-runtime/*":["./local/*"]}}}
        """)
        self.write("local/jsx-runtime.ts", "export function jsx(tag, props) { return tag + props.n }")
        self.write("main.jsx", 'console.log(<box n={42} />)')
        self.assertEqual(self.invoke("main.jsx")[0], "box42")

    def test_diagnostics(self):
        self.write("broken.ts", "type T = string\nconst value: = 3")
        self.write("m.ts", "import './broken.ts'")
        self.assertIn("broken.ts:2:14", self.invoke("m.ts", status=1)[1])
        self.write("types.d.ts", "export declare const x: number")
        self.assertIn("declaration file", self.invoke("types.d.ts", status=1)[1])
        self.write("tsconfig.json", '{"compilerOptions": ')
        self.assertIn("tsconfig.json", self.invoke("m.ts", status=1)[1])
        self.write("tsconfig.json", '{"extends": "./tsconfig"}')
        self.assertIn("Circular", self.invoke("m.ts", status=1)[1])
        self.assertIn("absent.json", self.invoke("--tsconfig", "absent.json", "m.ts", status=1)[1])
        self.assertIn("Usage", self.invoke("--tsconfig", status=2)[1])

    def test_mapped_stack_on_cold_and_warm_runs(self):
        self.write("boom.ts", """
            interface Details {
              reason: string
            }

            export function fail(arg: Details): never {
              throw new Error(arg.reason)
            }
        """)
        self.write("start.ts", """
            import { fail } from "./boom"
            type A = string
            const msg: A = "boom"
            try { fail({reason: "caught"}) } catch (error) { console.log(error.stack) }
            fail({reason: msg})
        """)
        for state in ["miss", "hit"]:
            out, err = self.invoke("start.ts", status=1, debug=True)
            self.assertEqual(err.count(f"cache {state} "), 2)
            self.assertIn("boom.ts:6:9", out)
            self.assertIn("start.ts:4:7", out)
            self.assertIn("boom.ts:6:9", err)
            self.assertIn("start.ts:5:1", err)
        self.write("timer.ts", "type A = string\n\nsetTimeout(() => { throw Error('timer') }, 0)")
        self.assertIn("timer.ts:3:", self.invoke("timer.ts", status=1)[1])

    def test_source_map_api_and_inline_output(self):
        self.write("tsconfig.json", '{"compilerOptions":{"inlineSourceMap":true,"inlineSources":true}}')
        source = 'type T = number\nconsole.log(JSON.stringify(Gelato.sourceMap(import.meta.url)))'
        self.write("map.ts", source)
        result = json.loads(self.invoke("map.ts")[0])
        self.assertEqual(result["version"], 3)
        self.assertTrue(result["sources"][0].endswith("/map.ts"))
        self.assertEqual(result["sourcesContent"], [source])
        self.assertTrue(result["mappings"])
        cached = next(self.cache.rglob("*.cache"))
        code = json.loads(cached.read_bytes()[32:])["code"]
        self.assertEqual(json.loads(base64.b64decode(code.split("base64,")[-1])), result)
        self.write("tsconfig.json", '{"compilerOptions":{"sourceMap":false}}')
        self.assertEqual(self.invoke("map.ts")[0], "null")

    def test_cache_invalidation_and_recovery(self):
        self.write("base.json", '{"compilerOptions":{"jsxFactory":"a","jsx":"react"}}')
        self.write("tsconfig.json", '{"extends":"./base.json"}')
        src = 'const a=()=>"a",b=()=>"b"; console.log(<p/>,1)'
        file = self.write("main.tsx", src)

        def check(expected, state):
            out, err = self.invoke("main.tsx", debug=True)
            self.assertEqual(out, expected)
            self.assertIn("cache " + state, err)

        check("a 1", "miss")
        check("a 1", "hit")
        saved = next(self.cache.rglob("*.cache"))
        saved.write_bytes(b"broken")
        check("a 1", "miss")
        check("a 1", "hit")
        # 内容变更但文件长度和 mtime 保持不变。
        stamp = file.stat().st_mtime_ns
        self.write("main.tsx", src.replace(",1)", ",2)"))
        os.utime(file, ns=(stamp, stamp))
        check("a 2", "miss")
        self.write("base.json", '{"compilerOptions":{"jsxFactory":"b","jsx":"react"}}')
        check("b 2", "miss")
        check("b 2", "hit")

    def test_cache_disabled_and_unwritable(self):
        self.write("main.ts", 'const n: number = 42; console.log(n)')
        out, err = self.invoke("--no-cache", "main.ts", debug=True)
        self.assertEqual(out, "42")
        self.assertIn("cache off", err)
        self.assertEqual(self.invoke("main.ts", GELATO_NO_CACHE="1")[0], "42")
        self.assertFalse(self.cache.exists())
        self.cache.write_text("not a directory", encoding="utf-8")
        self.assertEqual(self.invoke("main.ts")[0], "42")

    def test_concurrent_processes(self):
        self.write("main.ts", 'const n: number = 42; console.log(n)')
        with ThreadPoolExecutor(max_workers=4) as pool:
            outputs = list(pool.map(lambda _: self.invoke("main.ts")[0], range(8)))
        self.assertEqual(outputs, ["42"] * 8)
        self.assertEqual(len(list(self.cache.rglob("*.cache"))), 1)
        self.assertIn("cache hit", self.invoke("main.ts", debug=True)[1])

    def test_single_file(self):
        # 将可执行文件单独复制到临时目录，禁止从 PATH 调用外部转译器。
        standalone = self.root / BINARY.name
        shutil.copy2(BINARY, standalone)
        self.write("tsconfig.json", '{"compilerOptions":{"target":"ES2017","experimentalDecorators":true}}')
        self.write("app.tsx", """
            import {renderToString} from "gelato:jsx"
            function label(ctor: any) { ctor.title = "🍨" }
            @label class Menu { #price = 42; get price() { return this.#price } }
            console.log(renderToString(<b>{Menu.title} {new Menu().price}</b>))
        """)
        out, _ = self.invoke("--no-cache", "app.tsx", binary=standalone, PATH=str(self.root))
        self.assertEqual(out, "<b>🍨 42</b>")
        self.assertFalse(self.cache.exists())
        notices = self.invoke("--licenses", binary=standalone)[0]
        for name in ["oxc 0.163.0", "@oxc-project/runtime", "web-streams-polyfill", "This license applies to all parts of V8"]:
            self.assertIn(name, notices)

    def test_example(self):
        out, _ = self.invoke(EXAMPLE)
        self.assertIn('<h1 class="title">Gelato 🍨</h1>', out)
        self.assertIn("海盐 &amp; 焦糖 · ¥22", out)


if __name__ == "__main__":
    unittest.main()
