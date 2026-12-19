---
name: enforce-rules-for-ui-motion
description: Enforce AIRI's rules for UI motion and its frame checks. Use when you add, change, review, or debug a transition, an animation, a gesture, a drag, or a resize in a page, a component, or an Electron window. Also use when motion flashes, jumps, lags, or feels stiff, or when you prepare the keyframes of a pull request about motion.
---

# Enforce AIRI UI Motion Rules

These rules are mandatory for every UI motion. Read them before you add, change, review, or debug a motion. Each motion has a cause, fits its part, keeps every frame whole, follows the hand, and passes a frame check. Apply these rules with the [AIRI Design Guide](../../../DESIGN.md). Motion that a render loop samples also obeys [`enforce-rules-for-render-loops`](../enforce-rules-for-render-loops/SKILL.md). A visual that follows audio also obeys [`design-audio-visualizations`](../design-audio-visualizations/SKILL.md).

Read the reference for the kind of motion before you build it:

| The motion | Reference |
| --- | --- |
| A part follows another part, a pointer, or a moving target | [references/followers.md](references/followers.md) |
| The motion spans windows, or a window moves, docks, or resizes | [references/across-windows.md](references/across-windows.md) |
| The motion uses scroll, snap, or momentum, or follows the end of a list | [references/scroll.md](references/scroll.md) |

## Derive before you build

1. Read the motion code in and around the part. Write down what moves, with its durations and curves.
2. Read the earlier discussion of the part, its rejected drafts, and its criticism. Check each draft against every point.
3. Before you write code, answer these questions in writing:
   - What causes each motion: the hand or a state change?
   - What stays still, and what moves? Move one thing if you can.
   - What must the part explain? Which elements does it already have? What already moves nearby?
   - Which inputs reach it: click, key, trackpad, touch, drag, or state change?
   - What are the real limits: window size, blank edges, event rate, real content, and item count?
4. Measure the real conditions first. Build a demo inside the real window bounds, and clip it to them.
5. Derive each motion for this part. For each idea that you borrow, write what it answered in its source. Keep it only if that reason holds here.
6. Before you hand over, list each motion and each new element. Remove each one whose loss removes no information.
7. Design motion together with layout and interaction. Find the elements that both states share, then choose the layout.
8. If a layout cannot move well, change the layout. Do not add motion to a finished static design.
9. Build drafts with the real components and a local dev server. Do not copy markup by hand.
10. After a reviewer approves a draft direction, stop polishing the draft and build it in the product.
11. If these rules answer a design question, derive the answer and act. Do not ask the reviewer.
12. When you fix a bug, restore the motion that the code meant to show. Change only the broken property.

## Give each motion a cause

- Give each motion a cause: the hand or a state change. Remove a motion without a cause.
- Do not repeat what another motion already says. If a container's motion explains a change, do not fly copies between containers.
- Add an element only for information that nothing else shows.
- A continuous signal, such as distance, force, or progress, cannot show a yes-or-no fact. If that fact has no other place to show, mark it with one anchor at its moment.
- Derive the place, size, and contrast of an anchor from the parts that exist. Show it only at its moment.
- A smooth design can hide a relationship that a person needs to notice. Add an anchor only when that relationship has no visible state.
- Do not add an anchor to a design whose states already show.
- Before you reuse a shape, a motion, or a visual element, state what it means. If the meaning is false here, drop it.
- Read a metaphor as the feel that someone wants. Do not draw the object that the metaphor names.
- Judge a draft by the tasks of the page. Do not judge it by how well it matches praised words.
- Give each color and surface change a meaning. Do not transition between two surfaces that mean nothing together.
- Show one state in one place. Remove a duplicate status label instead of animating it.

## Fit the part

- Fit the motion to the role of the part. More motion or richer motion is not better.
- One element can move in different ways where each context tells a different story.
- Keep the amplitude small. Remove rings, particles, refraction, and other effects that no state needs.
- Fit the motion to how long a part stays. A persistent part changes with little motion.
- A temporary part shows where it comes from and where it goes. It never pushes a persistent part aside.
- An expanding part does not grow over the main content.
- Express a new state with an element that always exists in that place. Do not add decoration.
- If a part cannot move, move its reference. The eye gives the motion to the part.
- Do not add a limit, a constraint, or an effect that nobody asked for.

## Keep every frame whole

