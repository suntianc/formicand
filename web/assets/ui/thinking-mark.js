import { escapeHtml } from "./html.js";
import { gravityByPeriod, gravityFrames } from "./gravity.js";
import { localDay, nextPeriodDelay } from "./local-day.js";

export function thinkingMark(key) {
  return `<formicand-thinking class="thinking-spinner" data-thinking-key="${escapeHtml(key)}" aria-hidden="true"><i class="gravity-ink"></i><i class="gravity-pearl"></i><i class="gravity-orange"></i></formicand-thinking>`;
}

// Each sprite is 8px wide and scales about its center. Sample only on a
// change of motion. The browser compositor handles all intermediate frames.
function tracks(variant) {
  const frames = gravityFrames(variant);
  return [0, 1, 2].map((i) =>
    frames.map((frame) => {
      const [x, y, w, h] = frame[i];
      return { transform: `translate(${x - 4}px, ${y - 4}px) scale(${w / 8}, ${h / 8})` };
    })
  );
}

export function installThinkingMarks({
  viewport,
  reducedMotion,
  onMotionPreferenceChange,
  motionDuration,
  nativeMotion
}) {
  const mounted = new Set();
  let timer, current, keyframes;

  function sync() {
    clearTimeout(timer);
    const reduce = reducedMotion();
    const visible = [];
    for (const mark of mounted) {
      if (reduce) mark.stop();
      else if (document.hidden || !mark.inViewport) mark.pause();
      else visible.push(mark);
    }
    if (!visible.length) {
      current = keyframes = undefined;
      return;
    }
    const now = new Date();
    const { period, until } = localDay(now);
    const variant = gravityByPeriod[period];
    if (current !== variant && visible.some((mark) => mark.variant !== variant)) {
      current = variant;
      keyframes = tracks(variant);
    }
    for (const mark of visible) mark.play(variant);
    timer = setTimeout(sync, nextPeriodDelay(now, until));
  }

  customElements.define(
    "formicand-thinking",
    class extends HTMLElement {
      motions = [];

      connectedCallback() {
        mounted.add(this);
        viewport.observe(this);
      }

      connectedMoveCallback() {
        // Keep the same clock when a keyed row moves.
      }

      disconnectedCallback() {
        viewport.unobserve(this);
        mounted.delete(this);
        this.inViewport = false;
        this.stop();
        sync();
      }

      setVisible(show) {
        this.inViewport = show;
        sync();
      }

      play(variant) {
        if (this.variant === variant) {
          if (!this.hasAttribute("data-native-motion")) {
            for (const motion of this.motions) if (motion.playState === "paused") motion.play();
          }
          return;
        }
        this.stop();
        this.variant = variant;
        const duration = motionDuration("--motion-gravity-" + variant, 1810);
        this.motions = keyframes.map((frames, index) =>
          this.children[index].animate(frames, {
            id: index === 0 ? "gravity" : "",
            duration,
            iterations: Infinity
          })
        );
        // One candidate represents all three layers for clipping and handoff.
        nativeMotion?.(this.motions[0]);
      }

      pause() {
        for (const motion of this.motions) motion.pause();
      }

      stop() {
        for (const motion of this.motions) motion.cancel();
        this.motions = [];
        this.variant = undefined;
      }
    }
  );
  window.addEventListener("focus", sync);
  window.addEventListener("pageshow", sync);
  document.addEventListener("resume", sync);
  document.addEventListener("visibilitychange", sync);
  onMotionPreferenceChange(sync);
}
