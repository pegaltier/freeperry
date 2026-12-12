// Entry point of the native build: perry compile src/main.ts -o dist/freeperry
import { main } from "./cli.ts"
import { perryHost } from "./perry-app.ts"

main(process.argv.slice(2), perryHost).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`freeperry: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  },
)
