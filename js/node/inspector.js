import {EventEmitter} from "node:events"
import {isAbsolute} from "node:path"
import {pathToFileURL} from "node:url"
import {inspectMessage} from "gelato:node-internal"

// V8 reports vm.Script origins verbatim. Inspector consumers use file URLs
// to correlate absolute filenames with original sources and source maps.
function normalizeOrigin(script) {
  if (script.url && isAbsolute(script.url)) script.url = pathToFileURL(script.url).href
}

// scoop.v8 exposes one local DevTools session per isolate.
let active
const error = (code, message) => Object.assign(new Error(message), {code})

export class Session extends EventEmitter {
  #id = 0
  #pending = new Map()
  #connection

  connect() {
    if (active) throw error("ERR_INSPECTOR_ALREADY_CONNECTED", "Inspector session already connected")
    const receive = text => {
      if (receive !== this.#connection) return
      const message = JSON.parse(text)
      if (message.method === "Debugger.scriptParsed") normalizeOrigin(message.params)
      if (message.method === "Profiler.preciseCoverageDeltaUpdate") message.params.result.forEach(normalizeOrigin)
      if (message.id === undefined) {
        this.emit(message.method, message)
        this.emit("inspectorNotification", message)
        return
      }
      const request = this.#pending.get(message.id)
      this.#pending.delete(message.id)
      if (!request) return
      const {method, callback} = request
      if (method === "Profiler.takePreciseCoverage") message.result?.result?.forEach(normalizeOrigin)
      if (message.error) {
        const {code, message: description} = message.error
        callback(error("ERR_INSPECTOR_COMMAND", `Inspector error ${code}: ${description}`))
      } else callback(null, message.result)
    }
    inspectMessage("", receive)
    this.#connection = receive
    active = this
  }

  post(method, params, callback) {
    if (typeof params === "function") { callback = params; params = undefined }
    if (typeof method !== "string") throw new TypeError("Inspector method must be a string")
    if (params != null && typeof params !== "object") throw new TypeError("Expected inspector parameters")
    if (callback !== undefined && typeof callback !== "function") throw new TypeError("Expected a callback")
    if (active !== this) throw error("ERR_INSPECTOR_NOT_CONNECTED", "Inspector session is not connected")
    const id = ++this.#id
    const text = JSON.stringify({id, method, params: params ?? undefined})
    inspectMessage(text, null)
    if (callback) this.#pending.set(id, {method, callback})
  }

  disconnect() {
    if (active !== this) return
    active = undefined
    this.#connection = undefined
    inspectMessage("", null)
    for (const {callback} of this.#pending.values())
      queueMicrotask(() => callback(error("ERR_INSPECTOR_CLOSED", "Inspector session closed")))
    this.#pending.clear()
  }
}

export const url = () => undefined
export const console = globalThis.console
export default {Session, url, console}
