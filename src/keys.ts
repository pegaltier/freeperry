export type KeyName =
  | "char"
  | "paste"
  | "enter"
  | "escape"
  | "backspace"
  | "delete"
  | "tab"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "mouse"

export interface Key {
  name: KeyName
  /** The typed characters for "char" and "paste"; the lower-case letter for ctrl combinations. */
  text: string
  ctrl: boolean
  alt: boolean
  /** Set for mouse wheel events. */
  wheel?: "up" | "down"
}

const key = (name: KeyName, text = "", ctrl = false, alt = false): Key => ({ name, text, ctrl, alt })

/** Terminal modes the app switches on: bracketed paste, and SGR mouse reporting for the wheel. */
export const MODES_ON = (mouse: boolean): string => "\x1b[?2004h" + (mouse ? "\x1b[?1000h\x1b[?1006h" : "")
export const MODES_OFF = "\x1b[?1006l\x1b[?1000l\x1b[?2004l"

const CSI_NAMES: Record<string, KeyName> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "tab" }
const CSI_TILDE: Record<string, KeyName> = { "1": "home", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown", "7": "home", "8": "end" }

/**
 * Turns one chunk of raw terminal input into key events. A chunk can hold several keys, a
 * bracketed paste, or a run of typed characters; Perry hands them over as they arrived.
 */
export function parseKeys(chunk: string): Key[] {
  const out: Key[] = []
  let i = 0
  let run = ""
  const flush = () => {
    if (run) out.push(key("char", run))
    run = ""
  }
  while (i < chunk.length) {
    const c = chunk[i]!
    if (c === "\x1b") {
      flush()
      if (chunk.startsWith("\x1b[200~", i)) {
        const start = i + 6
        const end = chunk.indexOf("\x1b[201~", start)
        out.push(key("paste", chunk.slice(start, end < 0 ? undefined : end)))
        i = end < 0 ? chunk.length : end + 6
        continue
      }
      const next = chunk[i + 1]
      if (next === "[") {
        const m = /^\x1b\[([<0-9;]*)([A-Za-z~])/.exec(chunk.slice(i))
        if (!m) {
          out.push(key("escape"))
          i++
          continue
        }
        i += m[0].length
        const params = m[1]!
        const final = m[2]!
        if (params.startsWith("<")) {
          const [b] = params.slice(1).split(";").map(Number)
          if (b === 64 && final === "M") out.push({ ...key("mouse"), wheel: "up" })
          else if (b === 65 && final === "M") out.push({ ...key("mouse"), wheel: "down" })
          continue
        }
        const mod = Number(params.split(";")[1] ?? 1) - 1
        const alt = (mod & 2) !== 0
        const ctrl = (mod & 4) !== 0
        const name = final === "~" ? CSI_TILDE[params.split(";")[0]!] : CSI_NAMES[final]
        if (name) out.push(key(name, "", ctrl, alt))
        continue
      }
      if (next === "O") {
        const name = CSI_NAMES[chunk[i + 2] ?? ""]
        if (name) out.push(key(name))
        i += 3
        continue
      }
      if (next === "\r" || next === "\n") {
        out.push(key("enter", "", false, true))
        i += 2
        continue
      }
      if (next !== undefined) {
        const cp = chunk.codePointAt(i + 1)!
        const ch = String.fromCodePoint(cp)
        if (cp < 0x20) out.push(key("char", String.fromCharCode(cp + 96), true, true))
        else out.push(key("char", ch, false, true))
        i += 1 + ch.length
        continue
      }
      out.push(key("escape"))
      i++
      continue
    }
    if (c === "\r") {
      flush()
      out.push(key("enter"))
    } else if (c === "\n") {
      flush()
      out.push(key("char", "j", true))
    } else if (c === "\x7f" || c === "\b") {
      flush()
      out.push(key("backspace"))
    } else if (c === "\t") {
      flush()
      out.push(key("tab"))
    } else if (c < " ") {
      flush()
      out.push(key("char", String.fromCharCode(c.charCodeAt(0) + 96), true))
    } else run += c
    i++
  }
  flush()
  return out
}
