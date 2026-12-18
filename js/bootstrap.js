((write, start, cancel, args, version, serve, reference) => {
  delete globalThis.__gelatoReference
  delete globalThis.__gelatoWrite
  delete globalThis.__gelatoStart
  delete globalThis.__gelatoCancel
  delete globalThis.__gelatoArgs
  delete globalThis.__gelatoVersion
  delete globalThis.__gelatoServe

  const position = globalThis.__gelatoPosition
  const getMap = globalThis.__gelatoSourceMap
  delete globalThis.__gelatoPosition
  delete globalThis.__gelatoSourceMap
  function sourceMap(url) {
    const json = getMap(String(url))
    return json ? JSON.parse(json) : null
  }

  // 保留 V8 格式化的函数名、异步标记等，仅替换定位到当前文件的行列。
  Error.prepareStackTrace = (error, frames) => {
    let head
    try { head = Error.prototype.toString.call(error) }
    catch { head = "Error" }
    const lines = frames.map(frame => {
      const text = String(frame)
      const file = frame.getFileName()
      const line = frame.getLineNumber()
      const column = frame.getColumnNumber()
      if (!file?.startsWith("file:") || !line || !column) return text
      const previous = file + ":" + line + ":" + column
      const start = text.lastIndexOf(previous)
      if (start === -1) return text
      return text.slice(0, start) + file + ":" + position(file, line, column) +
        text.slice(start + previous.length)
    })
    return [head, ...lines].join("\n    at ")
  }

  globalThis.Gelato = Object.freeze({ args: Object.freeze(args), version, serve, sourceMap })

  function display(value) {
    if (typeof value === "bigint") return String(value) + "n"
    if (value === null || typeof value !== "object") return String(value)
    if (value instanceof Error) return value.stack || String(value)
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return Object.prototype.toString.call(value)
    }
  }

  const output = stderr => (...args) => write(stderr, args.map(display).join(" "))
  const log = output(false)
  const error = output(true)
  Object.assign(console, { log, info: log, debug: log, warn: error, error })

  let timerResource
  globalThis.__gelatoTimers = create => { timerResource = create }
  class Timeout {
    #resource
    #id
    #referenced = true
    #active = true
    #delay
    #tick
    constructor(fn, delay, repeat, args) {
      if (typeof fn !== "function") throw new TypeError("Expected a function")
      const ms = Math.trunc(delay)
      this.#delay = ms > 0 && ms <= 2147483647 ? ms : 0
      this.#tick = () => {
        if (!repeat) this.#active = false
        const prior = this.#id
        const resource=this.#resource
        if (resource) {
          try { resource.runInAsyncScope(fn, this, ...args) }
          finally { if (!repeat) resource.emitDestroy() }
        } else fn.apply(this, args)
        if (repeat && this.#active && prior === this.#id) this.refresh()
      }
      this.refresh()
    }
    refresh() {
      if (this.#id) cancel(this.#id)
      if (!this.#id || !this.#active) this.#resource = timerResource?.()
      this.#active = true
      this.#id = start(this.#tick, this.#delay)
      if (!this.#referenced) reference(this.#id, false)
      return this
    }
    hasRef() { return this.#referenced }
    ref() { reference(this.#id, true); this.#referenced = true; return this }
    unref() { reference(this.#id, false); this.#referenced = false; return this }
    close() { this.#active = false; cancel(this.#id); this.#resource?.emitDestroy(); return this }
    [Symbol.toPrimitive]() { return this.#id }
    [Symbol.dispose]() { this.close() }
  }
  globalThis.setTimeout = (fn, delay = 0, ...args) => new Timeout(fn, delay, false, args)
  globalThis.setInterval = (fn, delay = 0, ...args) => new Timeout(fn, delay, true, args)
  globalThis.clearTimeout = globalThis.clearInterval = id => {
    if (id instanceof Timeout) { id.close(); return }
    const n = Number(id)
    if (Number.isInteger(n) && n > 0 && n <= 2147483647) cancel(n)
  }

  globalThis.queueMicrotask = fn => {
    if (typeof fn !== "function") throw new TypeError("Expected a function")
    Promise.resolve().then(() => { fn() })
  }
})(__gelatoWrite, __gelatoStart, __gelatoCancel, __gelatoArgs, __gelatoVersion, __gelatoServe, __gelatoReference)
