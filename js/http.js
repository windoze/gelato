((encode, decode, parseURL, send, listen, stop) => {
  "use strict"
  const reloadTLS = globalThis.__gelatoReloadTLS
  delete globalThis.__gelatoReloadTLS
  const upgradeSocket = globalThis.__gelatoUpgrade
  delete globalThis.__gelatoUpgrade
  const streams = globalThis.__gelatoStreams
  delete globalThis.__gelatoStreams
  delete globalThis.__gelatoEncode
  delete globalThis.__gelatoDecode
  delete globalThis.__gelatoURL
  delete globalThis.__gelatoFetch
  delete globalThis.__gelatoListen
  delete globalThis.__gelatoStop

  function queryPart(value) {
    const text = value.replace(/\+/g, " ")
    try {
      return decodeURIComponent(text)
    } catch {
      return text
    }
  }

  // URL 的解析和相对路径合并由 scoop.url 完成。这里只拆分规范化的结果。
  class URL {
    constructor(input, base) {
      try {
        this.href = parseURL(String(input), base === undefined ? "" : String(base))
      } catch (error) {
        throw new TypeError("Invalid URL: " + error.message)
      }
      const [, protocol, host, pathname, search, hash] =
        /^((?:https?|wss?|file):)\/\/([^/]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(this.href)
      this.protocol = protocol
      this.host = host
      this.origin = protocol === "file:" ? "null" : protocol + "//" + host
      this.hostname = host.replace(/:\d+$/, "")
      this.port = host.slice(this.hostname.length + 1)
      this.pathname = pathname
      this.search = search || ""
      this.hash = hash || ""
      const pairs = []
      for (const part of this.search.slice(1).split("&")) {
        if (!part) continue
        const i = part.indexOf("=")
        pairs.push(i < 0 ? [queryPart(part), ""] :
          [queryPart(part.slice(0, i)), queryPart(part.slice(i + 1))])
      }
      this.searchParams = Object.freeze({
        get(name) { return pairs.find(([k]) => k === String(name))?.[1] ?? null },
        getAll(name) { return pairs.filter(([k]) => k === String(name)).map(([, v]) => v) },
        has(name) { return this.get(name) !== null },
        *entries() { for (const pair of pairs) yield pair.slice() },
        [Symbol.iterator]() { return this.entries() }
      })
      Object.freeze(this)
    }
    toString() { return this.href }
    toJSON() { return this.href }
  }

  const token = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/
  function headerName(name) {
    name = String(name)
    if (!token.test(name)) throw new TypeError("Invalid header name")
    return name.toLowerCase()
  }
  function headerValue(value) {
    value = String(value)
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new TypeError("Invalid header value")
    return value.replace(/^[ \t]+|[ \t]+$/g, "")
  }

  class Headers {
    #values = new Map()
    constructor(init = {}) {
      for (const pair of (init[Symbol.iterator] ? init : Object.entries(init))) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("Expected header pair")
        this.append(pair[0], pair[1])
      }
    }
    append(name, value) {
      name = headerName(name)
      const list = this.#values.get(name) ?? []
      list.push(headerValue(value))
      this.#values.set(name, list)
    }
    set(name, value) { this.#values.set(headerName(name), [headerValue(value)]) }
    get(name) { return this.#values.get(headerName(name))?.join(", ") ?? null }
    getSetCookie() { return this.#values.get("set-cookie")?.slice() ?? [] }
    has(name) { return this.#values.has(headerName(name)) }
    delete(name) { this.#values.delete(headerName(name)) }
    *entries() {
      for (const name of [...this.#values.keys()].sort()) {
        if (name === "set-cookie") {
          for (const value of this.getSetCookie()) yield [name, value]
        } else yield [name, this.get(name)]
      }
    }
    *keys() { for (const [key] of this) yield key }
    *values() { for (const [, value] of this) yield value }
    [Symbol.iterator]() { return this.entries() }
    forEach(fn, receiver) {
      for (const [key, value] of this) fn.call(receiver, value, key, this)
    }
  }

  function headersFrom(fields) {
    const headers = new Headers()
    for (let i = 0; i < fields.length; i += 2) headers.append(fields[i], fields[i + 1])
    return headers
  }

  // 传输层负责分帧和连接管理，避免转发旧的长度或传输编码。
  const managed = new Set(["connection", "content-length", "keep-alive", "proxy-connection",
    "te", "trailer", "transfer-encoding", "upgrade"])
  function fieldsFrom(headers, request) {
    const fields = []
    for (const [name, value] of headers) {
      if (!managed.has(name) && !(request && name === "host")) fields.push(name, value)
    }
    return fields
  }

  const bodies = new WeakMap()
  function read(body, consume = true) {
    const state = bodies.get(body)
    if (body.bodyUsed || state.data?.locked) throw new TypeError("Body already used or locked")
    const data = state.data
    if (data !== null && consume) state.used = true
    return data
  }

  function copyBody(body) {
    const data = read(body, false)
    if (!(data instanceof ReadableStream)) return data
    const [original, clone] = data.tee()
    bodies.get(body).data = original
    return clone
  }

  function outbound(message) {
    const data = read(message)
    return data instanceof ReadableStream ? { body: null, pull: streams.producer(data) } :
      { body: data, pull: null }
  }

  class Body {
    constructor(body, headers) {
      this.headers = new Headers(headers)
      let data = null
      if (body != null) {
        if (body instanceof ReadableStream) {
          if (body.locked || streams.disturbed(body)) throw new TypeError("Body stream unavailable")
          data = body
        } else if (body[Symbol.asyncIterator]) data = ReadableStream.from(body)
        else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) data = streams.bytes(body).slice()
        else {
          data = encode(String(body))
          if (!this.headers.has("content-type")) this.headers.set("content-type", "text/plain;charset=UTF-8")
        }
      }
      bodies.set(this, { data, used: false })
    }

    get body() {
      const state = bodies.get(this)
      const data = state.data
      if (data === null || data instanceof ReadableStream) return data
      state.data = new ReadableStream({ type: "bytes", start(c) {
        if (!state.used && data.byteLength) c.enqueue(data)
        c.close()
      } })
      return state.data
    }

    get bodyUsed() {
      const state = bodies.get(this)
      return state.used || streams.disturbed(state.data)
    }

    async bytes() {
      const data = read(this)
      if (!(data instanceof ReadableStream)) return data ?? new Uint8Array()
      const chunks = []
      let size = 0
      for await (const value of data) {
        const chunk = streams.bytes(value)
        size += chunk.length
        if (size > 16 * 1024 * 1024) throw new TypeError("Buffered body exceeds 16 MiB")
        chunks.push(chunk.slice())
      }
      const out = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.length
      }
      return out
    }

    async arrayBuffer() { return (await this.bytes()).buffer }
    async text() { return new TextDecoder().decode(await this.bytes()) }
    async json() { return JSON.parse(await this.text()) }
  }

  class Request extends Body {
    constructor(input, init = {}, version = undefined) {
      const source = input instanceof Request ? input : null
      const url = source ? source.url : new URL(input).href
      if (!/^https?:/.test(url)) throw new TypeError("Expected an HTTP or HTTPS URL")
      const method = String(init.method ?? source?.method ?? "GET").toUpperCase()
      if (!token.test(method) || ["CONNECT", "TRACE", "TRACK"].includes(method)) {
        throw new TypeError("Invalid request method")
      }
      const redirect = init.redirect ?? source?.redirect ?? "follow"
      if (!["follow", "manual", "error"].includes(redirect)) throw new TypeError("Invalid redirect mode")
      const http2 = init.http2 ?? source?.http2
      if (http2 !== undefined && typeof http2 !== "boolean") throw new TypeError("Invalid HTTP/2 option")
      const transfer = source && init.body == null
      const body = transfer ? read(source, false) : init.body
      if (body != null && (method === "GET" || method === "HEAD")) {
        throw new TypeError(method + " cannot have a body")
      }
      super(body, init.headers ?? source?.headers)
      if (transfer) read(source)
      Object.assign(this, { method, url, redirect, http2, httpVersion: version ?? source?.httpVersion })
      Object.freeze(this)
    }
    clone() { return new Request(this.url, { ...this, body: copyBody(this) }, this.httpVersion) }
  }

  const emptyStatus = status => [204, 205, 304].includes(status)
  const redirectStatus = status => [301, 302, 303, 307, 308].includes(status)

  class Response extends Body {
    constructor(body = null, init = {}, meta = {}) {
      const status = Number(init.status ?? 200)
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        throw new RangeError("Invalid response status")
      }
      if (body != null && emptyStatus(status)) throw new TypeError("Status cannot have a body")
      const statusText = String(init.statusText ?? "")
      if (/[\r\n\0]/.test(statusText)) throw new TypeError("Invalid status text")
      super(body, init.headers)
      Object.assign(this, { status, statusText, httpVersion: meta.httpVersion, url: meta.url ?? "", redirected: meta.redirected ?? false })
      Object.freeze(this)
    }
    get ok() { return this.status >= 200 && this.status <= 299 }
    clone() { return new Response(copyBody(this), this, this) }
    static json(value, init = {}) {
      const body = JSON.stringify(value)
      if (body === undefined) throw new TypeError("Value cannot be serialized as JSON")
      const headers = new Headers(init.headers)
      if (!headers.has("content-type")) headers.set("content-type", "application/json")
      return new Response(body, { ...init, headers })
    }
    static redirect(url, status = 302) {
      if (!redirectStatus(status)) throw new RangeError("Invalid redirect status")
      return new Response(null, { status, headers: { location: new URL(url).href } })
    }
  }

  async function fetch(input, init) {
    const request = new Request(input, init)
    let result
    try {
      result = await send({
        method: request.method, url: request.url.split("#", 1)[0],
        fields: fieldsFrom(request.headers, true), ...outbound(request),
        http2: request.http2 ?? null,
        follow: request.redirect === "follow"
      })
    } catch (error) {
      throw new TypeError("fetch failed: " + (error?.message ?? error))
    }
    if (request.redirect === "error" && redirectStatus(result.status)) {
      await streams.fromNative(result.source)?.cancel()
      throw new TypeError("Redirect not allowed")
    }
    const body = streams.fromNative(result.source, result.prefetch)
    const { status, statusText } = result
    return new Response(body, { status, statusText, headers: headersFrom(result.fields) }, result)
  }

  function serialize(response) {
    if (!(response instanceof Response)) throw new TypeError("Expected a Response from fetch handler")
    // 客户端已解压实体，直接返回 fetch 结果时不能沿用旧的 Content-Encoding。
    const headers = new Headers(response.headers)
    if (response.url) headers.delete("content-encoding")
    return { status: response.status, fields: fieldsFrom(headers, false), ...outbound(response) }
  }

  function tlsConfig(value) {
    const { cert, certFile, key, keyFile, watch = true } = value
    const tls = { cert: cert ?? certFile, key: key ?? keyFile, watch }
    if (![tls.cert, tls.key].every(v => typeof v === "string" && v.length > 0)) {
      throw new TypeError("TLS requires a certificate and a private key")
    }
    if (typeof watch !== "boolean") throw new TypeError("Invalid TLS watch option")
    return tls
  }

  function serve(options) {
    const { hostname = "127.0.0.1", port = 3000, fetch: handler, error: onError } = options
    if (typeof handler !== "function" || (onError !== undefined && typeof onError !== "function")) {
      throw new TypeError("Expected a fetch handler and optional error handler")
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("Invalid port")
    const host = hostname === "localhost" ? "127.0.0.1" : String(hostname)
    const limit = options.maxRequestBodySize ?? 8 * 1024 * 1024
    if (!Number.isInteger(limit) || limit < 0 || limit > 2147483647) {
      throw new RangeError("Invalid maxRequestBodySize")
    }
    const tls = options.tls == null ? null : tlsConfig(options.tls)
    let stopping = false
    const upgrades = new WeakMap()
    const http2 = options.http2 ?? true
    if (typeof http2 !== "boolean") throw new TypeError("Invalid HTTP/2 option")
    const info = listen({ hostname: host, port, tls, limit, http2 }, async input => {
      try {
        const { url, method } = input
        const body = streams.fromNative(input.source)
        const request = new Request(url, { method, headers: headersFrom(input.fields), body }, input.httpVersion)
        upgrades.set(request, null)
        try {
          const response = await handler.call(server, request, server)
          return upgrades.get(request) ?? serialize(response)
        } finally {
          upgrades.delete(request)
        }
      } catch (error) {
        if (onError) {
          try {
            return serialize(await onError.call(server, error))
          } catch (failure) {
            error = failure
          }
        }
        console.error(error)
        return serialize(new Response("Internal Server Error", { status: 500 }))
      }
    })
    const address = host.includes(":") ? "[" + host + "]" : host
    const server = Object.freeze({
      hostname: host, port: info.port, url: new URL((tls ? "https://" : "http://") + address + ":" + info.port),
      closed: info.closed,
      reloadTLS(config) {
        if (stopping) throw new Error("Server stopping")
        reloadTLS(info.id, config === undefined ? null : tlsConfig(config))
      },
      upgrade(request, init) {
        if (request.httpVersion !== "1.1" || upgrades.get(request) !== null) return false
        const result = upgradeSocket(request, options.websocket, init)
        if (!result) return false
        const headers = new Headers(init?.headers)
        for (const name of headers.keys()) {
          if (name.startsWith("sec-websocket-")) throw new TypeError("Reserved WebSocket header")
        }
        upgrades.set(request, { ...result, fields: fieldsFrom(headers, false) })
        return true
      },
      stop(force = false) {
        stopping = true
        stop(info.id, Boolean(force))
        return info.closed
      }
    })
    return server
  }

  Object.assign(globalThis, { Headers, Request, Response, URL, fetch })
  return serve
})(__gelatoEncode, __gelatoDecode, __gelatoURL, __gelatoFetch, __gelatoListen, __gelatoStop)
