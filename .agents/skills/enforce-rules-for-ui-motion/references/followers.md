# Followers

Read these rules when a part follows another part, a pointer, or a target that moves. They add to the rules of [SKILL.md](../SKILL.md).

## Start and speed

- Start a follower at its real current position with zero speed. Cap a speed that you derive from deltas.
- A follower never moves farther per frame than its leader, and never moves backward.
- Show physics as soft lag, compression, and stretch. A follower never flies on its own.
- Let a force set the speed. Before you change motion, find which object the feedback describes.
- Start a follow motion from rest. Reject a curve whose first frame jumps far.

## Target

- Draw a follower in the same surface and frame as its target.
- Measure the target from live geometry each frame. A constant fallback freezes the motion.
- Give a follower inertia. It trails its target and never sticks to it.
- Use held frames only for decorative loops. Update a followed position every frame.
- Smooth a target once. Use a smoothed copy for decisions and the raw target for the spring.
- An element anchored to a moving target follows it during scroll, resize, and click.
- Do not recompute geometry every frame for decoration.

## State

- Do not reset motion state on a continuous change, such as a drag or a resize.
- Reset motion state only when the coordinate space changes. Reset to the exact point that the follower tracks.
- When a follower hides or its target changes, release its state. It appears again in place.
- Advance a redraw outside the frame loop by the real time since the last frame.

## Placement

- Place a floating element where it has the most room. Keep it clear of what it points at.
- Change placement only when the layout changes. Return to the preferred side when its room comes back.

## Checks

- Test a follower with bursty, irregular input, not only with one even step per frame. A real event stream comes in bursts.
- Read the change per frame of the follower and of its leader. The follower never moves farther, and never moves back.
