import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Agent, type Hooks } from "./agent.ts"
import { PROVIDERS, removeKey, saveKey, statusLines } from "./admin.ts"
import { credentialFor, DEFAULT_MODELS, loadAuth, loadConfig, paths, updateConfig, writeJson, type ProviderName } from "./config.ts"
import { expandCommand, skillsFor, userCommands } from "./context.ts"
import { exportHtml } from "./export.ts"
import { contextWindow, formatCost, formatDuration, formatTokens } from "./meter.ts"
import { callTool, listTools } from "./mcp.ts"
import { createProvider, type Provider } from "./providers.ts"
import { Session, type Event } from "./session.ts"
import { terminalHooks } from "./terminal-hooks.ts"
import { Editor } from "./editor.ts"
import { parseKeys, type Key } from "./keys.ts"
import { markdownLines, type Line, type Span, type StyleName } from "./screen.ts"
import { truncate, widthOf } from "./text.ts"
import { closest, COMMANDS, KEYS, lastCodeBlock, rowsFor, type Row } from "./viewmodel.ts"

export interface UiOptions {
  session: Session
  /** Builds a provider for a name; null when it has no credentials. */
  makeProvider: (name: ProviderName) => Provider | null
  /** Runs the terminal until the UI asks it to stop. Without one, only headless use works. */
  host?: Host
}

/** The terminal side of the UI: feeds raw input to `ui.input` and paints `ui.render` until `ui.stop` is called. */
export interface Host {
  run(ui: Ui): Promise<void> | void
}

interface CacheEntry {
  row: Row
  lines: Line[] | null
}

interface Picker {
  title: string
  items: { value: string; label: string }[]
  index: number
  onPick: (value: string) => void
  keys?: (key: Key, value: string) => boolean
}

export interface TextStyle {
  color?: string
  bold?: boolean
  dimColor?: boolean
  underline?: boolean
  inverse?: boolean
}

export type Theme = Record<StyleName, TextStyle>

const auto: Theme = {
  plain: {},
  user: { color: "blue" },
  muted: { dimColor: true },
  note: { dimColor: true },
  ok: { color: "green", bold: true },
  fail: { color: "red", bold: true },
  heading: { color: "yellow", bold: true },
  primary: { color: "yellow", bold: true },
  highlight: { inverse: true },
  code: { color: "yellow" },
  link: { color: "cyan", underline: true },
  bold: { bold: true },
  cursor: { inverse: true },
}

const dark: Theme = {
  ...auto,
  user: { color: "#6cb6ff" },
  muted: { color: "#8b8b94" },
  note: { color: "#8b8b94" },
  ok: { color: "#5fd38d", bold: true },
  fail: { color: "#ff6b6b", bold: true },
  heading: { color: "#ffd2a1", bold: true },
  primary: { color: "#ff8a2a", bold: true },
  code: { color: "#e6c07b" },
  link: { color: "#6cb6ff", underline: true },
}

const light: Theme = {
  ...auto,
  user: { color: "#1d4ed8" },
  muted: { color: "#6b6b70" },
  note: { color: "#6b6b70" },
  ok: { color: "#15803d", bold: true },
  fail: { color: "#b91c1c", bold: true },
  heading: { color: "#7c2d12", bold: true },
  primary: { color: "#c2410c", bold: true },
  code: { color: "#92400e" },
  link: { color: "#1d4ed8", underline: true },
}

export function themeFor(name: "auto" | "dark" | "light"): Theme {
  return name === "dark" ? dark : name === "light" ? light : auto
}

const MENU_ROWS = 10
const BELL_AFTER_MS = 30_000

export class Ui {
  session: Session
  agent: Agent
  readonly opts: UiOptions

  readonly editor = new Editor()
  get draft(): string {
    return this.editor.value
  }
  set draft(v: string) {
    this.editor.setValue(v)
  }
  history: string[] = []
  historyAt = -1
  stash = ""
  busy = false
  running: { command: string; since: number } | null = null
  liveOutput = ""
  streaming = ""
  thinking = ""
  scroll = 0
  expanded = false
  picker: Picker | null = null
  find: { query: string; matchLine: number; shown: number } | null = null
  images: string[] = []
  toast = ""
  theme: Theme
  themeName: "auto" | "dark" | "light"
  mouse: boolean
  private abort: AbortController | null = null
  private lastEscape = 0
  /** Set by the host: asks for a repaint. */
  redrawFn: () => void = () => {}
  private after: (() => void) | null = null
  private cache: { key: string; rows: CacheEntry[] } | null = null
  private stopped = false
  private quitting = false
  private exitCode = 0
  private tick: ReturnType<typeof setInterval> | null = null
  private turnStart = 0
  private pendingTurn: Extract<Event, { t: "turn" }> | null = null
  private lastLines: string[] = []

