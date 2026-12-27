/** For a workflow that starts programs itself, and not with `command`: it notices when one has hung, as Factorify does with its own. */
export { HangLimit, type HangWatch, hungFor, makeHangWatch } from "@factorify/provider-core/hang-watch";
