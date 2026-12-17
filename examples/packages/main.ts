import { clsx } from "clsx"
import isOdd from "is-odd"

const position: number = 3
console.log(clsx("menu-item", { odd: isOdd(position) }))
