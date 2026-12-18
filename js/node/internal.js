const invoke = globalThis.__gelatoNode
delete globalThis.__gelatoNode

export function host(op, ...args) {
  const {value, error, code, errno} = JSON.parse(invoke(op, JSON.stringify(args)))
  if (error !== undefined) {
    const path = typeof args[0] === "string" ? args[0] : undefined
    const e = new Error(code + ": " + error + ", " + op + (path ? " '" + path + "'" : ""))
    throw Object.assign(e, {code, errno, syscall: op, path})
  }
  return value
}
export const system = host("system")
