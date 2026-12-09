import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

export type ToolResult = AgentToolResult<unknown> & { isError?: boolean };

export interface ImageSource {
  kind: "computer" | "browser";
  label?: string;
  sourceObservationId?: string;
}

/** Keeps observed pixels as evidence; an application without one only shows them to the model. */
export interface ImageArchive {
  put(input: {
    data: Buffer;
    mimeType: "image/png" | "image/jpeg";
    source: ImageSource;
    signal?: AbortSignal;
  }): Promise<{ imageRef: string; imageHash: string }>;
}

/** Turns an observation with a screenshot into a tool result; only the live service supplies action credentials. */
export function createVisualFeedback(archive?: ImageArchive) {
  return async function feedback(
    result: Record<string, unknown>,
    supportsImages: boolean,
    source: ImageSource,
    signal?: AbortSignal,
    imageUnchanged = false
  ): Promise<ToolResult> {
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

export type VisualFeedback = ReturnType<typeof createVisualFeedback>;
