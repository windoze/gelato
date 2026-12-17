const path = require("node:path")
const { greeting } = require("./greeting")
const { name } = require("./shop.json")
console.log(greeting(name), path.basename(__filename), require.main === module)
