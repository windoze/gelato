((write, start, cancel, args, version, serve) => {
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

  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    if (typeof fn !== "function") throw new TypeError("Expected a function")
    const ms = Math.trunc(delay)
    return start(() => fn(...args), ms > 0 && ms <= 2147483647 ? ms : 0)
  }

  globalThis.clearTimeout = id => {
    const n = Number(id)
    if (Number.isInteger(n) && n > 0 && n <= 2147483647) cancel(n)
  }

  globalThis.queueMicrotask = fn => {
    if (typeof fn !== "function") throw new TypeError("Expected a function")
    Promise.resolve().then(() => { fn() })
  }
})(__gelatoWrite, __gelatoStart, __gelatoCancel, __gelatoArgs, __gelatoVersion, __gelatoServe)
