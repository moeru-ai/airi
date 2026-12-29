import type { DockOrientation, DockSize, DockVariant } from './context'

// The classes are written out in full, so UnoCSS finds them in the source.
const hoverFill: Record<DockVariant, string> = {
  default: 'hover:bg-neutral-200 dark:hover:bg-neutral-800',
  blurry: 'hover:bg-neutral-900/8 dark:hover:bg-white/10',
}

const highlightFill: Record<DockVariant, string> = {
  default: 'bg-neutral-200 dark:bg-neutral-800',
  blurry: 'bg-neutral-900/8 dark:bg-white/10',
}

/**
 * The icon and text color of an item in a `Dock`. Only the icon of a pressed item takes the theme color. On a `blurry`
 * dock, icons at rest have the colors of the Controls Island icons.
 *
 * Inside a `Dock`, an item takes only these colors, because the dock draws one hover background for all items. Mark the
 * item with `data-dock-item`. See `Dock`.
 */
export function dockItemColorClasses(variant: DockVariant = 'default', pressed = false) {
  if (pressed)
    return 'text-primary-500 dark:text-primary-400'

  return variant === 'blurry'
    ? 'text-neutral-800 dark:text-neutral-300'
    : 'text-neutral-400 dark:text-neutral-500'
}

/**
 * The hover background and the colors of a dock item outside a `Dock`, for example a button of an island with its
 * own surface. A hover shows a neutral background and keeps the icon color.
 */
export function dockItemClasses(variant: DockVariant = 'default', pressed = false) {
  return [hoverFill[variant], dockItemColorClasses(variant, pressed)]
}

/** The fill of the one hover background of a `Dock`. It is the hover background of `dockItemClasses`. */
export function dockHighlightClasses(variant: DockVariant) {
  return highlightFill[variant]
}

// Two round items side by side overlap by a sixth of their size. A large dock has room, so its items do not overlap.
// The margin goes on the side of the later item that faces the earlier one, so it follows a reversed dock.
const iconOverlap: Record<DockOrientation, Record<Exclude<DockSize, 'lg'>, Record<'forward' | 'reverse', string>>> = {
  vertical: {
    sm: {
      forward: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mt-1',
      reverse: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mb-1',
    },
    md: {
      forward: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mt-1.5',
      reverse: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mb-1.5',
    },
  },
  horizontal: {
    sm: {
      forward: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-ml-1',
      reverse: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mr-1',
    },
    md: {
      forward: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-ml-1.5',
      reverse: '[&_[data-dock-item=icon]+[data-dock-item=icon]]:-mr-1.5',
    },
  },
}

/** The overlap of round items that sit next to each other in a `Dock`. */
export function dockIconOverlapClasses(orientation: DockOrientation, size: DockSize, reverse: boolean) {
  return size === 'lg' ? '' : iconOverlap[orientation][size][reverse ? 'reverse' : 'forward']
}
