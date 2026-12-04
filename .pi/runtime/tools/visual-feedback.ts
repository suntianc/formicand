import { createImageArchive, type ImageSource } from "../../../dist/src/tools/image-archive.js";
import type { RuntimeToolResult } from "../helpers.ts";

/** Archive observed pixels as evidence; only the live backend supplies action credentials. */
export function createVisualFeedback(taskDirectory?: string) {
  const archive = taskDirectory ? createImageArchive({ taskDirectory }) : undefined;
  return async function feedback(
    result: Record<string, unknown>,
    supportsImages: boolean,
    source: ImageSource,
    signal?: AbortSignal,
    imageUnchanged = false
  ): Promise<RuntimeToolResult> {
    const { image, ...metadata } = result;
    const mimeType = result.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
    // A screenshot identical to the previous one adds nothing; it is still archived.
    const imageIncluded = supportsImages && typeof image === "string" && !imageUnchanged;
    let history: Record<string, unknown> = {};
    if (archive && typeof image === "string") {
      signal?.throwIfAborted();
      try {
        const record = await archive.put({
          data: Buffer.from(image, "base64"),
          mimeType,
          source,
          signal
        });
        history = { imageRef: record.imageRef, imageHash: record.imageHash };
      } catch (error) {
        signal?.throwIfAborted();
        // A full archive must not hide current feedback or change input delivery status.
        history = {
          imageArchive: {
            saved: false,
            error: error instanceof Error ? error.message : String(error)
          }
        };
      }
    }
    const details = {
      ...metadata,
      ...history,
      visualFeedback: {
        imageIncluded,
        ...(imageIncluded || !supportsImages || !imageUnchanged ? {} : { unchanged: true })
      },
      ...(!supportsImages
        ? { reason: "当前模型不支持图像输入；请使用结构化控件或页面文本，不能猜测点击坐标" }
        : {})
    };
    return {
      content: [
        { type: "text", text: JSON.stringify(details) },
        ...(imageIncluded ? [{ type: "image" as const, mimeType, data: image }] : [])
      ],
      details
    };
  };
}
