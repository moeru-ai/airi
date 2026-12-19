/**
 * The accent bar of a selected `ListItemButton` row, and the time in which the selected surface fades. A list that
 * slides one bar between its rows (see `accentBar`) draws that bar with these values, so it matches the bar of a row.
 */
export const LIST_ITEM_ACCENT_BAR = {
  /** From the start edge of the row to the bar, in px. */
  insetX: 4,
  /** From the top and the bottom of the row to the bar, in px. */
  insetY: 8,
  classes: 'w-1 rounded-full bg-primary-500 dark:bg-primary-400',
  durationMs: 150,
} as const
