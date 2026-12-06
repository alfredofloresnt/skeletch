/** Font catalog data, free of DOM access so the MCP server can import it for the guide. */

export type FontCategory = 'sans' | 'serif' | 'mono' | 'display' | 'handwriting'

export interface FontEntry {
  family: string
  category: FontCategory
  /** Weights the family really ships (Google rejects a css2 request naming any other). */
  weights: number[]
  /** Whether every listed weight also has an italic face. */
  italics: boolean
  source: 'google' | 'system'
  /** Generic CSS fallback appended after the family. */
  fallback: string
}

/** What text has always shown on the canvas (it inherited the app's --sans). */
export const DEFAULT_FONT_FAMILY = 'Space Grotesk'

export const FONT_CATEGORIES: { id: FontCategory; label: string }[] = [
  { id: 'sans', label: 'Sans serif' },
  { id: 'serif', label: 'Serif' },
  { id: 'mono', label: 'Monospace' },
  { id: 'display', label: 'Display' },
  { id: 'handwriting', label: 'Handwriting' },
]

const ALL = [100, 200, 300, 400, 500, 600, 700, 800, 900]
const range = (from: number, to: number) => ALL.filter((w) => w >= from && w <= to)

const SANS = 'system-ui, sans-serif'
const SERIF = 'Georgia, serif'
const MONO = 'ui-monospace, monospace'
const CURSIVE = 'cursive'

function google(
  family: string,
  category: FontCategory,
  weights: number[],
  italics: boolean,
  fallback: string,
): FontEntry {
  return { family, category, weights, italics, source: 'google', fallback }
}

function system(family: string, category: FontCategory, fallback: string): FontEntry {
  return { family, category, weights: [400, 700], italics: true, source: 'system', fallback }
}

export const FONT_CATALOG: FontEntry[] = [
  google('Inter', 'sans', ALL, true, SANS),
  google('Roboto', 'sans', ALL, true, SANS),
  google('Open Sans', 'sans', range(300, 800), true, SANS),
  google('Lato', 'sans', [100, 300, 400, 700, 900], true, SANS),
  google('Montserrat', 'sans', ALL, true, SANS),
  google('Poppins', 'sans', ALL, true, SANS),
  google('Nunito', 'sans', range(200, 900), true, SANS),
  google('DM Sans', 'sans', ALL, true, SANS),
  google('Work Sans', 'sans', ALL, true, SANS),
  google('Source Sans 3', 'sans', range(200, 900), true, SANS),
  google('Manrope', 'sans', range(200, 800), false, SANS),
  google('Space Grotesk', 'sans', range(300, 700), false, '"Avenir Next", sans-serif'),
  google('Plus Jakarta Sans', 'sans', range(200, 800), true, SANS),
  google('Raleway', 'sans', ALL, true, SANS),
  google('Rubik', 'sans', range(300, 900), true, SANS),
  google('IBM Plex Sans', 'sans', range(100, 700), true, SANS),
  google('Playfair Display', 'serif', range(400, 900), true, SERIF),
  google('Merriweather', 'serif', [300, 400, 700, 900], true, SERIF),
  google('Lora', 'serif', range(400, 700), true, SERIF),
  google('Roboto Slab', 'serif', ALL, false, SERIF),
  google('Source Serif 4', 'serif', range(200, 900), true, SERIF),
  google('EB Garamond', 'serif', range(400, 800), true, SERIF),
  google('Crimson Pro', 'serif', range(200, 900), true, SERIF),
  google('IBM Plex Mono', 'mono', range(100, 700), true, MONO),
  google('JetBrains Mono', 'mono', range(100, 800), true, MONO),
  google('Roboto Mono', 'mono', range(100, 700), true, MONO),
  google('Source Code Pro', 'mono', range(200, 900), true, MONO),
  google('Fira Code', 'mono', range(300, 700), false, MONO),
  google('Space Mono', 'mono', [400, 700], true, MONO),
  google('Bebas Neue', 'display', [400], false, SANS),
  google('Oswald', 'display', range(200, 700), false, SANS),
  google('Anton', 'display', [400], false, SANS),
  google('Archivo Black', 'display', [400], false, SANS),
  google('Abril Fatface', 'display', [400], false, SERIF),
  google('Caveat', 'handwriting', range(400, 700), false, CURSIVE),
  google('Patrick Hand', 'handwriting', [400], false, CURSIVE),
  google('Architects Daughter', 'handwriting', [400], false, CURSIVE),
  google('Kalam', 'handwriting', [300, 400, 700], false, CURSIVE),
  google('Indie Flower', 'handwriting', [400], false, CURSIVE),
  google('Permanent Marker', 'handwriting', [400], false, CURSIVE),
  system('System UI', 'sans', 'system-ui, -apple-system, "Segoe UI", sans-serif'),
  system('Arial', 'sans', 'Helvetica, sans-serif'),
  system('Helvetica', 'sans', 'Arial, sans-serif'),
  system('Verdana', 'sans', 'Geneva, sans-serif'),
  system('Georgia', 'serif', '"Times New Roman", serif'),
  system('Times New Roman', 'serif', 'Times, serif'),
  system('Courier New', 'mono', 'Courier, monospace'),
]

const BY_FAMILY = new Map(FONT_CATALOG.map((f) => [f.family.toLowerCase(), f]))

export function fontEntry(family?: string): FontEntry | undefined {
  return family ? BY_FAMILY.get(family.toLowerCase()) : undefined
}

export function isKnownFont(family: string): boolean {
  return BY_FAMILY.has(family.toLowerCase())
}

const MAX_FAMILY_LENGTH = 64

/**
 * Family names end up inside CSS and a Google Fonts URL, so only letters, digits,
 * spaces and hyphens survive. Undefined when nothing usable is left.
 */
export function sanitizeFontFamily(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value
    .replace(/[^\p{L}\p{N} -]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FAMILY_LENGTH)
    .trim()
  return clean || undefined
}
