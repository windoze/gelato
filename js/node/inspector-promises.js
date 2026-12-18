import {Session as CallbackSession, url, console} from "node:inspector"

export class Session extends CallbackSession {
  post(method, params) {
    return new Promise((resolve, reject) => {
      super.post(method, params, (error, result) => error ? reject(error) : resolve(result))
    })
  }
}

export {url, console}
export default {Session, url, console}
