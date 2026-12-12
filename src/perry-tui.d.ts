// The part of perry/tui this project uses (https://perryts.github.io/perry/tui/overview.html).
declare module "perry/tui" {
  export interface TextProps {
    color?: string
    backgroundColor?: string
    bold?: boolean
    dimColor?: boolean
    italic?: boolean
    underline?: boolean
    inverse?: boolean
    strikethrough?: boolean
  }
  export interface BoxProps {
    flexDirection?: "row" | "column"
    flexGrow?: number
    gap?: number
    padding?: number
    width?: number | string
    height?: number | string
  }
  export type Widget = unknown
  export function Box(children: Widget[]): Widget
  export function Box(props: BoxProps, children: Widget[]): Widget
  export function Text(content: string, style?: TextProps): Widget
  export function useState<T>(initial: T): [T, (value: T) => void]
  export function useInput(handler: (chunk: string) => void): void
  export function useApp(): { exit(): void }
  export function useStdout(): { columns(): number; rows(): number; write(s: string): void }
  export function run(component: () => Widget): void
}