- Fill every frame between two states. A blank frame, a part that turns white first, a jump, or a ghost is a defect.
- Keep the elements that both states share visible in every frame. The element that becomes another hands its parts over.
- Do not switch sibling views by fading out and then in. Keep both views and their order in the frames between.
- Prefer one moving edge. Keep content at its final place, and let the edge reveal or cover it.
- Make both resting states right before you tune the motion between them.
- Give the loading state and the loaded state the same geometry, so a popover never jumps or flips.
- Measure the final size and side of a popover before it appears. Do not animate its height while it is positioned.
- Do not resize a visible window during a transition. Show a window only after its content renders.
- Replace content only after the new content is ready. Never put an `await` between clearing and drawing.
- After a resize that clears a drawing buffer, draw one frame synchronously.
- When the subject of a list changes, replace the whole list in one frame. Use item motion only inside one list.
- Take a leaving item out of the layout at once. Fade it at its position measured before the update.
- If an item starts to leave during a slide, stop the slide and fade the item where it is.
- Keep the anchor of an exit animation mounted and sized until the exit animation ends.
- During an asynchronous switch, never show the old subject or a third state. Clear a selection when the target state changes.
- During a short wait, do not dim a whole control group. Dimming reads as a flash. Queue the latest input.
- Start each animation from the current rendered value. If a motion reverses, turn it around from where it is.
- Compute the final value before the first frame. Do not correct it after the animation ends.
- Measure start positions from a stable layout, never from a view that still resizes.
- Run a fade on linear time. A fade on a steep position curve ends in a few frames and reads as a flash.
- Interpolate colors with no jump on the last frame.
- Do not stack two translucent fills. The origin gives up its fill during the transition.
- In a shared-element transition, hide the origin copy at once. The moving copy lands exactly on the target pixels.
- Clear transition styles only after the element is hidden. Check the last frames.
- Restore the scroll position in the frame of the layout change, before paint.
- Put a transition only on the properties that change. Do not add a blanket transition to every element.
- Start the timing of an animation after its first frame paints.
- Animate every layout switch, including a flip that a breakpoint causes. Do not teleport a visible part.
- Animate a height change with one moving edge, between pixel values. Let one element own each height animation.
- Put a height animation inside the scroll area, so no state shows an extra scrollbar.
- Keep shared controls at the same size and center in every mode. Keep the same reserved inset in every mode.
- When a mode changes, move only the overlay that needs room. Do not reflow unrelated content.
- Pass a shape change through forms that the element already has. Do not invent a shape for the change.
- Fade clipped scroll content at every edge where more content continues, in every mode.
- Do not let an edge fade dim the content at rest.
- Reserve room for hover outlines, shadows, scale, and focus rings, so no container clips them.

## Drive moving parts from one source

- Parts that move together read one input in one frame, from one function. Do not tune two curves to look alike.
- A part that another part pushes locks to the pushing edge. It shares the curve and the duration.
- Parts that start or end together share one duration definition.
- Parts that leave together share one fade, and all of their pieces disappear together.
- An attached part never reaches full opacity before its host. It starts at the same moment as its cause.
- A part can react in its own character. Its driver sets when, where, and how far it moves.
- Compute indicators, progress, and container height from the live scroll position. Give them no transition of their own.
- Let clicks, keys, gestures, and selections drive the same scroll.
- An element on a moving layer reads the motion value of the layer in the same frame.
- Import durations, curves, and thresholds from one source. Do not copy literal values.
- Use one value for one meaning. If you cannot name the source of a number, remove the number.

## Follow the hand

- List every input. A continuous input defines the motion and moves one to one with the hand.
- A click or a key plays the same motion as the gesture.
- If a part takes a continuous input, the hand drives its motion. There, a motion that only a click can play is wrong.
- A motion that a state change causes needs no gesture. If a motion implies a gesture, make the gesture work.
- A back gesture follows the finger one to one, with no resistance and no drag limit.
- During a back gesture, show each frame of the click transition at the same progress.
- On release, continue from the current position at the speed of the hand.
- Past halfway or on a fast flick, finish. Otherwise go back. Use the same curve, and do not pause and replay.
- Start a gesture only where it belongs, on a surface that the user can see. Content keeps its own gestures.
- A nested horizontal scroller claims horizontal gestures and passes vertical ones to the outer scroller.
- Before you fix a gesture conflict, read the outer listener and count the events that reach it.
- React at the press. The first frame after the input moves toward the result, in the character of the part.
- Continue the press reaction into the result on release.
- Where the hand leads, do not pop. A pop reads as a teleport.
- Run an effect only during the phase that causes it. Free dragging tracks the hand exactly.
- After a gesture settles, add no delayed correction. The end state holds still.
- Leave no idle gap between a deformation and its rebound.
- On release, bring each part back from its current state before it fades. Do not fade a frozen frame.
- Keep a closing motion visible until it ends.
- Give every exit path its own closing motion: tear, cancel, and close during a gesture. End all feedback there.
- Give each gesture direction visible feedback. Give the opposite direction mirrored feedback with the same cause.
- Keep feedback visible for its whole run. If a surface covers its place, keep the feedback with its cause.
- Do not move an element to a place without a cause only to avoid a cover.
- Defer a layout change under the hand until release, so the grabbed part stays put.
- If a gesture can skip steps, show in the interface that steps can be skipped.
- Do not reuse the thresholds of another gesture. A small pull must not flip a page.
- Treat a quick flick right after a gesture as new input. It is not leftover momentum.