  constructor(opts: UiOptions) {
    this.opts = opts
    this.session = opts.session
    const config = loadConfig()
    this.themeName = config.theme ?? "auto"
    this.theme = themeFor(this.themeName)
    this.mouse = config.mouse ?? true
    const provider = opts.makeProvider(this.session.meta.provider)
    this.agent = new Agent(this.session, provider ?? ({ name: this.session.meta.provider, complete: async () => { throw new Error("no credentials: use /login") } } as Provider), config)
    this.history = readHistory()
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle

  /** Runs until the user quits. Editors and suspension take the terminal, so the host is restarted around them. */
  async run(): Promise<number> {
    const host = this.opts.host
    if (!host) throw new Error("the interactive UI needs the native build; use -p for headless runs")
    this.noteStart()
    while (!this.quitting) {
      this.stopped = false
      this.tick = setInterval(() => {
        if (this.busy) this.redrawFn()
      }, 250)
      await host.run(this)
      if (this.tick) clearInterval(this.tick)
      const next = this.after
      this.after = null
      next?.()
    }
    this.abort?.abort()
    writeHistory(this.history)
    // The conversation stays in the terminal's scrollback.
    for (const line of this.lastLines.slice(-40)) process.stdout.write(line + "\n")
    return this.exitCode
  }

  /** Whether the host should leave its run loop. */
  get shouldStop(): boolean {
    return this.stopped
  }

  private stop(): void {
    this.stopped = true
    this.redrawFn()
  }

  /** Raw terminal input from the host. */
  input(chunk: string): void {
    for (const key of parseKeys(chunk)) this.keys(key)
    this.redrawFn()
  }

  private noteStart(): void {
    const meta = this.session.meta
    if (credentialFor(meta.provider).source === "none" && meta.provider !== "openai-chat") {
      this.note(
        "No credentials yet. Use /login to paste an API key, or set OPENAI_API_KEY / ANTHROPIC_API_KEY. Nothing is sent until one is there.",
      )
      this.openLogin()
    }
  }

  private leaveFor(fn: () => void): void {
    this.after = fn
    this.stop()
  }

  private editExternally(file: string, then: () => void): void {
    const editor = process.env.VISUAL || process.env.EDITOR || "vi"
    this.leaveFor(() => {
      const [cmd, ...args] = editor.split(/\s+/)
      spawnSync(cmd!, [...args, file], { stdio: "inherit" })
      then()
    })
  }

  private suspend(): void {
    this.leaveFor(() => {
      process.kill(process.pid, "SIGSTOP")
    })
  }

  note(text: string): void {
    this.session.log({ t: "note", at: Date.now(), text })
    this.scroll = 0
    this.redrawFn()
  }

  private flash(text: string): void {
    this.toast = text
    this.redrawFn()
    setTimeout(() => {
      if (this.toast === text) {
        this.toast = ""
        this.redrawFn()
      }
    }, 3000)
  }

  // ---------------------------------------------------------------------------------------------
  // Turns

  async send(raw: string): Promise<void> {
    const text = raw.trim()
    if (!text && !this.images.length) return
    this.remember(text)

    if (this.busy) {
      this.agent.queue(text)
      this.flash(`queued (${this.agent.queuedCount})`)
      return
    }
    if (text === "?") return void this.help()
    if (text.startsWith("/")) return void (await this.slash(text))
    if (text.startsWith("!!")) return void (await this.shell(text.slice(2).trim(), false))
    if (text.startsWith("!")) return void (await this.shell(text.slice(1).trim(), true))
    await this.turn(text)
  }

  private remember(text: string): void {
    if (!text || this.history[this.history.length - 1] === text) return
    this.history.push(text)
    if (this.history.length > 500) this.history.shift()
    this.historyAt = -1
  }

  async turn(text: string): Promise<void> {
    if (!this.agent.provider) return
    if (credentialFor(this.session.meta.provider).source === "none" && this.session.meta.provider !== "openai-chat") {
      this.note("No credentials for this provider. Use /login.")
      return this.openLogin()
    }
    const images = this.images.splice(0)
    this.busy = true
    this.scroll = 0
    this.turnStart = Date.now()
    this.abort = new AbortController()
    this.pendingTurn = { t: "turn", at: this.turnStart, text, images, snapshot: null, transcriptLen: this.session.transcript.messages.length }
    const hooks: Hooks = {
      onText: (d) => {
        this.streaming += d
        this.redrawFn()
      },
      onThinking: (d) => {
        this.thinking += d
        this.redrawFn()
      },
      onCommandStart: (call) => {
        this.running = { command: call.args.command ?? "", since: Date.now() }
        this.liveOutput = ""
        this.redrawFn()
      },
      onCommandOutput: (c) => {
        this.liveOutput += c
        if (this.liveOutput.length > 20_000) this.liveOutput = this.liveOutput.slice(-10_000)
        this.redrawFn()
      },
      onEvent: (e) => {
        if (e.t === "turn") this.pendingTurn = null
        if (e.t === "assistant") {
          this.streaming = ""
          if (this.thinking && loadConfig().show_thinking) {
            this.session.log({ t: "thinking", at: Date.now(), text: this.thinking.trim() })
          }
          this.thinking = ""
        }
        if (e.t === "command") {
          this.running = null
          this.liveOutput = ""
        }
        this.redrawFn()
      },
    }
    try {
      this.redrawFn()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await this.agent.run(text, { images, signal: this.abort.signal, hooks })
    } catch (e) {
      this.note(`Error: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.busy = false
      this.running = null
      this.streaming = ""
      this.thinking = ""
      this.pendingTurn = null
      this.abort = null
      const took = Date.now() - this.turnStart
      const mode = loadConfig().notify ?? "bell"
      if (took > BELL_AFTER_MS && mode !== "off") {
        if (mode === "system" && process.platform === "darwin") {
          spawnSync("osascript", ["-e", 'display notification "Turn finished" with title "Freehand"'])
        } else process.stdout.write("\x07")
      }
      this.redrawFn()
    }
  }

  private interrupt(): void {
    this.abort?.abort()
    this.flash("stopping…")
  }

  private async shell(command: string, share: boolean): Promise<void> {
    if (!command) return
    const { runBash } = await import("./bash.ts")
    this.busy = true
    this.running = { command, since: Date.now() }
    this.redrawFn()
    const r = await runBash({ command, cwd: this.session.meta.cwd, timeout: 120 })
    this.busy = false
    this.running = null
    this.session.log({ t: "command", at: Date.now(), command, output: r.output, exitCode: r.exitCode, ms: r.durationMs })
    if (share) {
      this.session.transcript.append({ role: "user", content: `I ran \`${command}\`:\n\n${r.output}` })
      this.session.transcript.save()
    }
    this.redrawFn()
  }

