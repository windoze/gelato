import {host} from "gelato:node-internal"

const now = () => Number(host("time")) / 1e6
const entries = [], observers = new Set()
export class PerformanceEntry {
  constructor(name, type, startTime, duration, detail) {
    this.name = String(name)
    this.entryType = type
    this.startTime = startTime
    this.duration = duration
    this.detail = detail
  }
  toJSON() { return {...this} }
}
export class PerformanceMark extends PerformanceEntry {
  constructor(name, options = {}) {
    super(name, "mark", options.startTime ?? now(), 0, options.detail ?? null)
  }
}
export class PerformanceMeasure extends PerformanceEntry {}

class EntryList {
  constructor(list) { this.list = list }
  getEntries() { return [...this.list].sort((a,b) => a.startTime - b.startTime) }
  getEntriesByName(name,type) { return this.getEntries().filter(e => e.name === name && (!type || e.entryType === type)) }
  getEntriesByType(type) { return this.getEntries().filter(e => e.entryType === type) }
}

export class PerformanceObserver {
  static get supportedEntryTypes() { return ["mark","measure"] }
  #callback
  #types = new Set()
  #entries = []
  constructor(callback) {
    if (typeof callback !== "function") throw new TypeError("Expected a callback")
    this.#callback = callback
  }
  observe({type, entryTypes, buffered}) {
    if (type && entryTypes || !type && !Array.isArray(entryTypes)) throw new TypeError("Specify type or entryTypes")
    if (type) this.#types.add(type)
    else this.#types = new Set(entryTypes)
    observers.add(this)
    if (type && buffered) for (const item of entries) if (item.entryType === type) this._enqueue(item)
  }
  _enqueue(entry) {
    if (!this.#types.has(entry.entryType)) return
    if (this.#entries.push(entry) === 1) queueMicrotask(() => {
      if (this.#entries.length) this.#callback(new EntryList(this.takeRecords()), this)
    })
  }
  takeRecords() { return this.#entries.splice(0) }
  disconnect() { observers.delete(this); this.#types.clear(); this.#entries.length = 0 }
}

function record(item) {
  entries.push(item)
  for (const observer of observers) observer._enqueue(item)
  return item
}
function clear(type, name) {
  for (let i=entries.length-1;i>=0;i--) if (entries[i].entryType === type && (name === undefined || entries[i].name === name)) entries.splice(i,1)
}
function stamp(value) {
  if (typeof value === "number") return value
  const entry = entries.findLast(e => e.entryType === "mark" && e.name === value)
  if (!entry) throw new DOMException("Unknown performance mark " + value, "SyntaxError")
  return entry.startTime
}
const timeline = new EntryList(entries)
export const performance = {
  now, timeOrigin:Date.now()-now(),
  mark(name, options) { return record(new PerformanceMark(name,options)) },
  measure(name, start, end) {
    const opts = typeof start === "object" ? start : {start,end}
    if (opts.duration != null && (opts.start == null) === (opts.end == null))
      throw new TypeError("Expected one endpoint with duration")
    const from = stamp(opts.start ?? 0)
    const to = opts.end != null ? stamp(opts.end) : opts.duration != null ? from+opts.duration : now()
    const offset = opts.start == null && opts.duration != null ? to-opts.duration : from
    return record(new PerformanceMeasure(name,"measure",offset,to-offset,opts.detail ?? null))
  },
  getEntries:()=>timeline.getEntries(),
  getEntriesByName:(name, type)=>timeline.getEntriesByName(name, type),
  getEntriesByType:type=>timeline.getEntriesByType(type),
  clearMarks:name=>clear("mark",name),
  clearMeasures:name=>clear("measure",name)
}
Object.assign(globalThis, {performance, PerformanceEntry, PerformanceObserver, PerformanceMark, PerformanceMeasure})
export default {performance, PerformanceEntry, PerformanceObserver, PerformanceMark, PerformanceMeasure}
