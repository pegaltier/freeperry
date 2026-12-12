import { wrap } from "./text.ts"

export type StyleName =
  | "plain"
  | "user"
  | "muted"
  | "note"
  | "ok"
  | "fail"
  | "heading"
  | "primary"
  | "highlight"
  | "code"
  | "link"
  | "bold"
  | "cursor"

export interface Span {
  text: string
  style: StyleName
}

export type Line = Span[]

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\))/

/** Styles inline `code`, **bold** and [links](url) in one already wrapped row. */
function inline(text: string, base: StyleName): Line {
  const out: Line = []
  for (const part of text.split(INLINE)) {
    if (!part) continue
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) out.push({ text: part.slice(1, -1), style: "code" })
    else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) out.push({ text: part.slice(2, -2), style: "bold" })
    else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
      if (link) out.push({ text: link[1]!, style: "link" }, { text: ` (${link[2]})`, style: "muted" })
      else out.push({ text: part, style: base })
    }
  }
  return out.length ? out : [{ text: "", style: base }]
}

/** Lays markdown out to the width: headings, fenced code, quotes, lists and inline spans. */
export function markdownLines(md: string, width: number): Line[] {
  const out: Line[] = []
  let fence = false
  for (const raw of md.replace(/\s+$/, "").split("\n")) {
    if (/^\s*```/.test(raw)) {
      fence = !fence
      continue
    }
    if (fence) {
      for (const w of wrap(raw, width)) out.push([{ text: `  ${w}`, style: "code" }])
      continue
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(raw)
    if (heading) {
      for (const w of wrap(heading[1]!, width)) out.push([{ text: w, style: "heading" }])
      continue
    }
    const quote = /^>\s?(.*)$/.exec(raw)
    if (quote) {
      for (const w of wrap(quote[1]!, width - 2)) out.push([{ text: "▎ ", style: "muted" }, ...inline(w, "muted")])
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (bullet) {
      const pad = bullet[1]!
      wrap(bullet[2]!, width - pad.length - 2).forEach((w, i) =>
        out.push([{ text: i === 0 ? `${pad}• ` : `${pad}  `, style: "plain" }, ...inline(w, "plain")]),
      )
      continue
    }
    for (const w of wrap(raw, width)) out.push(inline(w, "plain"))
  }
  return out
}
