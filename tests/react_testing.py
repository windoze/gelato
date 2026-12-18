"""Exercise the published Vitest providers and real DOM packages with one Gelato binary."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from react_cli import FIXTURE


def check_app(root, clicked):
    reports = root / "coverage"
    data = json.loads((reports / "coverage-final.json").read_text())
    app = str(root.resolve() / "App.tsx")
    assert list(data) == [app], list(data)
    result = data[app]
    functions = {info["decl"]["start"]["line"]: result["f"][key]
                 for key, info in result["fnMap"].items()}
    assert set(functions) == {3, 5} and functions[3] > 0, functions
    assert functions[5] == int(clicked), functions
    assert len(result["s"]) == 3 and sum(n > 0 for n in result["s"].values()) == 2 + clicked, result
    lcov = (reports / "lcov.info").read_text().splitlines()
    for expected in ("SF:App.tsx", "FNF:2", f"FNH:{1 + clicked}"):
        assert expected in lcov, lcov
    assert "App.tsx.html" in (reports / "index.html").read_text()
    html = (reports / "App.tsx.html").read_text()
    assert "setCount" in html and ("function not covered" in html) != clicked


def verify(binary, root, offline, reference):
    env = dict(os.environ, PATH="", CI="1", NO_COLOR="1")
    env.pop("NODE_ENV", None)

    def run(*args, code=0, executable=binary):
        p = subprocess.run([executable, *args], cwd=root, env=env, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=360)
        assert p.returncode == code, (args, p.returncode, p.stdout)
        return p.stdout

    lock = (root / "gelato.lock").read_bytes()
    run("install", "--frozen-lockfile", *(["--offline"] if offline else []))
    assert (root / "gelato.lock").read_bytes() == lock
    output = run("run", "test", "--environment=node", "--exclude=ui.test.tsx")
    assert "5 passed" in output, output
    for environment in ("happy-dom", "jsdom"):
        for provider in ("istanbul", "v8"):
            pool = "threads" if (environment == "jsdom") == (provider == "v8") else "forks"
            args = ["run", "test:coverage", "App.test.tsx", f"--environment={environment}",
                    f"--pool={pool}", f"--coverage.provider={provider}",
                    "--coverage.thresholds.functions=100", "--coverage.include=App.tsx",
                    "--coverage.reporter=text", "--coverage.reporter=json",
                    "--coverage.reporter=lcovonly", "--coverage.reporter=html"]
            # Rendering alone leaves the click handler uncalled. Only adding the
            # DOM suite should take the same source file over the threshold.
            before = run(*args, code=1)
            assert "does not meet global threshold" in before and "1 passed" in before, before
            check_app(root, False)
            after = run(*args, "ui.test.tsx")
            assert "3 passed" in after, after
            check_app(root, True)
            print(f"DOM {environment}, {provider}, {pool} passed (functions 1/2 to 2/2)", flush=True)

    (root / "fruit.ts").write_text('''export function flavor(kind: string): string {
  const label = "🍨";
  if (kind === "vanilla") {
    return label + "香草";
  }
  return label + "可可";
}
''')
    (root / "never.ts").write_text("export function neverCalled(): number { return 12 }\n")
    (root / "branch.test.ts").write_text('''import { test, expect } from "vitest"
import { flavor } from "./fruit"
test("one branch", () => expect(flavor("vanilla")).toBe("🍨香草"))
''')
    (root / "Button.tsx").write_text('''import React from "react"
export function Button({name}: {name: string}) {
  const label = name === "🍨" ? "冰淇淋" : "茶"
  return (
    <button onClick={() => name.toUpperCase()}>
      {label}
    </button>
  )
}
''')
    (root / "Button.test.tsx").write_text('''import React from "react"
import { expect, test } from "vitest"
import { renderToString } from "react-dom/server"
import { Button } from "./Button"
test("button", () => expect(renderToString(<Button name="🍨" />)).toContain("冰淇淋"))
''')
    for provider in ("istanbul", "v8"):
        args = ["Button.test.tsx", "branch.test.ts", "--environment=node",
                f"--coverage.provider={provider}", "--coverage.include=fruit.ts", "--coverage.include=never.ts",
                "--coverage.include=Button.tsx", "--coverage.reporter=json", "--coverage.reporter=lcovonly"]
        run("run", "test:coverage", *args)
        records = (root / "coverage/lcov.info").read_text().split("end_of_record")
        sources = {}
        for record in records:
            for line in record.splitlines():
                if line.startswith("SF:"):
                    sources[line[3:]] = record.splitlines()
        assert set(sources) == {"fruit.ts", "never.ts", "Button.tsx"}, sources
        assert {"DA:4,1", "DA:6,0", "BRF:2", "BRH:1"} <= set(sources["fruit.ts"]), sources
        assert {"DA:1,0", "FNF:1", "FNH:0"} <= set(sources["never.ts"]), sources
        assert {"DA:3,1", "DA:4,1", "DA:5,0", "FNF:2", "FNH:1"} <= set(sources["Button.tsx"]), sources
        print(f"Coverage {provider} TS/TSX lines, branches and unimported file passed", flush=True)
        if reference:
            # Run the same installed Vitest against a separate output directory.
            run("node_modules/vitest/vitest.mjs", "run", "--coverage", *args,
                "--coverage.reportsDirectory=reference", executable=reference)

            def positions(folder):
                data = json.loads((root / folder / "coverage-final.json").read_text())
                fields = ("statementMap", "fnMap", "branchMap", "s", "f", "b")
                return {file: {key: entry[key] for key in fields} for file, entry in data.items()}

            actual, expected = positions("coverage"), positions("reference")
            assert actual == expected, (actual, expected)
            print(f"Coverage {provider} matches Node for original positions and counts", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--compare-node", action="store_true", help="Compare source locations with Node")
    options = parser.parse_args()
    node = shutil.which("node") if options.compare_node else None
    if options.compare_node and not node:
        parser.error("--compare-node needs a Node executable")
    with tempfile.TemporaryDirectory(prefix="gelato-coverage-") as tmp:
        folder = Path(tmp)
        executable = folder / "gelato"
        shutil.copy2(options.binary, executable)
        project = shutil.copytree(FIXTURE, folder / "app",
                                  ignore=shutil.ignore_patterns("node_modules", "dist", "coverage", "*.tsbuildinfo"))
        verify(executable, project, options.offline, node)
