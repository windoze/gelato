import {host} from "gelato:node-internal"
const now=()=>Number(host("time"))/1e6
export const performance={now,timeOrigin:Date.now()-now()}
globalThis.performance=performance
export default {performance}
