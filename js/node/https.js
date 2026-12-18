import {Server as HttpServer,ClientRequest} from "node:http"
export class Server extends HttpServer {
  constructor(options,handler){
    if(!options?.key||!options?.cert)throw new TypeError("Expected PEM cert and key")
    super({tls:{key:String(options.key),cert:String(options.cert)}},handler)
  }
}
export const createServer=(options,fn)=>new Server(options,fn)
export const request=(input,options,cb)=>new ClientRequest(input,options,cb,"https:")
export const get=(...args)=>request(...args).end()
export default {Server,createServer,get,request}
