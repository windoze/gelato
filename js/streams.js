((encode, decode, readNative) => {
  "use strict"
  delete globalThis.__gelatoRead

  function bytes(value) {
    if (typeof value === "string") return encode(value)
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return new Uint8Array(value)
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    throw new TypeError("Expected text or bytes")
  }

  class TextEncoder {
    get encoding() { return "utf-8" }
    encode(input = "") { return encode(String(input)) }
    encodeInto(input, target) {
      if (!(target instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array")
      const text = String(input)
      let read = 0, written = 0
      while (read < text.length) {
        const c = text.codePointAt(read)
        const n = c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4
        if (written + n > target.length) break
        read += c > 65535 ? 2 : 1
        written += n
      }
      target.set(encode(text.slice(0, read)))
      return { read, written }
    }
  }

  const encodings = new Map()
  for (const [name, labels] of [
    ["utf-8", ["utf-8","utf8","unicode-1-1-utf-8","unicode11utf8","unicode20utf8","x-unicode20utf8"]],
    ["utf-16le", ["utf-16","utf-16le","ucs-2","unicode","unicodefeff","csunicode","iso-10646-ucs-2"]],
    ["utf-16be", ["utf-16be","unicodefffe"]],
    ["windows-1252", ["windows-1252","cp1252","ascii","us-ascii","latin1","iso-8859-1","iso8859-1","iso88591","l1"]]
  ]) for (const label of labels) encodings.set(label, name)

  const cp1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ"
  function invalid() { throw new TypeError("The encoded data was not valid") }
  function utf8End(data, stream, fatal) {
    if (!stream && !fatal) return data.length
    // Reject overlong encodings, surrogate code points and values above U+10FFFF.
    for (let i=0;i<data.length;) {
      const start=i, c=data[i++]
      if (c<128) continue
      const n=c<194 || c>244 ? 0 : c<224 ? 1 : c<240 ? 2 : 3
      if (!n && fatal) invalid()
      for (let j=0;j<n;j++) {
        if (i===data.length) {
          if (stream) return start
          invalid()
        }
        const b=data[i]
        if (b<128 || b>191 || (j===0 && (c===224 && b<160 || c===237 && b>=160 ||
            c===240 && b<144 || c===244 && b>=144))) {
          if (fatal) invalid()
          break
        }
        i++
      }
    }
    return data.length
  }

  const emptyTail = new Uint8Array()
  class TextDecoder {
    #tail = emptyTail
    #first = true
    #label
    #fatal
    #ignoreBOM
    constructor(label = "utf-8", options = {}) {
      this.#label = encodings.get(String(label).toLowerCase().trim())
      if (!this.#label) throw new RangeError("Unsupported text encoding " + label)
      this.#fatal = Boolean(options?.fatal)
      this.#ignoreBOM = Boolean(options?.ignoreBOM)
    }
    get encoding() { return this.#label }
    get fatal() { return this.#fatal }
    get ignoreBOM() { return this.#ignoreBOM }
    decode(input = new Uint8Array(), { stream = false } = {}) {
      let data = bytes(input)
      if (this.#tail.length) {
        const joined = new Uint8Array(this.#tail.length + data.length)
        joined.set(this.#tail)
        joined.set(data, this.#tail.length)
        data = joined
      }
      const first = this.#first
      this.#first = true
      this.#tail = emptyTail
      let end = data.length, value = ""
      if (this.#label === "utf-8") {
        end = utf8End(data, stream, this.#fatal)
        value = decode(end === data.length ? data : data.subarray(0, end))
      } else if (this.#label === "windows-1252") {
        for (const c of data) value += c>=128 && c<160 ? cp1252[c-128] : String.fromCharCode(c)
      } else {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
        const unit = i => view.getUint16(i, this.#label === "utf-16le")
        end -= end % 2
        if (stream && end && (unit(end-2) & 0xfc00) === 0xd800) end -= 2
        for (let i=0;i<end;i+=2) value += String.fromCharCode(unit(i))
        if (this.#fatal && !value.isWellFormed()) invalid()
        value = value.toWellFormed()
        if (!stream && end < data.length) {
          if (this.#fatal) invalid()
          value += "\ufffd"
          end++
        }
      }
      if (end < data.length) this.#tail = new Uint8Array(data.subarray(end))
      this.#first = !stream || (first && !value)
      return first && !this.#ignoreBOM ? value.replace(/^\uFEFF/, "") : value
    }
  }

  class TextEncoderStream {
    constructor() {
      let pending = ""
      const { readable, writable } = new TransformStream({
        transform(input, controller) {
          const chunk = pending + String(input)
          pending = /[\uD800-\uDBFF]$/.test(chunk) ? chunk.slice(-1) : ""
          const text = pending ? chunk.slice(0, -1) : chunk
          if (text) controller.enqueue(encode(text))
        },
        flush(controller) { if (pending) controller.enqueue(encode("\uFFFD")) }
      })
      Object.assign(this, { readable, writable, encoding: "utf-8" })
    }
  }

  class TextDecoderStream {
    constructor(label, options) {
      const decoder = new TextDecoder(label, options)
      const { readable, writable } = new TransformStream({
        transform(input, controller) {
          const text = decoder.decode(input, { stream: true })
          if (text) controller.enqueue(text)
        },
        flush(controller) {
          const text = decoder.decode()
          if (text) controller.enqueue(text)
        }
      })
      Object.assign(this, { readable, writable, encoding: decoder.encoding, fatal: decoder.fatal, ignoreBOM: decoder.ignoreBOM })
    }
  }

  // Fetch 的 bodyUsed 还要识别 BYOB、pipeTo 和异步迭代触发的读取。
  // 该状态没有公开 getter，升级固定版本的 web-streams-polyfill 时需复查。
  const disturbed = stream => stream instanceof ReadableStream && stream._disturbed === true

  // 忘记显式取消的网络流被回收时也归还连接，显式 cancel 仍是确定的释放路径。
  const abandoned = new FinalizationRegistry(id => {
    Promise.resolve(readNative(id, true)).catch(() => {})
  })

  function fromNative(id, prefetch = false, signal) {
    if (!id) return null
    const token = {}
    let active = true, abort
    const finish = () => {
      active = false
      abandoned.unregister(token)
      signal?.removeEventListener("abort", abort)
    }
    const stream = new ReadableStream({
      type: "bytes",
      start(controller) {
        if (!signal) return
        abort = () => {
          finish()
          controller.error(signal.reason)
          Promise.resolve(readNative(id, true)).catch(() => {})
        }
        signal.addEventListener("abort", abort, {once:true})
      },
      async pull(controller) {
        try {
          const chunk = await readNative(id, false)
          if (!active) return
          if (chunk === null) {
            finish()
            const request = controller.byobRequest
            controller.close()
            request?.respond(0)
          } else controller.enqueue(chunk)
        } catch (error) {
          if (!active) return
          finish()
          controller.error(new TypeError(String(error)))
        }
      },
      cancel() {
        finish()
        return readNative(id, true)
      }
    }, { highWaterMark: prefetch ? 32769 : 0 })
    abandoned.register(stream, id, token)
    return stream
  }

  // HTTP 写入方每次完成一次写入后，再索取下一块。
  function producer(stream) {
    const reader = stream.getReader()
    return async cancel => {
      if (cancel) {
        try { await reader.cancel() } catch (error) { console.error(error) }
        return null
      }
      const { value, done } = await reader.read()
      return done ? null : bytes(value)
    }
  }

  Object.assign(globalThis, { TextEncoder, TextDecoder, TextEncoderStream, TextDecoderStream })
  return { fromNative, producer, bytes, disturbed }
})(__scoopEncodeUtf8, __scoopDecodeUtf8, __gelatoRead)
