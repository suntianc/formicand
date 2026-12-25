import { ui } from "../ui/language.js";
import { createConfirm } from "../ui/confirm-dialog.js";

const confirm = createConfirm();
const confirmDiscard = (project) =>
  confirm.ask({
    title: ui("放弃未交付的修改？"),
    copy: project
      ? ui("项目里有未交付的修改。删除后，这些会话的临时工作树和修改无法恢复。")
      : ui("会话里有未交付的修改。删除后，临时工作树和修改无法恢复。"),
    okLabel: ui("放弃修改并删除"),
    cautious: true
  });

/** Only a server-confirmed draft needs a second confirmation. Keep the original
 * checkout intact on cancellation, including the index and local commits. */
export async function deleteWithDirect(remove, project = false) {
  try {
    await remove("");
  } catch (error) {
    if (error?.code !== "direct_changes") throw error;
    if (!(await confirmDiscard(project))) return false;
    await remove("?direct=discard");
  }
  return true;
}
