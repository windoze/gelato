((encode, decode, readNative) => {
  "use strict"
  delete globalThis.__gelatoRead

  function bytes(value) {
    if (typeof value === "string") return encode(value)
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    throw new TypeError("Expected text or bytes")
  }

  class TextEncoder {
    get encoding() { return "utf-8" }
    encode(input = "") { return encode(String(input)) }
  }

  class TextDecoder {
    #tail = new Uint8Array()
    #first = true
    constructor(label = "utf-8", options = {}) {
      if (!/^utf-?8$/i.test(label) || options.fatal) throw new RangeError("Only non-fatal UTF-8 is supported")
      this.ignoreBOM = Boolean(options.ignoreBOM)
    }
    get encoding() { return "utf-8" }
    get fatal() { return false }
    decode(input = new Uint8Array(), { stream = false } = {}) {
      let data = bytes(input)
      if (this.#tail.length) {
        const joined = new Uint8Array(this.#tail.length + data.length)
        joined.set(this.#tail)
        joined.set(data, this.#tail.length)
        data = joined
      }
      // 保留跨块的 UTF-8 码点，直到收到后续字节或调用方结束解码。
      let end = data.length
      if (stream) {
        let i = end - 1
        while (i >= 0 && end - i <= 3 && (data[i] & 192) === 128) i--
        const lead = data[i]
        const n = lead >= 240 && lead <= 244 ? 4 : lead >= 224 && lead < 240 ? 3 :
          lead >= 194 && lead < 224 ? 2 : 1
        if (i >= 0 && end - i < n) end = i
      }
      this.#tail = data.slice(end)
      let value = decode(data.subarray(0, end))
      if (this.#first && !this.ignoreBOM) value = value.replace(/^\uFEFF/, "")
      this.#first = !stream || (this.#first && end === 0)
      return value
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

  function fromNative(id, prefetch = false) {
    if (!id) return null
    const token = {}
    const stream = new ReadableStream({
      type: "bytes",
      async pull(controller) {
        try {
          const chunk = await readNative(id, false)
          if (chunk === null) {
            abandoned.unregister(token)
            const request = controller.byobRequest
            controller.close()
            request?.respond(0)
          } else controller.enqueue(chunk)
        } catch (error) {
          controller.error(new TypeError(String(error)))
        }
      },
      cancel() {
        abandoned.unregister(token)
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
})(__gelatoEncode, __gelatoDecode, __gelatoRead)
