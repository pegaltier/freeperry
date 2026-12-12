// The Perry side of the UI. Only the native build (src/main.ts) loads this file; Node never does.
import { Box, Text, run, useApp, useInput, useState, useStdout } from "perry/tui"
import { MODES_OFF, MODES_ON } from "./keys.ts"
import type { Host, TextStyle, Ui } from "./ui.ts"
import { themeFor } from "./ui.ts"

export const perryHost: Host = {
  run(ui: Ui): void {
    let modesMouse = ui.mouse
    process.stdout.write(MODES_ON(modesMouse))
    run(() => {
      const app = useApp()
      const stdout = useStdout()
      const [, setFrame] = useState(0)
      let frames = 0
      ui.redrawFn = () => {
        frames++
        setFrame(frames + Date.now())
      }
      useInput((chunk: string) => ui.input(chunk))
      if (ui.shouldStop) app.exit()
      if (ui.mouse !== modesMouse) {
        modesMouse = ui.mouse
        process.stdout.write(MODES_OFF + MODES_ON(modesMouse))
      }

      const theme = themeFor(ui.themeName)
      const lines = ui.render(stdout.columns(), stdout.rows())
      return Box(
        { flexDirection: "column" },
        lines.map((line) =>
          Box(
            { flexDirection: "row" },
            line.length ? line.map((span) => Text(span.text || " ", theme[span.style] as TextStyle)) : [Text(" ")],
          ),
        ),
      )
    })
    process.stdout.write(MODES_OFF)
  },
}
