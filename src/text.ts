/** Terminal columns taken by a string: wide (CJK, emoji) characters count 2, combining marks 0. */
export function widthOf(s: string): number {
  let w = 0
  for (const ch of s) w += charWidth(ch.codePointAt(0)!)
  return w
}

function charWidth(c: number): number {
  if (c === 0 || (c >= 0x300 && c <= 0x36f) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) return 0
  if (c < 0x1100) return 1
  if (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  ) return 2
  return 1
}

/** Cuts a string to at most `width` columns, ending in an ellipsis when it was shortened. */
export function truncate(s: string, width: number): string {
  if (widthOf(s) <= width) return s
  if (width <= 0) return ""
  let out = ""
  let w = 0
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0)!)
    if (w + cw > width - 1) break
    out += ch
    w += cw
  }
  return out + "…"
}

/** Splits one string into pieces of at most `width` columns, never inside a character. */
export function chunks(s: string, width: number): string[] {
  const out: string[] = []
  let cur = ""
  let w = 0
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0)!)
    if (w + cw > width && cur) {
      out.push(cur)
      cur = ""
      w = 0
    }
    cur += ch
    w += cw
  }
  out.push(cur)
  return out
}

/** Word-wraps one line to the width; words longer than the width are split. Leading indentation is kept. */
export function wrap(line: string, width: number): string[] {
  width = Math.max(1, width)
  if (widthOf(line) <= width) return [line]
  const indent = /^\s*/.exec(line)![0]
  const words = line.slice(indent.length).split(/ +/).filter(Boolean)
  const out: string[] = []
  let cur = indent
  for (const word of words) {
    const sep = cur.trim() ? " " : ""
    if (widthOf(cur + sep + word) <= width) {
      cur += sep + word
      continue
    }
    if (cur.trim()) out.push(cur)
    if (widthOf(indent + word) <= width) cur = indent + word
    else {
      const parts = chunks(indent + word, width)
      cur = parts.pop() ?? ""
      out.push(...parts)
    }
  }
  out.push(cur)
  return out
}
