const channels = new Map()
export class Channel {
  #subscribers = new Set()
  #stores = new Map()
  constructor(name) { this.name = name }
  subscribe(fn) { this.#subscribers.add(fn) }
  unsubscribe(fn) { return this.#subscribers.delete(fn) }
  get hasSubscribers() { return !!(this.#subscribers.size || this.#stores.size) }
  publish(message) { for (const f of this.#subscribers) f(message, this.name) }
  bindStore(store, transform) { this.#stores.set(store, transform) }
  unbindStore(store) { return this.#stores.delete(store) }
  runStores(message, fn, receiver, ...args) {
    const stores = this.#stores.entries()
    const dispatch = () => {
      const next = stores.next()
      if (next.done) {
        this.publish(message)
        return fn.apply(receiver, args)
      }
      const [store, transform] = next.value
      return store.run(transform ? transform(message) : message, dispatch)
    }
    return dispatch()
  }
}
export function channel(name) {
  if (!channels.has(name)) channels.set(name, new Channel(name))
  return channels.get(name)
}
export const subscribe = (n,f) => channel(n).subscribe(f)
export const unsubscribe = (n,f) => channel(n).unsubscribe(f)
export const hasSubscribers = n => channel(n).hasSubscribers

const phases = ["start","end","asyncStart","asyncEnd","error"]
class TracingChannel {
  constructor(name) {
    for (const key of phases)
      this[key] = typeof name === "string" ? channel("tracing:" + name + ":" + key) : name[key]
  }
  get hasSubscribers() { return phases.some(key => this[key].hasSubscribers) }
  subscribe(handlers) {
    for (const key of phases) if (handlers[key]) this[key].subscribe(handlers[key])
  }
  unsubscribe(handlers) {
    let ok = true
    for (const key of phases) if (handlers[key] && !this[key].unsubscribe(handlers[key])) ok = false
    return ok
  }
  #error(ctx, error) {
    ctx.error = error
    this.error.publish(ctx)
    throw error
  }
  #run(ctx, task) {
    return this.start.runStores(ctx, () => {
      try { return task() }
      catch (error) { this.#error(ctx, error) }
      finally { this.end.publish(ctx) }
    })
  }
  #finish(ctx, task) {
    return this.asyncStart.runStores(ctx, () => {
      try { return task() } finally { this.asyncEnd.publish(ctx) }
    })
  }
  traceSync(fn, ctx = {}, receiver, ...args) {
    if (!this.hasSubscribers) return fn.apply(receiver, args)
    return this.#run(ctx, () => ctx.result = fn.apply(receiver, args))
  }
  tracePromise(fn, ctx = {}, receiver, ...args) {
    if (!this.hasSubscribers) return fn.apply(receiver, args)
    return this.#run(ctx, () => Promise.resolve(fn.apply(receiver, args)).then(
      value => { ctx.result = value; return this.#finish(ctx, () => value) },
      error => { ctx.error = error; this.error.publish(ctx); return this.#finish(ctx, () => { throw error }) }
    ))
  }
  traceCallback(fn, position = -1, ctx = {}, receiver, ...args) {
    if (!this.hasSubscribers) return fn.apply(receiver, args)
    const index = position < 0 ? args.length + position : position
    const callback = args[index], trace = this
    args[index] = function(error, result, ...rest) {
      if (error) { ctx.error = error; trace.error.publish(ctx) }
      else ctx.result = result
      return trace.#finish(ctx, () => callback.call(this, error, result, ...rest))
    }
    return this.#run(ctx, () => fn.apply(receiver,args))
  }
}
export const tracingChannel = name => new TracingChannel(name)
export default {channel,subscribe,unsubscribe,hasSubscribers,tracingChannel,Channel}