## Damp the hand near thresholds

- Add hysteresis where a hand rests near a threshold. Show a cue at a closer point than where it hides.
- Before you hide a cue, wait briefly. A quick return cancels the hide.
- Do not delay the first reaction. Stabilize only repeated changes.
- Do not buy zero flashes with delays.
- While content scrolls under a still pointer, keep the gesture target until the pointer moves past tremor.
- When content scrolls or changes under a still pointer, run the hover hit test again.
- On hover, fade passive content and show controls. Do not reflow content when the pointer enters or leaves.
- Collapse space only with an explicit toggle. Expand it again when an action needs it.

## Move levels along their space

- Move levels along their space: the list at the start, the content at the end.
- Forward pushes in from the end, and back reverses it. A jump over pages shows every page that it passes.
- Give the tabs, steps, and pages of one level the same switch motion.
- Give every level change a keyboard path: Esc steps back.
- A running task takes Esc first. After a switch, move focus into the shown level.
- Hidden levels ignore window-level keys.
- Slide reordered items from their old places to their new places. Start only when the order changes.
- Do not let repeated updates cancel a running move. Put reorder motion in the shared component.
- When content scrolls out of view, keep its context visible, and design how the context changes.
- Let the scroll drive that change, so that scrolling back reverses it.
- Carry only principles to another platform. Build its visuals in the language of that platform.

## Show feedback in motion

- A press effect that every control has is not feedback. Feedback shows the outcome of the press.
- Express feedback with the variants and tokens of the shared components. Do not write keyframes in one control.
- When a mode changes the role of a control, morph the control in place.
- Show the selected state before the view moves on, so that the user sees the press land.
- While a menu is open or closing, keep the hover look of its target. Keep its trigger highlighted.
- When the user asks for reduced motion, go to the final state. Follow the existing pattern of the codebase.

## Keep what exists

- A complaint about one part changes only that part. Keep the rest, with its timings.
- Words such as "not good", "showy", or "strange" ask for another expression. They do not ask for a removal.
- If one effect is rejected, remove only that effect. When you fix a criticized part, do not change a praised part.
- When a reviewer asks to refine how motions relate, tune the relation. Do not remove the original motion.
- A new motion, a simpler code path, or a restyle never removes an approved motion, gesture, or adaptive layout.
- Do not rewrite an accepted motion unless a measurement shows a defect. When a motion is rejected, measure why, and record it.
- Use an approved motion for every transition and every variant of its element. Fix every place that shares a fault.
- An approved written plan does not approve the motion. Check the frames.

## Measure the cost

- Measure the cost of motion during a drag, a resize, or a scroll against a baseline. A dropped frame is a motion fault.
- In a frame callback, do not decode images, upload textures, or compile shaders. Do not reallocate a buffer of the same size.
- Run a frame loop only while something moves. Check that it stops at rest.

## Check the frames

Check every motion frame by frame, on web and on desktop. [references/frame-checks.md](references/frame-checks.md) gives the methods.

- Drive the motion as a person does. Release a trackpad gesture halfway, drag a little, flick, jump pages, and toggle fast.
- Change the state while the part is open and while it is closed.
- Use real conditions. Include real window sizes, expanded states, scroll bars, long lists, many items, both themes, and the real frame cap.
- Test every input against every moving element. Test mixed cases too.
- Verify a shared motion change in every place that uses it, opened by its real input.
- For a motion across windows, record the screen region that holds every window. One window shows half of it.
- Look at the frames as images. Numbers alone miss small landing offsets.
- Report a fix only when frames show that the fault is gone. Run the same check on the old code as a control.
- State which checks need a person, for example feel, and which states automation cannot reach.

## Show motion in a pull request

- Add motion evidence only to a pull request about motion. In other pull requests, describe a motion change in one sentence.
- Make the keyframe strips with [references/keyframe-strips.md](references/keyframe-strips.md). Follow it step by step.
- Frame each strip on the motion: every moving part at every moment, with even padding. Keep window frames, the desktop, and other apps out.
- Give a transparent page or window a plain solid backdrop before you capture. Use the same backdrop on both sides.
- Take keyframes from a real run. Do not stop a motion in the middle to stage a frame.
- If only motion changed, do not capture still screenshots again.
- In the pull request, give the measured frame data, the anomalies, and what stayed unverified.

## Review checklist

- Does each motion have a written cause? Did the draft pass the subtraction pass?
- Is any effect, value, or threshold copied from another part without a reason that holds here?
- Does every frame between two states have content, with no blank, white, jumping, or ghost frame?
- Do parts that move together read one input? Do parts that leave together share one fade?
- Does every continuous input drive the motion one to one? Does a release continue at the speed of the hand?
- Do the approved motions, gestures, and adaptive layouts stay as they were?
- Were the frames checked in real conditions, with the methods of the frame-check reference?
- Does a pull request about motion show keyframe strips with the same frame and backdrop on both sides?
