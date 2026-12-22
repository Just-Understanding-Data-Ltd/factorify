import type { Html } from "effect/ui/html";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import type { FactoryRow } from "@wb/domain/types";

export const factoryOptions = <Msg>(h: Html.H<Msg>, factories: ReadonlyArray<FactoryRow>) =>
  factories.map(({ id, name }) => NativeSelectOption(h).key(id).attr("value", id).children(name));

/** Which factory's runs a list shows. */
export const FactoryFilter = <Msg>(
  h: Html.H<Msg>,
  factories: ReadonlyArray<FactoryRow>,
  value: string | undefined,
  onChange: (event: { readonly value: string }) => Msg,
) =>
  NativeSelect(h, { size: "sm", class: "w-44 text-xs", value: value ?? "", onChange }).children(
    NativeSelectOption(h).attr("value", "").children("All Factories"),
    factoryOptions(h, factories),
  );
