export type MorphIslandVariant = 'glass' | 'liquid'

export interface MorphIslandProps {
  /**
   * Whether the island is expanded to reveal its body slot.
   * @default false
   */
  expanded?: boolean
  /**
   * Visual and motion treatment of the island surface.
   * - `glass`: translucent frosted surface with GPU `clip-path` FLIP spring morphing (compatible with `backdrop-blur`).
   * - `liquid`: high-contrast dark island with a tightly-bounded `userSpaceOnUse` SVG gooey droplet morph.
   * @default 'glass'
   */
  variant?: MorphIslandVariant
  /**
   * Outer corner radius in pixels. Stays constant as the pill expands so corners stay calm.
   * @default 20
   */
  radius?: number
  /**
   * Optional reactive key that triggers a FLIP morph even while `expanded` stays unchanged,
   * for example when a collapsed pill switches between status labels.
   */
  morphKey?: string | number
  /**
   * Collapses the expanded island when the user clicks outside.
   * @default true
   */
  collapseOnOutsideClick?: boolean
  /**
   * Collapses the expanded island when the user presses Escape.
   * @default true
   */
  collapseOnEscape?: boolean
}
