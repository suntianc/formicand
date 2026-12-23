import { ui } from "../ui/language.js";
import { remoteComputer } from "../ui/remote-computer.js";

/** What a group of sessions holds for the person: results not yet seen, a waiting question, work running. */
export function attentionOf(tasks, isUnread) {
  let unseen = 0,
    question = false,
    running = false;
  for (const task of tasks) {
    if (task.archived) continue;
    if (isUnread(task.taskId)) unseen += 1;
    if (task.pendingQuestion) question = true;
    if (task.status === "running") running = true;
  }
  return { unseen, question, running };
}

/** At most one mark: the count of unseen sessions, else a waiting question, else running work. */
export function attentionMark({ unseen, question, running }) {
  if (unseen)
    return {
      kind: "unseen",
      text: countText(unseen, 99),
      label: unseen === 1 ? ui("1 个会话有新结果") : ui`${unseen} 个会话有新结果`
    };
  if (question) return { kind: "question", text: "", label: ui("有待回答的问题") };
  if (running) return { kind: "running", text: "", label: ui("有会话在运行") };
  return null;
}

export const countText = (count, cap) => (count > cap ? `${cap}+` : String(count));

/** The taskbar overlay for Windows: a red disc with the count, drawn once per text. */
function overlayImage(text) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) return undefined;
  context.fillStyle = "#e5484d";
  context.beginPath();
  context.arc(16, 16, 16, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = "#ffffff";
  context.font = `700 ${text.length > 1 ? 17 : 21}px -apple-system, "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(text, 16, 17);
  return canvas.toDataURL("image/png");
}

/**
 * Paints the marks that point at sessions outside the list: the collapsed
 * rail's 置顶 and 项目 entries, the 工作 entry while 观测 is showing, and the
 * app's icon in the Dock or taskbar. The rows themselves are drawn by the
 * project controller.
 *
 * `elsewhere` names the computers the page is not working in, with what waits
 * on each: 项目 leads to them too, and the app's icon counts this computer's
 * sessions wherever the page is.
 */
export function createSessionAttention({ sidebar, state, isUnread, desktop, elsewhere = () => [] }) {
  let sentCount;
  function paint(button, mark) {
    if (!button) return;
    let badge = button.querySelector(":scope > .attention-mark");
    if (!mark) {
      badge?.remove();
      button.removeAttribute("aria-description");
      return;
    }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "attention-mark";
      badge.setAttribute("aria-hidden", "true");
      button.append(badge);
    }
    badge.dataset.kind = mark.kind;
    badge.textContent = mark.text;
    button.setAttribute("aria-description", mark.label);
  }
  function sendCount(count) {
    if (count === sentCount || typeof desktop?.setAttention !== "function") return;
    sentCount = count;
    const pending = desktop.setAttention({
      count,
      ...(count ? { overlay: overlayImage(countText(count, 9)) } : {})
    });
    // A badge that failed to send goes again with the next render.
    pending?.catch?.((error) => {
      sentCount = undefined;
      console.warn("[formicand] 应用图标角标没有更新", error);
    });
  }
  return {
    render() {
      // The rail lists pinned sessions under 置顶 and the rest under 项目; without
      // a 置顶 section (the icon rail draws pinned sessions in their projects) 项目 holds them all.
      const separate = !sidebar.querySelector("#pinned-section")?.hidden;
      const pinned = attentionOf(
        state.tasks.filter((task) => separate && task.pinned),
        isUnread
      );
      const listed = attentionOf(
        state.tasks.filter((task) => !separate || !task.pinned),
        isUnread
      );
      paint(sidebar.querySelector("#rail-pinned"), attentionMark(pinned));
      // With both states present, the folder can show the question while the
      // work icon shows the count. A hidden work icon leaves the count on the folder.
      const others = elsewhere();
      const led = {
        unseen: others.reduce((sum, { attention }) => sum + attention.unseen, listed.unseen),
        question: listed.question || others.some(({ attention }) => attention.question),
        running: listed.running
      };
      const projects = attentionMark(led);
      const simultaneous = led.unseen > 0 && led.question;
      sidebar.toggleAttribute("data-project-question-and-results", simultaneous);
      if (simultaneous) projects.label += " · " + ui("有待回答的问题");
      paint(sidebar.querySelector("#rail-projects"), projects);
      const unseen = pinned.unseen + listed.unseen;
      const away = attentionMark({ unseen });
      for (const entry of sidebar.querySelectorAll("#entry-work, #entry-observe")) paint(entry, away);
      // Away from this computer, its sessions are among the others, once they have been read.
      const own = others.find(({ local }) => local);
      sendCount(remoteComputer() ? (own?.attention.unseen ?? sentCount ?? 0) : unseen);
    }
  };
}
