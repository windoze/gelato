export function cursorTo(stream,x,y){return stream.write("\x1b["+(y==null?(x+1)+"G":(y+1)+";"+(x+1)+"H"))}
export const clearScreenDown=stream=>stream.write("\x1b[0J")
export const clearLine=(stream,dir)=>stream.write("\x1b["+(dir<0?1:dir>0?0:2)+"K")
export default {cursorTo,clearLine,clearScreenDown}
