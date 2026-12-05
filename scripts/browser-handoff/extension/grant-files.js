import { answerDialog, describeDialog, pendingDialog } from "./debugger-input.js";
import { removeSavedDownload } from "./downloads.js";

// Upload parts belong to one native connection, and are consumed by command ID.
export function grantFiles(end) {
  const uploads = new Map();
  let uploadText = 0;
  function take(id) {
    const entry = uploads.get(id);
    if (entry) {
      uploads.delete(id);
      uploadText -= entry.size;
    }
    return entry?.parts ?? [];
  }
  return {
    receive(message) {
      if (message.type === "download-saved") {
        if (Number.isInteger(message.downloadId))
          removeSavedDownload(message.downloadId).catch((error) => console.warn("下载记录清理失败", error));
        return true;
      }
      if (message.type !== "file-part") return false;
      const { id, file, data } = message;
      if (
        typeof id !== "string" ||
        !Number.isInteger(file) ||
        file < 0 ||
        file >= 10 ||
        typeof data !== "string" ||
        !data.length ||
        uploadText + data.length > 28 * 1024 * 1024
      ) {
        end("failed");
        return true;
      }
      const entry = uploads.get(id) ?? { parts: [], size: 0 };
      (entry.parts[file] ??= []).push(data);
      entry.size += data.length;
      uploadText += data.length;
      uploads.set(id, entry);
      return true;
    },
    prepare(tabId, { id, command }) {
      const dialog = pendingDialog(tabId);
      if (command.operation === "dialog") {
        if (!dialog) throw Error("页面没有等待回答的对话框");
        return answerDialog(tabId, command.accept, command.text).then(() => ({
          ok: true,
          text: (command.accept ? "已确定" : "已取消") + "，请重新观察",
          dispatchStatus: "sent"
        }));
      }
      if (dialog) throw Error(describeDialog(dialog));
      if (command.operation === "upload") {
        const parts = take(id);
        command.files = command.files.map((file, i) => {
          const data = (parts[i] ?? []).join("");
          if (data.length !== 4 * Math.ceil(file.size / 3)) throw Error("上传文件内容不完整");
          return { ...file, data };
        });
      }
    },
    discard: take,
    // A dialog that opened while the command waited for the page is why the page did not answer.
    explain(tabId, error) {
      const dialog = pendingDialog(tabId);
      return dialog ? Error(describeDialog(dialog)) : error;
    }
  };
}
