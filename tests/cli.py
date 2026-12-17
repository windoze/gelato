"""Run with python3 tests/cli.py <path to gelato>."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BINARY = Path(sys.argv.pop(1)).resolve()
ROOT = Path(__file__).resolve().parents[1]


class CliTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="gelato test ")
        self.addCleanup(temp.cleanup)
        self.cwd = Path(temp.name)

    def script(self, source, name="main.js"):
        path = self.cwd / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(source, encoding="utf-8")
        return path

    def invoke(self, *args, status=0):
        result = subprocess.run(
            [BINARY, *args], cwd=self.cwd, capture_output=True, encoding="utf-8", timeout=8
        )
        self.assertEqual(result.returncode, status, (result.stdout, result.stderr))
        return result.stdout, result.stderr

    def test_hello(self):
        out, err = self.invoke(ROOT / "examples/hello/main.js")
        self.assertEqual(out, "Hello, Scoop!\n42\nDone\n")
        self.assertEqual(err, "")

    def test_arguments_and_streams(self):
        self.script("""
            console.log(...Gelato.args)
            console.info(true, 42, undefined, null)
            console.warn('warning')
            console.error('error')
        """)
        out, err = self.invoke("run", "main.js", "你好", "two words", "--flag")
        self.assertEqual(out, "你好 two words --flag\ntrue 42 undefined null\n")
        self.assertEqual(err, "warning\nerror\n")

    def test_cli(self):
        self.assertIn("Usage:", self.invoke("--help")[0])
        self.assertIn("gelato ", self.invoke("--version")[0])
        for args in ([], ["run"], ["--invalid"]):
            self.assertIn("Usage:", self.invoke(*args, status=2)[1])

    def test_graph(self):
        self.script("""
            import { value } from './nested/a.mjs'
            export function answer() { return 42 }
            // Re-import after the entire static cycle has finished evaluation.
            setTimeout(async () => {
                const a = await import('./nested/../nested/a.mjs')
                console.log(value, a.value, globalThis.runs)
            }, 0)
        """)
        self.script("""
            import { answer } from '../main.js'
            globalThis.runs = (globalThis.runs || 0) + 1
            export const value = await new Promise(r => setTimeout(r, 1, answer()))
        """, "nested/a.mjs")
        self.assertEqual(self.invoke("main.js"), ("42 42 1\n", ""))

    def test_stalled_cycle(self):
        self.script("""
            import './a.js'
            await import('./a.js')
        """)
        self.script("""
            import './main.js'
            await new Promise(resolve => setTimeout(resolve, 1))
        """, "a.js")
        err = self.invoke("main.js", status=1)[1]
        self.assertIn("await promise never resolved", err)
        self.assertIn("main.js:3:", err)

    def test_concurrent_import(self):
        self.script("""
            const [a, b] = await Promise.all([import('./a.js'), import('./b.js')])
            console.log(a.value, b.value, globalThis.runs)
        """)
        self.script("export { value } from './b.js'", "a.js")
        self.script("""
            globalThis.runs = (globalThis.runs || 0) + 1
            export const value = await new Promise(r => setTimeout(r, 5, 42))
        """, "b.js")
        self.assertEqual(self.invoke("main.js"), ("42 42 1\n", ""))

    def test_timers(self):
        self.script("""
            const old = setTimeout(() => console.log('wrong'), 60000)
            clearTimeout(old)
            clearTimeout(old)
            console.log('start')
            setTimeout((a, b) => {
              console.log(a + b)
              queueMicrotask(() => console.log('tick'))
              setTimeout(() => console.log('nested'), 0)
            }, 0, 20, 22)
            Promise.resolve().then(() => console.log('promise'))
            console.log('end')
        """)
        self.assertEqual(self.invoke("main.js"), ("start\nend\npromise\n42\ntick\nnested\n", ""))

    def test_clear_after_notification(self):
        self.script("""
            setTimeout(() => { clearTimeout(other); console.log('ok') }, 0)
            const other = setTimeout(() => console.log('late'), 0)
        """)
        self.assertEqual(self.invoke("main.js"), ("ok\n", ""))

    def test_import_failures(self):
        self.assertIn("missing.js", self.invoke("missing.js", status=1)[1])
        self.script("import './no-file.js'")
        err = self.invoke("main.js", status=1)[1]
        self.assertIn("no-file.js", err)
        self.assertIn("main.js", err)
        self.script("await import('not-a-package').catch(e => console.log(e.message))")
        self.assertIn("not-a-package", self.invoke("main.js")[0])

    def test_script_failures(self):
        for source, expected in [
            ("const a = ;", "SyntaxError"),
            ("throw new Error('entry failed')", "entry failed"),
            ("await Promise.reject(Error('bad await'))", "bad await"),
            ("Promise.reject(Error('unhandled'))", "unhandled"),
            ("await new Promise(() => {})", "await promise never resolved"),
            ("setTimeout(() => { throw Error('timer failed') }, 0)", "timer failed"),
        ]:
            with self.subTest(source=source):
                self.script(source)
                out, err = self.invoke("main.js", status=1)
                self.assertEqual(out, "")
                self.assertIn(expected, err)

    def test_wasm(self):
        self.script("""
            const wasm = await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]))
            console.log(wasm instanceof WebAssembly.Module)
        """)
        self.assertEqual(self.invoke("main.js"), ("true\n", ""))


if __name__ == "__main__":
    unittest.main()
