export type MorphIslandVariant = 'glass' | 'liquid'

export interface MorphIslandProps {
  /**
   * Whether the island is expanded to reveal its body slot.
   * @default false
   */
  expanded?: boolean
  /**
   * Visual and motion treatment of the island surface.
   * - `glass`: translucent frosted surface with damped spring morphing (`backdrop-blur` safe).
   * - `liquid`: high-contrast dark pill-to-card island with a slightly bouncier damped spring.
   * @default 'glass'
   */
  variant?: MorphIslandVariant
  /**
   * Outer corner radius in pixels. Stays constant as the pill expands so corners stay calm.
   * @default 20
   */
  radius?: number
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
