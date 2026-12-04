import type { Color } from 'claude-code'
import type { Lane } from '../types'

export type Palette = Record<
  'slate' | 'blue' | 'mauve' | 'green' | 'peach' | 'red' | 'teal' | 'glow' | 'text' | 'subtext' | 'muted' | 'track' | 'rule' | 'base',
  Color
>

// Theme keys: each follows the person's Claude Code theme, light or dark. A key has no
// RGB the mod can read, so this palette draws no gradients, blends or tints.
export const THEME: Palette = {
  slate: 'inactive',
  blue: 'suggestion',
  mauve: 'merged',
  green: 'success',
  peach: 'warning',
  red: 'error',
  teal: 'claude',
  glow: 'text',
  text: 'text',
  subtext: 'inactive',
  muted: 'inactive',
  track: 'subtle',
  rule: 'subtle',
  base: 'inverseText',
}

// A soft palette for dark terminals (Catppuccin Mocha), with blends and tints.
export const CATPPUCCIN: Palette = {
  slate: '#7f849c',
  blue: '#89b4fa',
  mauve: '#cba6f7',
  green: '#a6e3a1',
  peach: '#fab387',
  red: '#f38ba8',
  teal: '#94e2d5',
  glow: '#f5e0dc',
  text: '#cdd6f4',
  subtext: '#a6adc8',
  muted: '#6c7086',
  track: '#45475a',
  rule: '#313244',
  base: '#1e1e2e',
}

// Set by register() from the `palette` option; the drawing reads them as they are now.
let isTheme = true
export const C: Palette = { ...THEME }
export const ACTOR_COLORS: Color[] = []
export const LANES: { id: Lane; label: string; color: Color }[] = []

export function usePalette(name: string) {
  isTheme = name !== 'catppuccin'
  Object.assign(C, isTheme ? THEME : CATPPUCCIN)
  ACTOR_COLORS.splice(
    0,
    ACTOR_COLORS.length,
    ...(isTheme
      ? ['claude', 'ide', 'permission', 'planMode', 'autoAccept', 'remember']
      : ['#94e2d5', '#fab387', '#f5c2e7', '#f9e2af', '#cba6f7', '#a6e3a1']),
  )
  LANES.splice(
    0,
    LANES.length,
    { id: 'queued', label: 'Queued', color: C.slate },
    { id: 'doing', label: 'Doing', color: C.blue },
    { id: 'review', label: 'Review', color: C.mauve },
    { id: 'done', label: 'Done', color: C.green },
  )
}
usePalette('catppuccin')

export const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
// Blends two hex colours; theme keys cannot blend, so the nearer one stands.
export const mix = (a: Color, b: Color, t: number): Color =>
  isTheme
    ? t < 0.5
      ? a
      : b
    : '#' +
      rgb(a)
        .map((v, i) => Math.round(v + ((rgb(b)[i] ?? v) - v) * t).toString(16).padStart(2, '0'))
        .join('')
// A background tint of a colour; none with theme keys.
export const tint = (color: Color, t: number) => (isTheme ? undefined : mix(color, C.base, t))
export const laneIndex = (lane: Lane) => LANES.findIndex(l => l.id === lane)
