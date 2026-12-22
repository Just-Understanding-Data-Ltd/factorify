import type { Html } from "effect/ui/html";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronRightIcon } from "@wb/lib/icons";

/** The arrow of something that opens in place: down when it is open. */
export const Chevron = <Msg>(h: Html.H<Msg>, open: boolean, classes = "size-3.5 text-muted-foreground") =>
  Icon(h, open ? ChevronDownIcon : ChevronRightIcon, { class: classes });
