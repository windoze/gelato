export const {setTimeout,clearTimeout}=globalThis
export const setImmediate=(fn,...args)=>setTimeout(fn,0,...args)
export const clearImmediate=clearTimeout
export const {setInterval,clearInterval}=globalThis
Object.assign(globalThis,{setImmediate,clearImmediate,setInterval,clearInterval})
export default {setTimeout,clearTimeout,setImmediate,clearImmediate,setInterval,clearInterval}
