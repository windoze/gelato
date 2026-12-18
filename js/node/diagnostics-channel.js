const channels=new Map()
export class Channel {
  constructor(name){this.name=name;this.subscribers=new Set()}
  subscribe(fn){this.subscribers.add(fn)}
  unsubscribe(fn){return this.subscribers.delete(fn)}
  get hasSubscribers(){return this.subscribers.size>0}
  publish(message){for(const f of this.subscribers)f(message,this.name)}
}
export function channel(name){if(!channels.has(name))channels.set(name,new Channel(name));return channels.get(name)}
export const subscribe=(n,f)=>channel(n).subscribe(f),unsubscribe=(n,f)=>channel(n).unsubscribe(f),hasSubscribers=n=>channel(n).hasSubscribers
export default {channel,subscribe,unsubscribe,hasSubscribers}
