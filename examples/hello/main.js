import { add } from "./math.js"

console.log("Hello, Scoop!")
console.log(add(20, 22))

await new Promise(resolve => setTimeout(resolve, 100))

console.log("Done")
