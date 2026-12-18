// Request/response compatibility API over Gelato's HTTP/2 transport.
import { EventEmitter } from "node:events"
import { IncomingMessage, ServerResponse } from "node:http"

export class Http2ServerRequest extends IncomingMessage {
  constructor(request) {
    super(request)
    const url = new URL(request.url)
    this.url = url.pathname + url.search
    if (request.httpVersion === "2.0") {
      Object.assign(this.headers, {
        ":method": request.method, ":path": this.url, ":authority": url.host,
        ":scheme": url.protocol.slice(0, -1)
      })
    }
  }
}
export class Http2ServerResponse extends ServerResponse {
  constructor(req, resolve, reject) {
    super(req)
    this._resolve = resolve
    this.on("error", e => this.headersSent ? this._controller?.error(e) : reject(e))
  }
  flushHeaders() {
    if (this.headersSent) return
    const empty = this.req.method === "HEAD" || [204, 205, 304].includes(this.statusCode)
    const body = empty ? null : new ReadableStream({start: c => { this._controller = c }})
    this._resolve(new Response(body, {status: this.statusCode, headers: this._headers}))
    this.headersSent = true
  }
  _write(chunk, enc, done) { this.flushHeaders(); this._controller?.enqueue(chunk); done() }
  _final(done) { this.flushHeaders(); this._controller?.close(); done() }
}
class Server extends EventEmitter {
  listening = false
  constructor(tls, handler) {
    super()
    this.tls = tls
    if (handler) this.on("request", handler)
  }
  listen(port, hostname, callback) {
    if (typeof hostname === "function") { callback = hostname; hostname = undefined }
    if (typeof port === "object") { hostname = port.host; port = port.port }
    if (callback) this.once("listening", callback)
    this._server = Gelato.serve({
      hostname: hostname || "127.0.0.1", port: Number(port ?? 0), tls: this.tls, http2: true,
      fetch: req => new Promise((resolve, reject) => {
        const incoming = new Http2ServerRequest(req)
        this.emit("request", incoming, new Http2ServerResponse(incoming, resolve, reject))
      })
    })
    this.listening = true
    queueMicrotask(() => this.emit("listening"))
    return this
  }
  address() {
    if (!this.listening) return null
    const {port, hostname: address} = this._server
    return {port, address, family: address.includes(":") ? "IPv6" : "IPv4"}
  }
  close(cb) {
    if (cb) this.once("close", cb)
    this.listening = false
    Promise.resolve(this._server?.stop()).then(() => this.emit("close"), e => this.emit("error", e))
    return this
  }
  closeAllConnections() { this._server?.stop(true) }
}
export const createServer = (opts, fn) => new Server(undefined, typeof opts === "function" ? opts : fn)
export function createSecureServer(options, fn) {
  if (!options?.key || !options.cert) throw new TypeError("Expected PEM cert and key")
  return new Server({key: String(options.key), cert: String(options.cert)}, fn)
}
export default {createServer, createSecureServer, Http2ServerRequest, Http2ServerResponse}
