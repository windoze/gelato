(() => {
  "use strict"

  class DOMException extends Error {
    constructor(message = "", name = "Error") {
      super(String(message))
      this.name = String(name)
      this.code = { AbortError: 20, TimeoutError: 23, DataCloneError: 25 }[name] ?? 0
    }
  }

  const abort = Symbol()
  class AbortSignal extends EventTarget {
    #reason
    #handler = null
    get onabort() { return this.#handler }
    set onabort(fn) {
      this.removeEventListener("abort", this.#handler)
      this.#handler = typeof fn === "function" ? fn : null
      this.addEventListener("abort", this.#handler)
    }

    constructor(token) {
      super()
      if (token !== abort) throw new TypeError("Illegal constructor")
    }
    get aborted() { return this.#reason !== undefined }
    get reason() { return this.#reason }
    throwIfAborted() { if (this.aborted) throw this.#reason }

    [abort](reason = new DOMException("The operation was aborted", "AbortError")) {
      if (this.aborted) return
      this.#reason = reason
      this.dispatchEvent(new Event("abort"))
    }

    static abort(reason) {
      const signal = new AbortSignal(abort)
      signal[abort](reason)
      return signal
    }

    static timeout(ms) {
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647) throw new RangeError("Invalid timeout")
      const signal = new AbortSignal(abort)
      setTimeout(() => signal[abort](new DOMException("Operation timed out", "TimeoutError")), ms)
      return signal
    }

    static any(signals) {
      const list = Array.from(signals)
      if (list.some(s => !(s instanceof AbortSignal))) throw new TypeError("Expected AbortSignal")
      const result = new AbortSignal(abort)
      const first = list.find(s => s.aborted)
      if (first) result[abort](first.reason)
      else for (const s of list) s.addEventListener("abort", () => result[abort](s.reason), { signal: result })
      return result
    }
  }

  class AbortController {
    #signal = new AbortSignal(abort)
    get signal() { return this.#signal }
    abort(reason) { this.#signal[abort](reason) }
  }

  Object.assign(globalThis, { AbortController, AbortSignal, DOMException })
})()
