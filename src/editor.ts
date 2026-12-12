import type { Key } from "./keys.ts"
import { chunks } from "./text.ts"

/** A multi-line text buffer with a cursor, driven by Key events. Offsets are UTF-16 indexes into `value`. */
export class Editor {
  value = ""
  cursor = 0

  setValue(v: string): void {
    this.value = v
    this.cursor = v.length
  }

  insert(s: string): void {
    this.value = this.value.slice(0, this.cursor) + s + this.value.slice(this.cursor)
    this.cursor += s.length
  }

  private lineStart(at = this.cursor): number {
    return this.value.lastIndexOf("\n", at - 1) + 1
  }

  private lineEnd(at = this.cursor): number {
    const i = this.value.indexOf("\n", at)
    return i < 0 ? this.value.length : i
  }

  get line(): number {
    return this.value.slice(0, this.cursor).split("\n").length - 1
  }

  get lineCount(): number {
    return this.value.split("\n").length
  }

  private move(delta: -1 | 1): void {
    const col = this.cursor - this.lineStart()
    if (delta < 0) {
      const start = this.lineStart()
      if (start === 0) return
      const prevStart = this.lineStart(start - 1)
      this.cursor = Math.min(prevStart + col, start - 1)
    } else {
      const end = this.lineEnd()
      if (end >= this.value.length) return
      const nextEnd = this.lineEnd(end + 1)
      this.cursor = Math.min(end + 1 + col, nextEnd)
    }
  }

  /** Applies a key; returns whether the buffer or cursor handled it. Enter is left to the caller. */
  handle(k: Key): boolean {
    const v = this.value
    if (k.name === "char" && !k.ctrl && !k.alt) return this.insert(k.text), true
    if (k.name === "paste") return this.insert(k.text.replace(/\r\n?/g, "\n")), true
    if (k.name === "enter" && k.alt) return this.insert("\n"), true
    if (k.name === "char" && k.ctrl && !k.alt) {
      switch (k.text) {
        case "j": return this.insert("\n"), true
        case "a": return (this.cursor = this.lineStart()), true
        case "e": return (this.cursor = this.lineEnd()), true
        case "b": return this.handle({ ...k, name: "left", ctrl: false })
        case "f": return this.handle({ ...k, name: "right", ctrl: false })
        case "k":
          this.value = v.slice(0, this.cursor) + (this.cursor === this.lineEnd() ? v.slice(this.cursor + 1) : v.slice(this.lineEnd()))
          return true
        case "u":
          this.value = v.slice(0, this.lineStart()) + v.slice(this.cursor)
          this.cursor = this.lineStart()
          return true
        case "w": {
          const before = v.slice(0, this.cursor).replace(/\s*\S*$/, "")
          this.value = before + v.slice(this.cursor)
          this.cursor = before.length
          return true
        }
        default: return false
      }
    }
    switch (k.name) {
      case "backspace":
        if (this.cursor > 0) {
          const back = /[\ud800-\udfff]$/.test(v.slice(0, this.cursor)) && this.cursor > 1 ? 2 : 1
          this.value = v.slice(0, this.cursor - back) + v.slice(this.cursor)
          this.cursor -= back
        }
        return true
      case "delete":
        if (this.cursor < v.length) {
          const fwd = /^[\ud800-\udbff]/.test(v.slice(this.cursor)) ? 2 : 1
          this.value = v.slice(0, this.cursor) + v.slice(this.cursor + fwd)
        }
        return true
      case "left":
        if (k.ctrl || k.alt) this.cursor = v.slice(0, this.cursor).replace(/\s*\S*$/, "").length
        else if (this.cursor > 0) this.cursor -= /[\udc00-\udfff]$/.test(v.slice(0, this.cursor)) && this.cursor > 1 ? 2 : 1
        return true
      case "right":
        if (k.ctrl || k.alt) this.cursor += /^\s*\S*/.exec(v.slice(this.cursor))![0].length
        else if (this.cursor < v.length) this.cursor += /^[\ud800-\udbff]/.test(v.slice(this.cursor)) ? 2 : 1
        return true
      case "home": return (this.cursor = this.lineStart()), true
      case "end": return (this.cursor = this.lineEnd()), true
      case "up": return this.move(-1), true
      case "down": return this.move(1), true
      default: return false
    }
  }

  /** The text as screen rows of `width` columns, and where the cursor falls among them. */
  rows(width: number): { rows: string[]; cursorRow: number; cursorCol: number } {
    const rows: string[] = []
    let cursorRow = 0
    let cursorCol = 0
    let offset = 0
    for (const line of this.value.split("\n")) {
      const pieces = chunks(line, Math.max(1, width))
      let at = offset
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!
        const last = i === pieces.length - 1
        const end = at + piece.length
        if (this.cursor >= at && (this.cursor < end || (last && this.cursor <= end))) {
          cursorRow = rows.length
          cursorCol = this.cursor - at
        }
        rows.push(piece)
        at = end
      }
      offset += line.length + 1
    }
    return { rows, cursorRow, cursorCol }
  }
}
