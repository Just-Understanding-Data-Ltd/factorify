export interface HotkeyEventLike {
  readonly key: string;
  readonly repeat: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly targetTag: string;
  readonly targetEditable: boolean;
}

/**
 * The annotate verdict key a keydown stands for, or null. A held key repeats keydown: each
 * repeat would record a verdict on the next run in the queue, one the reviewer never saw, so
 * only the first press counts. Typing in a field or a contenteditable never triggers a verdict.
 */
export const annotateHotkey = (e: HotkeyEventLike): "g" | "b" | "n" | null => {
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.targetEditable || e.targetTag === "INPUT" || e.targetTag === "TEXTAREA" || e.targetTag === "SELECT") return null;
  const k = e.key.toLowerCase();
  return k === "g" || k === "b" || k === "n" ? k : null;
};
