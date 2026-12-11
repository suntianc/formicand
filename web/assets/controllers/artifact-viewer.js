import { ui } from "../ui/language.js";

/** Only task-scoped raw artifact and project-file endpoints may create a viewer. */
export function isArtifactRawPath(value) {
  if (typeof value !== "string" || !value.startsWith("/api/")) return false;
  try {
    const url = new URL(value, "http://artifact.local");
    return (
      url.origin === "http://artifact.local" &&
      /^\/api\/tasks\/[^/]+\/(?:artifact|project-file)$/.test(url.pathname) &&
      !url.hash &&
      url.searchParams.getAll("path").length === 1 &&
      Boolean(url.searchParams.get("path")) &&
      url.searchParams.getAll("raw").length === 1 &&
      url.searchParams.get("raw") === "1" &&
      !url.searchParams.has("download")
    );
    // eslint-disable-next-line no-restricted-syntax -- the href comes from rendered markup and may be malformed; an unparsable URL is simply not a raw artifact path
  } catch {
    return false;
  }
}

/** Open session-authorized bytes in the host viewer until it closes. */
export function createArtifactViewer({
  read,
  identity,
  host,
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => URL.revokeObjectURL(url)
}) {
  const active = new Set();
  let generation = 0;
  let disposed = false;
  const release = (url) => {
    if (active.delete(url)) revokeObjectURL(url);
  };
  const unsubscribe = host.onClosed(release);
  const key = (state) => JSON.stringify([state?.status, state?.backendId, state?.baseUrl, state?.sessionId]);

  async function open(path, previewKind) {
    if (disposed || !isArtifactRawPath(path)) throw new Error(ui("无效的产出物地址"));
    const initial = identity();
    if (initial?.status !== "connected" || !initial.backendId) throw new Error(ui("后端尚未连接"));
    const at = generation;
    let url;
    try {
      const { blob } = await read(path);
      if (disposed || at !== generation || key(identity()) !== key(initial))
        throw new Error(ui("已切换后端，产出物打开操作已取消"));
      if (!(blob instanceof Blob)) throw new Error(ui("无法读取产出物内容"));
      const mime = blob.type.toLowerCase().split(";")[0];
      const safe =
        (mime === "application/octet-stream" && previewKind === "text") ||
        mime.startsWith("text/") ||
        ["application/xml", "application/xhtml+xml", "application/javascript", "application/json"].includes(
          mime
        )
          ? new Blob([blob], { type: "text/plain;charset=utf-8" })
          : blob;
      let pdf;
      if (mime === "application/pdf") {
        if (blob.size > 64 * 1024 * 1024) throw new Error(ui("PDF 产出物超过 64 MiB，请下载文件后打开"));
        pdf = { mime, bytes: await blob.arrayBuffer() };
        if (disposed || at !== generation || key(identity()) !== key(initial))
          throw new Error(ui("已切换后端，产出物打开操作已取消"));
      }
      url = createObjectURL(safe);
      active.add(url);
      await host.open(url, pdf);
    } catch (error) {
      release(url);
      throw error;
    }
  }

  function reset() {
    generation += 1;
    for (const url of active) release(url);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    reset();
    unsubscribe?.();
  }
  return { open, reset, dispose };
}
