import path from "node:path"
import process from "node:process"
import {system} from "gelato:node-internal"
import "node:crypto"
import "node:perf_hooks"
import urlUtils from "node:url"

const { __gelatoResolveRequire: resolve, __gelatoFilename: filename,
  __gelatoFactory: factory, __gelatoImportSync: importSync, __gelatoEntry: entry,
} = globalThis
for (const key of ["ResolveRequire", "Filename", "Factory", "ImportSync", "Entry", "Platform"]) {
  delete globalThis["__gelato" + key]
}

const initMeta = globalThis.__gelatoSetImportMeta
const resolveImport = globalThis.__gelatoResolveImport
delete globalThis.__gelatoSetImportMeta
delete globalThis.__gelatoResolveImport
initMeta((meta, url) => {
  if (!url.startsWith("file://")) return
  meta.filename = filename(url)
  meta.dirname = path.dirname(meta.filename)
  meta.main = entry === url
  meta.resolve = specifier => {
    const name = String(specifier)
    if (isBuiltin(name)) return name.startsWith("node:") ? name : "node:" + name
    return resolveImport(url, name)
  }
})

const cache = Object.create(null)
const extensions = Object.create(null)
let main
globalThis.global = globalThis

function resolveFrom(base, name) {
  if (typeof name !== "string" || !name) throw new TypeError("Expected a module name")
  // 内嵌渲染器也必须使用应用的 React，否则 Hooks 会访问另一个 dispatcher。
  if (base.startsWith("gelato:vendor/react-dom") && name === "react") base = entry
  try { return resolve(base, name) }
  catch (error) {
    if (/not exported/.test(error.message)) error.code = "ERR_PACKAGE_PATH_NOT_EXPORTED"
    else if (/Cannot find module/.test(error.message)) error.code = "MODULE_NOT_FOUND"
    throw error
  }
}

function localRequire(base, parent) {
  function require(name) { return load(resolveFrom(base, name), parent) }
  require.resolve = name => {
    const url = resolveFrom(base, name)
    if (url.startsWith("gelato:node/") || ["gelato:commonjs", "gelato:path", "gelato:process", "gelato:url"].includes(url)) return name
    return filename(url)
  }
  require.cache = cache
  require.extensions = extensions
  Object.defineProperty(require, "main", { get: () => main })
  return require
}

export function createRequire(from) {
  const base = String(from)
  if (!base.startsWith("file://") && !path.isAbsolute(base)) {
    throw new TypeError("createRequire expects an absolute filename or file URL")
  }
  return localRequire(base, null)
}

export function load(url, parent = null) {
  if (url.startsWith("gelato:node/")) return importSync(url).default
  if (url === "gelato:commonjs") return Module
  if (url === "gelato:url") return urlUtils
  if (url === "gelato:path") return path
  if (url === "gelato:process") return process
  const file = filename(url)
  let mod = cache[file]
  if (mod) {
    if (parent && !parent.children.includes(mod)) parent.children.push(mod)
    return mod.exports
  }

  const native = file.endsWith(".node")
  const handler = extensions[path.extname(file)]
  const compiled = native || handler ? undefined : factory(url)
  if (compiled === null) {
    try {
      const namespace = importSync(url)
      return Object.hasOwn(namespace, "module.exports") ? namespace["module.exports"] : namespace
    } catch (error) {
      if (error.message.includes("top-level await")) error.code = "ERR_REQUIRE_ASYNC_MODULE"
      throw error
    }
  }
  const isMain = url === entry
  const dir = path.dirname(file)
  mod = { id: isMain ? "." : file, filename: file, path: dir,
    exports: {}, loaded: false, parent, children: [] }
  mod.require = localRequire(url, mod)
  if (isMain) main = mod
  if (parent) parent.children.push(mod)
  // 先登记，循环依赖能读取已执行的部分。执行失败后可在下一次 require 重试。
  cache[file] = mod
  try {
    if (handler) handler(mod, file)
    else if (native) process.dlopen(mod, file)
    else if (typeof compiled === "string") mod.exports = JSON.parse(compiled.replace(/^\uFEFF/, ""))
    else compiled.call(mod.exports, mod.exports, mod.require, mod, file, dir)
    mod.loaded = true
    return mod.exports
  } catch (error) {
    delete cache[file]
    if (isMain) main = undefined
    if (parent) parent.children = parent.children.filter(child => child !== mod)
    throw error
  }
}

export const builtinModules = Object.freeze(system.modules)
export const isBuiltin = name => typeof name === "string" && builtinModules.includes(name.replace(/^node:/,""))
import {syncBuiltinESMExports} from "gelato:node-internal"
export {syncBuiltinESMExports}
export const Module = { _extensions: extensions, createRequire, builtinModules, isBuiltin, syncBuiltinESMExports }
process.getBuiltinModule = name => isBuiltin(name) ? load(resolveFrom(entry, name)) : undefined
export default Module
