import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"

const tests = {
  async canvas() {
    const {createCanvas} = require("@napi-rs/canvas")
    const canvas = createCanvas(16, 12)
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = "#ef2233"
    ctx.fillRect(0, 0, 16, 12)
    assert.deepEqual([...ctx.getImageData(7, 3, 1, 1).data], [239,34,51,255])
    const bytes = await canvas.encode("png")
    assert(Buffer.isBuffer(bytes))
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  },
  async swc() {
    const swc = require("@swc/core")
    const opts = {jsc: {parser: {syntax: "typescript"},target: "es2022"}}
    const source = "export const count: number = 42"
    const output = await swc.transform(source, opts)
    assert(output.code.includes("count = 42"))
    assert.equal(output.code, swc.transformSync(source, opts).code)
  },
  async argon2() {
    const {hashRaw, hashRawSync} = require("@node-rs/argon2")
    const opts = {salt: Buffer.from("gelato-test-salt"), outputLen: 32}
    const bytes = await hashRaw("Gelato", opts)
    assert.equal(bytes.length, 32)
    assert.equal(bytes.toString("hex"), hashRawSync("Gelato", opts).toString("hex"))
  },
  async lightningcss() {
    const css = require("lightningcss")
    const input = Buffer.from("h1 { color: #ff0000; }")
    const output = css.transform({filename: "style.css", code: input, minify: true})
    assert.equal(output.code.toString(), "h1{color:red}")
  },
  async rolldown() {
    const {rolldown} = await import("rolldown")
    writeFileSync("entry.ts", "import {answer} from './math'; console.log(answer)")
    writeFileSync("math.ts", "export const answer: number = 42")
    let transformed = false
    const build = await rolldown({input: "entry.ts",plugins: [{
      name: "check",
      async transform(code, id) {
        if (id.endsWith("math.ts")) {
          transformed = true
          return code.replace("42","73")
        }
      }
    }]})
    try {
      const {output} = await build.generate({format:"esm"})
      assert(transformed)
      assert(output.some(f=>f.code?.includes("73")))
    } finally {
      await build.close()
    }
  }
}
for (const name of Gelato.args.length ? Gelato.args : Object.keys(tests)) {
  await tests[name]()
  console.log(name, "OK")
}
