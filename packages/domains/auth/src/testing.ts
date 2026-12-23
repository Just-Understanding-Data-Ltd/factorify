import { rowBuilder } from "@factorify/testing";
import { serviceAccounts } from "./schema";

export const createServiceAccountsFactory = rowBuilder(serviceAccounts);
