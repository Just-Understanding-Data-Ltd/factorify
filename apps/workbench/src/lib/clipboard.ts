/** Copying a text. A browser offers its clipboard only to a page that it got over https, or from the computer that it runs on. */
import { Effect } from "effect";

/**
 * Copies as a person does, by "copy" with something selected, for which a page needs no clipboard.
 * What is copied is the text itself, not how the page shows it. When the browser refuses this as well,
 * the element that shows the text stays selected, for a person to copy.
 */
export const copyAsSelected = (text: string, shownIn?: string): boolean => {
  const shown = shownIn === undefined ? null : document.getElementById(shownIn);
  const selection = getSelection();
  const give = (event: ClipboardEvent) => {
    event.preventDefault();
    event.clipboardData?.setData("text/plain", text);
  };
  selection?.selectAllChildren(shown ?? document.body);
  document.addEventListener("copy", give);
  const copied = document.execCommand("copy");
  document.removeEventListener("copy", give);
  if (copied || shown === null) selection?.removeAllRanges();
  return copied;
};

/** Whether `text` was copied. `shownIn` is the id of the element that shows it, if one does. */
export const copies = (text: string, shownIn?: string): Effect.Effect<boolean> =>
  Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.try(() => copyAsSelected(text, shownIn))),
    Effect.orElseSucceed(() => false),
  );
