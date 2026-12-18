import {host,subscribe,control,ref,system} from "gelato:node-internal"
import {Buffer} from "node:buffer"
import {serialize,deserialize} from "node:v8"
import {EventEmitter} from "node:events"

export function setupIPC(target, id, mode, childSide = false) {
  const advanced = mode === "advanced"
  const queue = []
  let referenced = !childSide
  const refresh = () => ref(id, referenced || queue.length > 0)
  const closed = () => Object.assign(new Error("Channel closed"), {code:"ERR_IPC_CHANNEL_CLOSED"})
  const channel = Object.assign(new EventEmitter(), {
    ref(){referenced = true; refresh(); return this},
    unref(){referenced = false; refresh(); return this}
  })
  target.channel = channel
  target.connected = true
  target.send = (value, ...args) => {
    const cb = typeof args.at(-1) === "function" ? args.pop() : undefined
    const frame = advanced ? serialize(value).toString("base64") : JSON.stringify(value)
    if (frame === undefined) throw new TypeError("Expected a message")
    if (!target.connected || !control(id, "message", frame)) {
      queueMicrotask(() => cb ? cb(closed()) : target.emit("error", closed()))
      return false
    }
    queue.push(cb)
    refresh()
    return queue.length < 64
  }
  target.disconnect = () => {
    if (!target.connected) return
    target.connected = false
    channel.ref()
    control(id, "disconnect")
  }
  if (childSide) {
    const counted = type => type === "message" || type === "disconnect"
    target.on("newListener", type => { if (counted(type)) channel.ref() })
    target.on("removeListener", type => {
      if (counted(type) && !target.listenerCount("message") && !target.listenerCount("disconnect")) channel.unref()
    })
  }
  subscribe(id, (kind, data) => {
    if (kind === "message") target.emit("message", advanced ? deserialize(Buffer.from(data,"base64")) : JSON.parse(data))
    if (kind === "sent") {queue.shift()?.(null); refresh()}
    if (kind === "error" && target.listenerCount("error")) target.emit("error",Object.assign(new Error(data.error),data))
    if (kind === "close") {
      target.connected = false
      target.channel = null
      for (const cb of queue.splice(0)) cb?.(closed())
      target.emit("disconnect")
    }
  })
  refresh()
}

export function inheritIPC(proc) {
  if (system.worker || !system.env.GELATO_IPC_FD) return
  delete system.env.GELATO_IPC_FD
  const pair = host("ipc")
  if (pair) setupIPC(proc, ...pair, true)
}
