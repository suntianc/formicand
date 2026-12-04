/** Screen actions are distinct from document operations. Providers do not receive shell scripts. */
export type GuiAction =
  | { type: "click"; x: number; y: number; button: "left" | "right" }
  | { type: "double_click"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "drag"; x: number; y: number; toX: number; toY: number }
  | { type: "menu"; path: string[] }
  | { type: "type"; text: string; keys?: string[] }
  | { type: "key"; keys: string[] }
  | { type: "press" | "confirm"; elementId: string }
  | { type: "set_value"; elementId: string; value: string }
  | { type: "activate" }
  | { type: "restore"; restoreId: string };
export interface GuiObservation {
  capturedAt: string;
  width: number;
  height: number;
  image: Uint8Array;
  accessibilityText?: string;
}
export interface GuiProvider {
  id: string;
  observe(target: string, signal?: AbortSignal): Promise<GuiObservation>;
  act(target: string, action: GuiAction, signal?: AbortSignal): Promise<void>;
}
