# Motion Across Windows

Read these rules when a motion spans two or more windows, or when a window moves, docks, or resizes. They add to the rules of [SKILL.md](../SKILL.md).

## Do not sync

- Do not try to sync motion across windows. Let the system move what it can.
- When two windows must act together, let one window draw.
- Send complete state snapshots, never deltas. Report state changes in their causal order.
- Use one coordinate origin and one geometry function in both windows.
- Do not drive smooth motion from a low-rate message stream.

## Seams

- Do not split one shape into two halves that two windows draw and must align.
- Let each window draw complete shapes. Put a seam on a real window edge, and let the eye join it.
- At a seam, run each drawing slightly under the other window, so the layer order never shows.

## System drags and edges

- While the system drags a parent window, do not correct the child at each move event.
- Defer edge avoidance until the drag stops, then move once in one slide.
- Require extra room before a part returns to its preferred position, so that it does not flip back and forth.
- Tolerate subpixel error when you check whether something fits.
- When a window shows again, sync its follower at once.
- Before you blame code for a drag fault, rule out the window gestures of the system.
- If smooth following needs a native feature of one platform, branch by platform.

## Input and state

- A handler must not change the state that triggers it.
- Where the pointer signal is unreliable, keep auto-hiding elements visible.
- During a resize, keep hover-driven visibility steady. Count the band at the window edge as inside.
- Clear drag state on every release path: pointer up, cancel, blur, and all buttons released.
- Move a window with its stored intended size. Do not read the size back at each step.

## Checks

- Record the screen region that holds every window, as [frame-checks.md](frame-checks.md) describes. A recording of one window shows half of the motion.