  // ---------------------------------------------------------------------------------------------
  // Slash commands

  private async slash(line: string): Promise<void> {
    const [head, ...rest] = line.slice(1).split(/\s+/)
    const name = (head ?? "").toLowerCase()
    const arg = rest.join(" ").trim()
    const meta = this.session.meta
    const cwd = meta.cwd

    switch (name) {
      case "model":
      case "models":
        if (arg) return this.setModel(arg)
        await this.pickModel()
        return
      case "effort":
        return this.pick("Reasoning effort", ["low", "medium", "high", "default"].map((v) => ({ value: v, label: v })), (v) => {
          meta.effort = v === "default" ? undefined : (v as "low" | "medium" | "high")
          this.session.saveMeta()
          updateConfig({ effort: meta.effort })
        })
      case "thinking": {
        const on = !(loadConfig().show_thinking ?? false)
        updateConfig({ show_thinking: on })
        return this.note(`Thinking is ${on ? "shown" : "hidden"}.`)
      }
      case "theme": {
        const choose = (v: string) => {
          this.themeName = v as "auto" | "dark" | "light"
          this.theme = themeFor(this.themeName)
          updateConfig({ theme: this.themeName })
          this.leaveFor(() => {}) // restart the app with the new palette
        }
        return arg ? choose(arg) : this.pick("Theme", ["auto", "dark", "light"].map((v) => ({ value: v, label: v })), choose)
      }
      case "resume":
        return this.pickSession(false)
      case "init":
        return void (await this.turn(
          "Write an AGENTS.md for this repository: how to build, test and lint it, its layout, and the conventions a new contributor must follow. Look at the code first, and keep the file short.",
        ))
      case "review":
        return void (await this.turn(
          "Review the uncommitted changes in this repository (git status, git diff). Report bugs, risky changes and missing tests, with file and line references. Do not modify files.",
        ))
      case "context":
        this.session.transcript.save()
        return this.editExternally(this.session.transcript.path, () => {})
      case "skills": {
        const skills = skillsFor(cwd, meta.trusted)
        return this.note(skills.length ? skills.map((s) => `${s.name}: ${s.description}\n  ${s.path}`).join("\n") : "No skills.")
      }
      case "diff":
        return this.diff(arg)
      case "undo":
        return this.pickRewind()
      case "copy":
        return this.copy(arg)
      case "fork":
      case "branch": {
        const copy = this.session.fork()
        this.switchTo(copy)
        return this.note(`Forked from ${meta.id}.`)
      }
      case "vim":
        return this.note("Vim keys are not available in this build; the usual editing keys work (Ctrl-A, Ctrl-E, Ctrl-W, Ctrl-K, Ctrl-U).")
      case "mouse": {
        this.mouse = !this.mouse
        updateConfig({ mouse: this.mouse })
        this.note(`Mouse ${this.mouse ? "on: the app handles scrolling" : "off: the terminal handles selection and scrolling"}.`)
        return this.leaveFor(() => {})
      }
      case "export": {
        const out = arg || join(cwd, `freehand-${meta.id}.html`)
        writeFileSync(out, exportHtml(this.session))
        return this.note(`Saved ${out}`)
      }
      case "status":
        return this.note(this.statusText())
      case "usage":
        return this.note(this.usageText())
      case "new":
      case "clear":
        this.switchTo(Session.create({ cwd, provider: meta.provider, model: meta.model, effort: meta.effort, trusted: meta.trusted }))
        return
      case "rename":
        if (!arg) return this.note("Usage: /rename NAME")
        this.session.rename(arg)
        return this.flash("renamed")
      case "mcp":
        return void (await this.mcp(arg))
      case "login":
        return this.openLogin()
      case "logout":
        return this.openLogout()
      case "help":
        return this.help()
      case "quit":
      case "exit":
        return this.quit()
    }

    const skill = skillsFor(cwd, meta.trusted).find((s) => s.name === name)
    if (skill) {
      return void (await this.turn(`Use the skill "${skill.name}" (read ${skill.path} first).${arg ? `\n\n${arg}` : ""}`))
    }
    const cmd = userCommands(cwd, meta.trusted).find((c) => c.name === name)
    if (cmd) return void (await this.turn(expandCommand(cmd, arg)))

    const all = [...COMMANDS.map((c) => c.name), ...skillsFor(cwd, meta.trusted).map((s) => s.name), ...userCommands(cwd, meta.trusted).map((c) => c.name)]
    const guess = closest(name, all)
    this.note(`No command /${name}.${guess ? ` Did you mean /${guess}?` : ""} Nothing was sent to the model.`)
  }

