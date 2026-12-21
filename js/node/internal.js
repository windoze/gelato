export const inspectMessage = globalThis.__gelatoInspector
delete globalThis.__gelatoInspector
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
const updates = new Set()
export function registerBuiltin(update) { updates.add(update) }
export function syncBuiltinESMExports(){ for (const update of updates) update() }

// 每个 isolate 只保留一条定时唤醒。无引用任务不会单独阻止退出。
const active = new Map()
let timer, delay = 1
function schedule() {
  if (timer !== undefined) return
  for (const sub of active.values()) if (sub.ref) {
    timer = setTimeout(pump, delay)
    break
  }
}
function pump() {
  timer = undefined
  const batch = host("poll")
  // Yield to the event loop between batches. Only back off on an empty poll.
  delay = batch.length ? 0 : Math.min(8, Math.max(1, delay * 2))
  for (const [id, type, data] of batch) {
    const sub = active.get(id)
    if (!sub) continue
    if (type === "close" || type === "result" || (type === "error" && sub.once)) active.delete(id)
    sub.handle(type, data)
  }
  schedule()
}
export function subscribe(id, handle, once = false) {
  active.set(id, {handle, once, ref: true})
  delay = 1
  schedule()
  return id
}
export function release(id) { active.delete(id) }
export function ref(id, value = true) {
  const item = active.get(id)
  if (item) item.ref = value
  schedule()
}
export function control(id, type, data) { return host("control", id, [type, data]) }
export function jobError(data, op, path) {
  const error = new Error(data.code + ": " + data.error + ", " + op + (path ? " '" + path + "'" : ""))
  return Object.assign(error, {code:data.code, errno:data.errno, syscall:op, path})
}
export function asyncFile(op, ...args) {
  return new Promise((resolve, reject) => {
    const [id] = host("submit", op, args)
    subscribe(id, (type, data) => {
      if (type === "error") reject(jobError(data, op, typeof args[0] === "string" ? args[0] : undefined))
      else resolve(data)
    }, true)
  })
}
