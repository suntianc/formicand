import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { writePrivate } from "./secrets.js";

/** The avatars a device can pick by name; "queen" is the default. */
export const AVATAR_PRESETS = [
  "queen",
  ...Array.from({ length: 15 }, (_, index) => `ant-${String(index + 1).padStart(2, "0")}`)
] as const;

/** A picture the owner uploaded, kept as a data URL the devices show as is. */
const IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_LIMIT = 48 * 1024;
export const INSTRUCTIONS_LIMIT = 4000;

/**
 * How the owner set the Agent up for themselves: the avatar every device
 * shows, and instructions the brain reads with its system prompt.
 */
export interface AgentProfile {
  /** A preset's name, or "image" for the uploaded picture. */
  avatar: string;
  image?: string;
  instructions: string;
}

const DEFAULT: AgentProfile = { avatar: "queen", instructions: "" };

const profileFile = (home: string) => join(home, "profile.json");

export async function readProfile(home: string): Promise<AgentProfile> {
  let text: string;
  try {
    text = await readFile(profileFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT };
    throw error;
  }
  const saved = JSON.parse(text) as Partial<AgentProfile>;
  return {
    avatar: typeof saved.avatar === "string" ? saved.avatar : DEFAULT.avatar,
    ...(typeof saved.image === "string" ? { image: saved.image } : {}),
    instructions: typeof saved.instructions === "string" ? saved.instructions : ""
  };
}

/** Apply a device's changes; what it leaves out stays. A new picture becomes the avatar. */
export async function saveProfile(home: string, body: Record<string, unknown>): Promise<AgentProfile> {
  const profile = await readProfile(home);
  if (body.image !== undefined) {
    if (typeof body.image !== "string" || !IMAGE.test(body.image))
      throw new RequestInputError("头像须为 PNG、JPEG 或 WebP 图片");
    if (body.image.length > IMAGE_LIMIT) throw new RequestInputError("头像图片太大");
    profile.image = body.image;
    profile.avatar = "image";
  }
  if (body.avatar !== undefined) {
    const preset = (AVATAR_PRESETS as readonly unknown[]).includes(body.avatar);
    if (!preset && !(body.avatar === "image" && profile.image)) throw new RequestInputError("没有这个头像");
    profile.avatar = body.avatar as string;
  }
  if (body.instructions !== undefined) {
    if (typeof body.instructions !== "string") throw new RequestInputError("自定义提示词须为文字");
    const instructions = body.instructions.trim();
    if (instructions.length > INSTRUCTIONS_LIMIT)
      throw new RequestInputError(`自定义提示词最多 ${String(INSTRUCTIONS_LIMIT)} 个字符`);
    profile.instructions = instructions;
  }
  await writePrivate(profileFile(home), Buffer.from(JSON.stringify(profile, null, 2)));
  return profile;
}