  private help(): void {
    const groups = ["session", "model", "view", "tools", "account"] as const
    const lines: string[] = []
    for (const g of groups) {
      lines.push(`${g}:`)
      for (const c of COMMANDS.filter((x) => x.group === g)) lines.push(`  /${c.name.padEnd(10)} ${c.description}`)
    }
    lines.push("", "keys:", ...KEYS.map(([k, d]) => `  ${k.padEnd(24)} ${d}`))
    this.note(lines.join("\n"))
  }

  private statusText(): string {
    const m = this.session.meta
    const t = m.totals
    return [
      `session   ${m.id}${m.title ? ` · ${m.title}` : ""}`,
      `folder    ${m.cwd}`,
      `model     ${m.provider} · ${m.model}${m.effort ? ` · effort ${m.effort}` : ""}`,
      `context   ${formatTokens(t.context)} of ${formatTokens(contextWindow(m.model))}`,
      ...statusLines().map((l) => `auth      ${l}`),
      `skills    ${skillsFor(m.cwd, m.trusted).length}`,
      `mcp       ${Object.keys(loadConfig().mcp_servers ?? {}).join(", ") || "none"}`,
    ].join("\n")
  }

  private usageText(): string {
    const t = this.session.meta.totals
    const share = t.input ? Math.round((t.cached / t.input) * 100) : 0
    return `turns ${t.turns} · input ${formatTokens(t.input)} (${share}% cached) · output ${formatTokens(t.output)} · cost ${formatCost(t.cost)} · elapsed ${formatDuration(t.elapsedMs)}`
  }

  private switchTo(session: Session): void {
    this.session = session
    this.agent = new Agent(session, this.opts.makeProvider(session.meta.provider) ?? this.agent.provider, loadConfig())
    this.scroll = 0
    this.cache = null
    this.redrawFn()
  }

  private setModel(model: string): void {
    const meta = this.session.meta
    const provider: ProviderName = meta.provider === "copilot" ? "copilot" : /^claude/i.test(model) ? "anthropic" : meta.provider === "anthropic" ? "openai" : meta.provider
    meta.model = model
    if (provider !== meta.provider) {
      const next = this.opts.makeProvider(provider)
      if (next) {
        meta.provider = provider
        this.agent.provider = next
      } else this.note(`No credentials for ${provider}; staying on ${meta.provider}.`)
    }
    this.session.saveMeta()
    updateConfig({ model, provider: meta.provider })
    this.flash(`model: ${model}`)
  }

  private async pickModel(): Promise<void> {
    const current = this.session.meta.model
    const provider = this.session.meta.provider
    if (credentialFor(provider).source === "none" && provider !== "openai-chat") {
      this.note(`No credentials for ${provider}, so its models can't be listed. Use /login to add a key (it switches to that provider).`)
      return
    }
    let names: string[] = []
    try {
      names = (await this.agent.provider.models?.()) ?? []
    } catch (e) {
      this.note(`Could not list ${provider} models: ${e instanceof Error ? e.message : e}`)
    }
    const filtered = names.filter((n) => /gpt|^o\d|claude|gemini|llama|qwen|deepseek|mistral|grok|kimi|glm/i.test(n))
    const list = [...new Set([current, ...(filtered.length ? filtered : names)])].slice(0, 400)
    this.pick("Model (or /model NAME)", list.map((v) => ({ value: v, label: v === current ? `${v}  (current)` : v })), (v) => this.setModel(v))
  }

  openResume(): void {
    this.pickSession(false)
  }

  private pickSession(all: boolean): void {
    const metas = Session.list(all ? undefined : this.session.meta.cwd).filter((m) => m.id !== this.session.meta.id)
    if (!metas.length) return this.note("No other sessions here. Ctrl-A in /resume lists every folder's sessions.")
    this.picker = {
      index: 0,
      title: `Resume (${all ? "all folders" : basename(this.session.meta.cwd)}) · Ctrl-A all · Ctrl-D delete`,
      items: metas.map((m) => ({
        value: m.id,
        label: `${new Date(m.updated).toISOString().slice(0, 16).replace("T", " ")}  ${(m.title || "(untitled)").slice(0, 50)}${all ? `  ${basename(m.cwd)}` : ""}`,
      })),
      onPick: (id) => this.switchTo(Session.load(id)),
      keys: (key, value) => {
        if (key.ctrl && key.text === "a") {
          this.picker = null
          this.pickSession(!all)
          return true
        }
        if (key.ctrl && key.text === "d" && value) {
          Session.load(value).remove()
          this.picker = null
          this.pickSession(all)
          return true
        }
        return false
      },
    }
    this.redrawFn()
  }

  private pickRewind(): void {
    const turns = this.session.turns().reverse()
    if (!turns.length) return this.note("Nothing to undo.")
    this.pick(
      "Restore files to before…",
      turns.map((t) => ({ value: String(t.index), label: t.event.text.split("\n")[0]!.slice(0, 70) })),
      (v) => {
        const { restored, text } = this.session.rewind(Number(v))
        this.draft = text
        this.cache = null
        this.note(restored.length ? `Restored ${restored.length} file${restored.length > 1 ? "s" : ""}: ${restored.slice(0, 8).join(", ")}` : "Conversation rewound; no files changed.")
      },
    )
  }

