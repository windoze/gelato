import {asyncFile} from "gelato:node-internal"
export const promises={async lookup(host,opts={}){
  const rows=await asyncFile("lookup",host)
  const family=typeof opts==="number"?opts:opts.family
  const entries=rows.filter(r=>!family||r.family===family)
  if(!entries.length)throw Object.assign(new Error("Unknown host "+host),{code:"ENOTFOUND"})
  return opts.all?entries:entries[0]
}}
export function lookup(host,opts,cb){
  if(typeof opts==="function"){cb=opts;opts={}}
  promises.lookup(host,opts).then(v=>opts.all?cb(null,v):cb(null,v.address,v.family),cb)
}
export default {promises,lookup}
