import "node:async_hooks"
import {registerBuiltin} from "gelato:node-internal"
export let {setTimeout,clearTimeout,setInterval,clearInterval}=globalThis
export let setImmediate=(fn,...args)=>setTimeout(fn,0,...args)
export let clearImmediate=clearTimeout
Object.assign(globalThis,{setImmediate,clearImmediate})
const timers={setTimeout,clearTimeout,setImmediate,clearImmediate,setInterval,clearInterval}
registerBuiltin(()=>{({setTimeout,clearTimeout,setImmediate,clearImmediate,setInterval,clearInterval}=timers)})
export default timers