  private diff(arg: string): void {
    const turns = this.session.turns()
    const base = arg === "all" ? turns[0] : turns[turns.length - 1]
    if (!base?.event.snapshot) return this.note("No snapshot to compare with yet.")
    const file = arg && arg !== "all" ? arg : undefined
    const out = this.session.snapshots.diff(base.event.snapshot, null, file)
    this.note(out || "No changes.")
  }

  private copy(arg: string): void {
    const replies: string[] = []
    for (const e of this.session.events) if (e.t === "assistant") replies.push(e.text)
    if (!replies.length) return this.note("Nothing to copy.")
    const n = /^\d+$/.test(arg) ? Number(arg) : 1
    const reply = replies[replies.length - n]
    if (reply === undefined) return this.note("No such reply.")
    const text = arg === "code" ? lastCodeBlock(reply) : reply
    if (!text) return this.note("No code block in the last reply.")
    process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`)
    this.flash("copied")
  }

  private async mcp(arg: string): Promise<void> {
    const servers = loadConfig().mcp_servers ?? {}
    if (!arg) {
      const names = Object.keys(servers)
      return this.note(names.length ? names.map((n) => `${n}: ${servers[n]!.url ?? servers[n]!.command?.join(" ")}`).join("\n") : "No MCP servers. Add one with `freehand mcp add`.")
    }
    const server = servers[arg]
    if (!server) return this.note(`No MCP server ${arg}.`)
    try {
      const tools = await listTools(server)
      this.note(tools.map((t) => `${t.name}${t.description ? `: ${t.description.split("\n")[0]}` : ""}`).join("\n") || "No tools.")
    } catch (e) {
      this.note(`Could not reach ${arg}: ${e instanceof Error ? e.message : e}`)
    }
  }

  private openLogin(): void {
    this.pick("Sign in: choose a provider, then paste its API key", PROVIDERS.filter((p) => p !== "openai-chat").map((p) => ({ value: p, label: p })), (p) => {
      this.keyEntry = { provider: p as ProviderName, value: "" }
      this.redrawFn()
    })
  }

  keyEntry: { provider: ProviderName; value: string } | null = null

  private openLogout(): void {
    const auth = loadAuth()
    const saved = PROVIDERS.filter((p) => auth[p])
    if (!saved.length) return this.note("No saved keys.")
    this.pick("Remove a saved key", saved.map((p) => ({ value: p, label: p })), (p) => {
      removeKey(p as ProviderName)
      this.flash(`removed ${p}`)
    })
  }

  private pick(title: string, items: { value: string; label: string }[], onPick: (v: string) => void): void {
    this.picker = { title, items, index: 0, onPick }
    this.redrawFn()
  }

  quit(): void {
    this.quitting = true
    this.stop()
  }

  // ---------------------------------------------------------------------------------------------
  // Keys

  private setDraft(value: string): void {
    this.draft = value
    this.draft = value
    this.redrawFn()
  }

  private recall(direction: -1 | 1): boolean {
    if (!this.history.length) return false
    if (direction < 0) {
      if (this.historyAt === -1) {
        this.stash = this.draft
        this.historyAt = this.history.length
      }
      if (this.historyAt === 0) return true
      this.historyAt--
      this.setDraft(this.history[this.historyAt]!)
      return true
    }
    if (this.historyAt === -1) return false
    this.historyAt++
    if (this.historyAt >= this.history.length) {
      this.historyAt = -1
      this.setDraft(this.stash)
    } else this.setDraft(this.history[this.historyAt]!)
    return true
  }

  private jumpToUser(direction: -1 | 1): void {
    const idx: number[] = []
    this.cache?.rows.forEach((r, i) => {
      if (r.row.role === "user" && r.row.text?.startsWith("› ")) idx.push(i)
    })
    if (!idx.length) return
    const total = this.cache!.rows.length
    const topLine = Math.max(0, total - this.viewRows - this.scroll)
    const target = direction < 0 ? [...idx].reverse().find((i) => i < topLine) : idx.find((i) => i > topLine)
    if (target === undefined) return void (direction > 0 && (this.scroll = 0))
    this.scroll = Math.max(0, total - this.viewRows - target)
    this.redrawFn()
  }

  private viewRows = 20

  private keys(key: Key): boolean {
    const handled = this.route(key)
    if (!handled) this.edit(key)
    return handled
  }

  /** Keys the message box itself takes: typing, cursor movement, Enter to send. */
  private edit(key: Key): void {
    if (key.name === "enter" && !key.alt) {
      const text = this.draft
      this.draft = ""
      this.historyAt = -1
      void this.send(text)
    } else if (this.editor.handle(key)) this.historyAt = -1
  }

  private route(key: Key): boolean {
    if (key.name === "mouse") {
      if (key.wheel === "up") this.scroll += 3
      else if (key.wheel === "down") this.scroll = Math.max(0, this.scroll - 3)
      else return false
      return true
    }
    const ctrl = (c: string) => key.ctrl && !key.alt && key.name === "char" && key.text === c
    const alt = (c: string) => key.alt && !key.ctrl && key.name === "char" && key.text.toLowerCase() === c

    if (this.keyEntry) {
      const entry = this.keyEntry
      if (key.name === "escape" || ctrl("c")) this.keyEntry = null
      else if (key.name === "enter") {
        this.keyEntry = null
        const value = entry.value.trim()
        if (value) {
          saveKey(entry.provider, value, true)
          const next = this.opts.makeProvider(entry.provider)
          if (next) {
            const meta = this.session.meta
            if (meta.provider !== entry.provider) {
              // The key just pasted is the one to use: switch to its provider and a model it serves.
              meta.provider = entry.provider
              meta.model = DEFAULT_MODELS[entry.provider]
              this.session.saveMeta()
              updateConfig({ provider: meta.provider, model: meta.model })
            }
            this.agent.provider = next
          }
          this.flash(`saved ${entry.provider} key · ${this.session.meta.provider} · ${this.session.meta.model}`)
        }
      } else if (key.name === "backspace") entry.value = entry.value.slice(0, -1)
      else if (key.name === "paste") entry.value += key.text.replace(/\s+/g, "")
      else if (key.name === "char" && !key.ctrl && !key.alt) entry.value += key.text.replace(/\s+/g, "")
      return true
    }
    if (this.picker) {
      if (key.name === "escape" || ctrl("c")) {
        this.picker = null
        this.redrawFn()
        return true
      }
      const picker = this.picker
      const last = picker.items.length - 1
      if (key.name === "up") picker.index = Math.max(0, picker.index - 1)
      else if (key.name === "down") picker.index = Math.min(last, picker.index + 1)
      else if (key.name === "pageup") picker.index = Math.max(0, picker.index - MENU_ROWS)
      else if (key.name === "pagedown") picker.index = Math.min(last, picker.index + MENU_ROWS)
      else if (key.name === "home") picker.index = 0
      else if (key.name === "end") picker.index = last
      else if (key.name === "enter") {
        const item = picker.items[picker.index]
        this.picker = null
        if (item) picker.onPick(item.value)
      } else return picker.keys?.(key, this.pickerValue) ?? false
      return true
    }
    if (this.find) {
      const find = this.find
      if (key.name === "escape" || ctrl("c")) this.find = null
      else if (key.name === "enter") this.findOlder()
      else if (key.name === "backspace") {
        find.query = find.query.slice(0, -1)
        find.matchLine = -1
        this.findOlder()
      } else if (key.name === "char" && !key.ctrl && !key.alt) {
        find.query += key.text
        find.matchLine = -1
        this.findOlder()
      } else if (key.name === "pageup" || key.name === "pagedown") return this.scrollPage(key.name === "pageup")
      return true
    }

    if (key.name === "escape" || ctrl("c")) {
      if (this.busy) {
        this.interrupt()
        return true
      }
      if (ctrl("c")) {
        if (this.draft) return void this.setDraft(""), true
        this.quit()
        return true
      }
      const now = Date.now()
      if (now - this.lastEscape < 500) {
        this.lastEscape = 0
        if (this.draft) {
          this.stash = this.draft
          this.setDraft("")
        } else this.pickRewind()
      } else this.lastEscape = now
      return true
    }
    if (ctrl("d")) {
      if (!this.draft) {
        if (this.busy) {
          if (this.quitPending) return this.quit(), true
          this.quitPending = true
          this.flash("Ctrl-D again to quit")
          return true
        }
        this.quit()
        return true
      }
      return false
    }
    if (ctrl("o")) {
      this.expanded = !this.expanded
      this.redrawFn()
      return true
    }
    if (ctrl("l")) {
      this.cache = null
      this.redrawFn()
      return true
    }
    if (ctrl("z")) return this.suspend(), true
    if (ctrl("g")) {
      const file = join(tmpdir(), `freehand-msg-${process.pid}.md`)
      writeFileSync(file, this.draft)
      this.editExternally(file, () => {
        this.setDraft(readFileSync(file, "utf8").replace(/\n$/, ""))
      })
      return true
    }
    if (ctrl("r")) {
      const items = [...this.history].reverse().map((h) => ({ value: h, label: h.split("\n")[0]!.slice(0, 100) }))
      if (items.length) this.pick("Search what you sent", items, (v) => this.setDraft(v))
      return true
    }
    if (ctrl("f")) {
      this.find = { query: "", matchLine: -1, shown: -1 }
      this.redrawFn()
      return true
    }
    if (ctrl("v")) {
      const path = pasteImage(this.session.imagePath())
      if (path) {
        this.images.push(path)
        this.flash(`image attached (${this.images.length})`)
      } else this.flash("no image on the clipboard")
      return true
    }
    if (alt("p")) {
      void this.pickModel()
      return true
    }
    if (key.alt && key.name === "up") return this.jumpToUser(-1), true
    if (key.alt && key.name === "down") return this.jumpToUser(1), true
    if (key.ctrl && key.name === "up") return this.jumpToUser(-1), true
    if (key.ctrl && key.name === "down") return this.jumpToUser(1), true
    if (key.name === "pageup" || key.name === "pagedown") return this.scrollPage(key.name === "pageup")
    if (key.name === "end" && this.scroll > 0 && !this.draft) {
      this.scroll = 0
      this.redrawFn()
      return true
    }
    if (key.name === "up" && !key.alt && !key.ctrl) {
      if (this.editor.line > 0) return false
      if (this.busy && !this.draft && this.agent.queuedCount) {
        this.setDraft(this.agent.unqueue() ?? "")
        return true
      }
      return this.recall(-1)
    }
    if (key.name === "down" && !key.alt && !key.ctrl) return this.editor.line < this.editor.lineCount - 1 ? false : this.recall(1)
    if (key.name === "tab") return this.complete()
    // Ctrl-Y also completes the /command or @file being typed.
    if (ctrl("y")) return this.complete(), true
    return false
  }

  private quitPending = false
  private scrollPage(up: boolean): boolean {
    const page = Math.max(1, this.viewRows - 2)
    this.scroll = up ? this.scroll + page : Math.max(0, this.scroll - page)
    return true
  }

  /** Moves the find highlight to the next older line containing the query. */
  private findOlder(): void {
    const find = this.find
    if (!find?.query) return
    const q = find.query.toLowerCase()
    const from = find.matchLine < 0 ? this.lastLines.length : find.matchLine
    for (let i = from - 1; i >= 0; i--) {
      if (this.lastLines[i]!.toLowerCase().includes(q)) {
        find.matchLine = i
        return
      }
    }
  }

  get pickerValue(): string {
    return this.picker?.items[this.picker.index]?.value ?? ""
  }

  /** Ctrl-Y completes the slash command or @file being typed. */
  private complete(): boolean {
    const slash = /^\/(\S*)$/.exec(this.draft)
    if (slash) {
      const names = this.slashNames().filter((n) => n.startsWith(slash[1]!))
      if (names.length) {
        this.setDraft(`/${names[0]} `)
        return true
      }
      return false
    }
    const at = /@(\S*)$/.exec(this.draft)
    if (at) {
      const match = this.fileMatches(at[1]!)[0]
      if (match) {
        this.setDraft(this.draft.slice(0, at.index) + `@${match} `)
        return true
      }
    }
    return false
  }

  slashNames(): string[] {
    const m = this.session.meta
    return [
      ...COMMANDS.map((c) => c.name),
      ...skillsFor(m.cwd, m.trusted).map((s) => s.name),
      ...userCommands(m.cwd, m.trusted).map((c) => c.name),
    ]
  }

  private files: string[] | null = null

  fileMatches(prefix: string): string[] {
    if (!this.files) {
      try {
        this.files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
          cwd: this.session.meta.cwd,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        })
          .split("\n")
          .filter(Boolean)
      } catch {
        this.files = []
      }
    }
    const p = prefix.toLowerCase()
    return this.files.filter((f) => f.toLowerCase().includes(p)).slice(0, 5)
  }

  // ---------------------------------------------------------------------------------------------
  // Drawing

  /** The conversation laid out to the width, one entry per row, markdown replies expanded. */
  private layout(width: number): Line[] {
    const events = this.session.events
    const live = this.streaming.length + this.liveOutput.length + (this.running ? 1 : 0) + (this.busy ? 1 : 0)
    const key = [events.length, live, this.pendingTurn?.text ?? "", this.pendingTurn?.images.length ?? 0, this.expanded, width, this.themeName, this.session.meta.id].join("|")
    if (!this.cache || this.cache.key !== key) {
      const rows = rowsFor(this.pendingTurn ? [...events, this.pendingTurn] : events, { expanded: this.expanded, width, showThinking: loadConfig().show_thinking ?? false })
      if (this.streaming) {
        rows.push({ role: "plain", text: "" })
        rows.push({ role: "assistant", markdown: this.streaming })
      }
      if (this.running && this.expanded) {
        for (const l of this.liveOutput.split("\n").slice(-30)) rows.push({ role: "muted", text: `    ${l}` })
      }
      this.cache = { key, rows: rows.map((row): CacheEntry => ({ row, lines: null })) }
    }
    const out: Line[] = []
    for (const entry of this.cache.rows) {
      if (entry.row.markdown !== undefined) {
        entry.lines ??= markdownLines(entry.row.markdown, Math.max(10, width - 2))
        for (const l of entry.lines) out.push([{ text: "  ", style: "plain" }, ...l])
      } else out.push([{ text: entry.row.text ?? "", style: entry.row.role === "assistant" ? "plain" : entry.row.role === "user" ? "user" : entry.row.role }])
    }
    return out
  }

  /** The screen as `rows` lines of at most `columns` columns. */
  render(columns: number, rows: number): Line[] {
    const width = Math.max(10, columns)
    const picker = this.picker
    const entering = this.keyEntry
    const finding = this.find
    const text = (t: string, style: StyleName = "plain"): Line => [{ text: t, style }]

    // The message box: wrapped rows with the cursor drawn as an inverted cell.
    let inputLines: Line[]
    if (picker) {
      const shown = Math.min(picker.items.length, MENU_ROWS)
      const top = Math.min(Math.max(0, picker.index - shown + 1), Math.max(0, picker.items.length - shown))
      inputLines = [
        text(truncate(picker.title, width), "primary"),
        ...picker.items.slice(top, top + shown).map((it, i): Line =>
          top + i === picker.index ? text(truncate(`▸ ${it.label}`, width), "primary") : text(truncate(`  ${it.label}`, width)),
        ),
      ]
    } else if (entering) {
      const label = `${entering.provider} API key › `
      const dots = "•".repeat(Math.min(entering.value.length, Math.max(0, width - widthOf(label) - 1)))
      inputLines = [[{ text: label, style: "primary" }, { text: dots, style: "plain" }, { text: " ", style: "cursor" }]]
    } else if (finding) {
      inputLines = [[{ text: "find › ", style: "primary" }, { text: truncate(finding.query, width - 8), style: "plain" }, { text: " ", style: "cursor" }]]
    } else {
      const { rows: wrapped, cursorRow, cursorCol } = this.editor.rows(Math.max(1, width - 2))
      const placeholder = this.busy ? "message the model (delivered at its next step)" : "Message, / for commands, @ for files, ? for keys"
      const first = Math.max(0, Math.min(cursorRow - 7, wrapped.length - 8))
      inputLines = wrapped.slice(first, first + 8).map((row, i): Line => {
        const at = first + i
        const prefix: Span = { text: at === 0 ? (this.busy ? "… " : "› ") : "  ", style: "primary" }
        if (at !== cursorRow) return [prefix, { text: row, style: "plain" }]
        const before = row.slice(0, cursorCol)
        const rest = row.slice(cursorCol)
        const cp = rest ? String.fromCodePoint(rest.codePointAt(0)!) : " "
        return [prefix, { text: before, style: "plain" }, { text: cp, style: "cursor" }, { text: rest.slice(cp.length), style: "plain" }]
      })
      if (!this.draft) inputLines = [[{ text: "› ", style: "primary" }, { text: " ", style: "cursor" }, { text: truncate(placeholder, width - 3), style: "muted" }]]
    }

    const convoRows = Math.max(1, rows - 2 - inputLines.length)
    this.viewRows = convoRows

    const all = this.layout(width)
    this.lastLines = all.map((l) => l.map((s) => s.text).join(""))
    if (finding && finding.matchLine >= 0 && finding.matchLine !== finding.shown) {
      finding.shown = finding.matchLine
      this.scroll = Math.max(0, all.length - convoRows - finding.matchLine + Math.floor(convoRows / 2))
    }
    this.scroll = Math.min(this.scroll, Math.max(0, all.length - convoRows))
    const offset = all.length <= convoRows ? 0 : all.length - convoRows - this.scroll
    const convo: Line[] = all.slice(offset, offset + convoRows).map((l, i) => {
      const lineNo = offset + i
      return finding && lineNo === finding.matchLine ? [{ text: this.lastLines[lineNo]!, style: "highlight" }] : l
    })
    while (convo.length < convoRows) convo.push(text(""))
    if (this.scroll > 0) convo[convoRows - 1] = [{ text: " ".repeat(Math.max(0, width - 22)), style: "plain" }, { text: ` ↓ ${this.scroll} more · End `, style: "highlight" }]

    // status row
    let line = ""
    if (this.busy) {
      const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(Date.now() / 100) % 10]
      if (this.running) {
        line = `${spin} ${this.running.command.split("\n")[0]!.slice(0, Math.max(10, width - 30))} · ${formatDuration(Date.now() - this.running.since)}`
      } else line = `${spin} Thinking… · ${formatDuration(Date.now() - this.turnStart)}`
      if (this.agent.queuedCount) line += ` · ${this.agent.queuedCount} queued`
      if (this.toast && !this.toast.startsWith("queued (")) line += ` · ${this.toast}`
    } else if (this.toast) line = this.toast
    else if (this.images.length) line = `${this.images.length} image${this.images.length > 1 ? "s" : ""} attached`
    else line = this.hint()
    const status = text(truncate(line, width), this.busy ? "primary" : "muted")

    // footer
    const m = this.session.meta
    const t = m.totals
    const pct = Math.round((t.context / contextWindow(m.model)) * 100)
    const left = `${m.model}${m.effort ? ` · ${m.effort}` : ""}`
    const right = `ctx ${formatTokens(t.context)} (${pct}%) · ${formatCost(t.cost)} · ${formatDuration(t.elapsedMs)}`
    const leftCut = truncate(left, Math.max(1, width - right.length - 2))
    const footer: Line = [
      { text: leftCut + " ".repeat(Math.max(1, width - widthOf(leftCut) - right.length)), style: "muted" },
      { text: right, style: "muted" },
    ]

    return [...convo, status, ...inputLines, footer].slice(0, rows)
  }

  private hint(): string {
    const slash = /^\/(\S*)$/.exec(this.draft)
    if (slash) {
      const names = this.slashNames().filter((n) => n.startsWith(slash[1]!))
      const shown = names.slice(0, 8).map((n) => `/${n}`).join("  ")
      return names.length ? `${shown}   (Ctrl-Y completes)` : `no command /${slash[1]}`
    }
    const at = /@(\S*)$/.exec(this.draft)
    if (at) {
      const m = this.fileMatches(at[1]!)
      if (m.length) return m.join("  ") + "   (Ctrl-Y completes)"
    }
    return "? keys · Ctrl-O output · Esc stops"
  }
}

function pasteImage(dest: string): string | null {
  const tries: [string, string[]][] = [
    ["wl-paste", ["--type", "image/png"]],
    ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
    ["pngpaste", ["-"]],
  ]
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { maxBuffer: 64 * 1024 * 1024 })
    if (r.status === 0 && r.stdout && r.stdout.length > 8) {
      writeFileSync(dest, r.stdout)
      return dest
    }
  }
  return null
}

function readHistory(): string[] {
  try {
    const h = JSON.parse(readFileSync(paths.history(), "utf8"))
    return Array.isArray(h) ? h.filter((x) => typeof x === "string") : []
  } catch {
    return []
  }
}

function writeHistory(history: string[]): void {
  try {
    writeJson(paths.history(), history.slice(-500), 0o600)
  } catch {}
}

