((connect, sendFrame, encode) => {
  "use strict"
  delete globalThis.__gelatoConnect
  delete globalThis.__gelatoSocketSend
  const internal = Symbol()
  const token = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/

  function validCode(code) {
    return Number.isInteger(code) && ((code >= 1000 && code <= 1014 &&
      ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999))
  }

  function socketURL(input) {
    const value = String(input)
    if (!/^(wss?|https?):\/\//i.test(value) || value.includes("#")) {
      throw new TypeError("Invalid WebSocket URL")
    }
    const url = new URL(value.replace(/^ws/i, "http"))
    if (url.username || url.password) throw new TypeError("Invalid WebSocket URL")
    return url.href.replace(/^http/, "ws")
  }

  class WebSocket {
    #listeners = new Map()
    #state = 0
    #protocol = ""
    #id
    #buffered = 0
    #pending = 0
    #server

    constructor(input, protocols = []) {
      if (input === internal) {
        this.#server = protocols
        this.binaryType = "uint8array"
        this.data = protocols.data
        this.url = socketURL(protocols.url)
        return
      }
      this.binaryType = "arraybuffer"
      this.url = socketURL(input)
      const names = typeof protocols === "string" ? [protocols] : Array.from(protocols)
      if (names.some(p => typeof p !== "string" || !token.test(p)) || new Set(names).size !== names.length) {
        throw new TypeError("Invalid WebSocket protocols")
      }
      this.#id = connect(this.url, names, this.#dispatch)
    }

    get protocol() { return this.#protocol }
    get readyState() { return this.#state }
    get bufferedAmount() { return this.#buffered }

    send(message) {
      if (this.#state !== WebSocket.OPEN) throw new Error("WebSocket is not open")
      const data = ArrayBuffer.isView(message) || message instanceof ArrayBuffer ? message : String(message)
      const size = typeof data === "string" ? encode(data).byteLength : data.byteLength
      if (this.#pending >= 64 || this.#buffered + size > 8 * 1024 * 1024) {
        throw new RangeError("WebSocket send queue full")
      }
      if (!sendFrame(this.#id, data, 0)) throw new Error("WebSocket closed")
      this.#buffered += size
      this.#pending++
      if (this.#server) return size
    }

    close(code = 1000, reason = "") {
      if (this.#state >= WebSocket.CLOSING) return
      reason = String(reason)
      if (!validCode(code) || encode(reason).byteLength > 123) throw new RangeError("Invalid close frame")
      this.#state = WebSocket.CLOSING
      sendFrame(this.#id, reason, code)
    }

    addEventListener(name, fn, options) {
      if (typeof fn !== "function") return
      if (!this.#listeners.has(name)) this.#listeners.set(name, new Map())
      this.#listeners.get(name).set(fn, !!options?.once)
    }
    removeEventListener(name, fn) { this.#listeners.get(name)?.delete(fn) }

    #error = error => {
      console.error(error)
      if (this.#server && this.#state === WebSocket.OPEN) this.close(1011, "Handler failed")
    }

    #call(fn, ...args) {
      if (typeof fn !== "function") return
      try {
        Promise.resolve(fn.call(this, ...args)).catch(this.#error)
      } catch (error) {
        this.#error(error)
      }
    }

    #dispatch = (id, type, value, reason) => {
      this.#id = id
      const event = { type, target: this, currentTarget: this }
      const args = []
      if (type === "open") {
        this.#protocol = value
        if (this.#state === WebSocket.CLOSING) return
        this.#state = WebSocket.OPEN
      } else if (type === "message") {
        event.data = typeof value === "string" || this.binaryType === "uint8array" ? value : value.buffer
        args.push(event.data)
      } else if (type === "close") {
        this.#state = WebSocket.CLOSED
        Object.assign(event, { code: value, reason, wasClean: value !== 1006 })
        args.push(value, reason)
      } else if (type === "error") {
        event.message = value
        args.push(new Error(value))
      } else if (type === "drain") {
        this.#buffered -= value
        if (--this.#pending > 0 || !this.#server) return
      }
      this.#call(this.#server?.hooks[type], this, ...args)
      this.#call(this["on" + type], event)
      for (const [fn, once] of this.#listeners.get(type) ?? []) {
        if (once) this.removeEventListener(type, fn)
        this.#call(fn, event)
      }
    }

    static accept(request, hooks, data) {
      const socket = new WebSocket(internal, { url: request.url, hooks, data })
      return socket.#dispatch
    }
  }

  for (const [key, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
    Object.defineProperty(WebSocket, key, { value })
    Object.defineProperty(WebSocket.prototype, key, { value })
  }
  globalThis.WebSocket = WebSocket

  return function upgrade(request, hooks, options = {}) {
    if (!hooks || request.method !== "GET") return null
    const headers = request.headers
    const list = name => (headers.get(name) ?? "").split(",").map(item => item.trim())
    if (headers.get("upgrade")?.toLowerCase() !== "websocket" ||
        !list("connection").some(name => name.toLowerCase() === "upgrade") ||
        headers.get("sec-websocket-version") !== "13" || !headers.has("sec-websocket-key")) return null
    const offered = list("sec-websocket-protocol")
    const protocol = options.protocol ?? hooks.protocols?.find(p => offered.includes(p)) ?? ""
    if (protocol && (!token.test(protocol) || !offered.includes(protocol))) return null
    return { status: 101, protocol, socket: WebSocket.accept(request, hooks, options.data) }
  }
})(__gelatoConnect, __gelatoSocketSend, __gelatoEncode)
