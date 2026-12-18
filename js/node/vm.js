const compile = globalThis.__gelatoCompileScript
const newGlobal = globalThis.__gelatoCreateContext
delete globalThis.__gelatoCompileScript
delete globalThis.__gelatoCreateContext
const contexts = new WeakMap()
export const constants = Object.freeze({DONT_CONTEXTIFY: Symbol("vm_context_no_contextify")})

export function isContext(object) { return contexts.has(object) }
export function createContext(sandbox = {}) {
  if (sandbox === constants.DONT_CONTEXTIFY) {
    // Expose this realm's global proxy itself. Writes, accessors and prototype
    // changes must be visible immediately on both sides of runInContext.
    const global = newGlobal()
    contexts.set(global, {global})
    return global
  }
  if (!sandbox || typeof sandbox !== "object") throw new TypeError("Expected a context object")
  if (!isContext(sandbox)) {
    const global = newGlobal()
    contexts.set(sandbox, {global, builtins:new Set(Reflect.ownKeys(global)), keys:new Set()})
  }
  return sandbox
}
function checkOptions(options) {
  if (options?.timeout != null || options?.breakOnSigint)
    throw new Error("Script execution limits are not supported")
}
export class Script {
  #execute
  constructor(source, options = {}) {
    if (typeof options === "string") options = {filename:options}
    this.#execute = compile(String(source), options.filename ?? "evalmachine.<anonymous>",
      options.lineOffset ?? 0, options.columnOffset ?? 0)
  }
  runInThisContext(options) {
    checkOptions(options)
    return this.#execute()
  }
  runInContext(sandbox, options) {
    checkOptions(options)
    const ctx = contexts.get(sandbox)
    if (!ctx) throw new TypeError("Expected a context created by vm.createContext")
    const {global, builtins, keys} = ctx
    if (global === sandbox) return this.#execute(global)
    for (const k of keys) if (!Object.hasOwn(sandbox,k)) Reflect.deleteProperty(global,k)
    for (const k of Reflect.ownKeys(sandbox)) {
      Reflect.defineProperty(global,k,Object.getOwnPropertyDescriptor(sandbox,k))
      keys.add(k)
    }
    try { return this.#execute(global) }
    finally {
      for (const k of keys) if (!Object.hasOwn(global,k)) Reflect.deleteProperty(sandbox,k)
      for (const k of Reflect.ownKeys(global)) if (!builtins.has(k) || keys.has(k)) {
        Reflect.defineProperty(sandbox,k,Object.getOwnPropertyDescriptor(global,k))
        keys.add(k)
      }
    }
  }
  runInNewContext(sandbox, options) { return this.runInContext(createContext(sandbox), options) }
}
export const runInThisContext = (code,opts) => new Script(code,opts).runInThisContext(opts)
export const runInContext = (code,ctx,opts) => new Script(code,opts).runInContext(ctx,opts)
export const runInNewContext = (code,ctx,opts) => new Script(code,opts).runInNewContext(ctx,opts)
export default {constants, Script, createContext, isContext, runInThisContext, runInContext, runInNewContext}
