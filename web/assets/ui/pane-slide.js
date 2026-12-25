import {
  holdLayout,
  motionDuration,
  onMotionPreferenceChange,
  reducedMotion,
  untilLayoutChanges
} from "./motion.js";

const boxOf = (node) => {
  const box = node.getBoundingClientRect();
  return box.width ? box : null;
};

/** What `slidePane` moves, as it is on screen now, also halfway through a slide. */
function look(layout) {
  const content = layout.querySelector("#work-entry > .chat-body");
  const frame = boxOf(content);
  const column = [...content.querySelectorAll(".composer")].map(boxOf).find(Boolean) ?? frame;
  const { gridTemplateColumns, paddingRight } = getComputedStyle(layout);
  return {
    layout: { gridTemplateColumns, paddingRight },
    title: { paddingRight: getComputedStyle(layout.querySelector(".app-titlebar")).paddingRight },
    content,
    width: frame?.width,
    left: column?.left
  };
}

/**
 * Runs a change that opens or closes the column beside the conversation.
 *
 * The conversation is laid out once, at the width it is going to. The grid then
 * eases between its columns, so the card's edge follows the pane, while the
 * conversation keeps that width and only travels to its new place. Called again
 * halfway, it goes on from what is on screen.
 */
export function slidePane(
  change,
  part,
  { layout = document.querySelector(".app-layout"), body = document.body } = {}
) {
  if (reducedMotion() || document.hidden) {
    change();
    window.dispatchEvent(new Event("resize"));
    return;
  }
  const from = look(layout);
  const animations = [];
  const { content } = from;
  let playing = true;
  let release = () => {};
  function finish() {
    if (!playing) return;
    playing = false;
    release();
    for (const animation of animations) animation.cancel();
    content.style.removeProperty("width");
    holdLayout(null, body);
    window.dispatchEvent(new Event("resize"));
  }
  holdLayout(finish, body);
  body.dataset.layoutAnimating = part;
  change();
  const to = look(layout);

  const timing = {
    duration: motionDuration("--motion-layout", 240),
    easing: getComputedStyle(document.documentElement).getPropertyValue("--ease-standard").trim()
  };
  const play = (node, first, last) => animations.push(node.animate([first, last], timing));
  play(layout, from.layout, to.layout);
  play(layout.querySelector(".app-titlebar"), from.title, to.title);
  if (from.width && to.width) {
    content.style.width = `${to.width}px`;
    play(content, { transform: `translateX(${from.left - to.left}px)` }, { transform: "none" });
  }
  animations[0].addEventListener("finish", finish);
  const watched = [untilLayoutChanges(layout, finish), onMotionPreferenceChange(finish)];
  release = () => watched.forEach((stop) => stop());
}
