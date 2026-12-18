(() => {
  const state = new WeakMap()
  class Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError("An event type is required")
      state.set(this, {type: String(type), target: null, current: null, time: Date.now(),
        bubbles: !!init?.bubbles, cancelable: !!init?.cancelable, composed: !!init?.composed,
        canceled: false, stop: false, immediate: false, passive: false})
    }
    get type() { return state.get(this).type }
    get target() { return state.get(this).target }
    get srcElement() { return this.target }
    get currentTarget() { return state.get(this).current }
    get timeStamp() { return state.get(this).time }
    get eventPhase() { return this.currentTarget ? 2 : 0 }
    get bubbles() { return state.get(this).bubbles }
    get cancelable() { return state.get(this).cancelable }
    get composed() { return state.get(this).composed }
    get isTrusted() { return false }
    get defaultPrevented() { return state.get(this).canceled }
    get cancelBubble() { return state.get(this).stop }
    set cancelBubble(value) { if (value) this.stopPropagation() }
    get returnValue() { return !this.defaultPrevented }
    set returnValue(value) { if (!value) this.preventDefault() }
    preventDefault() {
      const s = state.get(this)
      if (s.cancelable && !s.passive) s.canceled = true
    }
    stopPropagation() { state.get(this).stop = true }
    stopImmediatePropagation() { this.stopPropagation(); state.get(this).immediate = true }
    composedPath() { return this.currentTarget ? [this.currentTarget] : [] }
  }
  for (const [name, value] of Object.entries({NONE:0, CAPTURING_PHASE:1, AT_TARGET:2, BUBBLING_PHASE:3})) {
    Object.defineProperty(Event, name, {value})
    Object.defineProperty(Event.prototype, name, {value})
  }
  class CustomEvent extends Event {
    #detail
    constructor(type, init = {}) { super(...arguments); this.#detail = init?.detail ?? null }
    get detail() { return this.#detail }
  }
  class MessageEvent extends Event {
    constructor(type, init = {}) {
      super(...arguments)
      for (const [key, value] of Object.entries({data:null, origin:"", lastEventId:"", source:null, ports:[]}))
        Object.defineProperty(this, key, {value:init?.[key] ?? value, enumerable:true})
    }
  }
  const capture = opts => typeof opts === "boolean" ? opts : !!opts?.capture
  class EventTarget {
    #types = new Map()
    addEventListener(type, fn, opts) {
      if (fn == null) return
      if (typeof fn !== "function" && typeof fn !== "object") throw new TypeError("Invalid event listener")
      type = String(type)
      const signal = opts?.signal
      if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError("Expected an AbortSignal")
      if (signal?.aborted) return
      const list = this.#types.get(type) ?? new Set()
      const cap = capture(opts)
      for (const item of list) if (item.fn === fn && item.cap === cap) return
      const remove = () => this.removeEventListener(type, fn, cap)
      list.add({fn, cap, once:!!opts?.once, passive:!!opts?.passive, signal, remove})
      this.#types.set(type, list)
      signal?.addEventListener("abort", remove, {once:true})
    }
    removeEventListener(type, fn, opts) {
      type = String(type)
      const list = this.#types.get(type)
      if (!list) return
      const cap = capture(opts)
      for (const item of list) if (item.fn === fn && item.cap === cap) {
        list.delete(item)
        if (!list.size) this.#types.delete(type)
        item.signal?.removeEventListener("abort", item.remove)
        break
      }
    }
    dispatchEvent(event) {
      const s = state.get(event)
      if (!s) throw new TypeError("Expected an Event")
      if (s.current) throw new DOMException("Event already dispatching", "InvalidStateError")
      s.current = s.target = this
      const list = this.#types.get(s.type)
      try {
        // 快照排除分发过程中新增的监听器，移除操作则立即生效。
        for (const item of list ? [...list] : []) {
          if (s.immediate) break
          if (!list.has(item)) continue
          if (item.once) item.remove()
          s.passive = item.passive
          try {
            if (typeof item.fn === "function") item.fn.call(this, event)
            else item.fn.handleEvent(event)
          } catch (error) { console.error(error) }
        }
      } finally {
        s.current = null
        s.passive = s.stop = s.immediate = false
      }
      return !s.canceled
    }
  }
  for (const C of [Event, EventTarget, CustomEvent, MessageEvent])
    Object.defineProperty(C.prototype, Symbol.toStringTag, {value:C.name, configurable:true})
  Object.assign(globalThis, {Event, EventTarget, CustomEvent, MessageEvent})
})()
