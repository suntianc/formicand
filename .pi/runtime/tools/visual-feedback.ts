import { createImageArchive } from "../../../dist/src/tools/image-archive.js";
import { createVisualFeedback as visualFeedback } from "../../../dist/src/kit/visual-feedback.js";

/** Archive observed pixels in the Task folder as evidence; only the live backend supplies action credentials. */
export function createVisualFeedback(taskDirectory?: string) {
  return visualFeedback(taskDirectory ? createImageArchive({ taskDirectory }) : undefined);
}
