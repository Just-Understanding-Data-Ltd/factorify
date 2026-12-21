import { Context, Schema } from "effect";
import { HttpApiMiddleware } from "effect/http-api";
import { AppHttpErrors, AuthenticationError } from "@tx-agent-kit/runtime/errors";

export const ApiId = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.check(Schema.isMaxLength(200)),
);

export interface ApiPrincipal {
  readonly userId: string;
  readonly headers: Headers;
  readonly keyTenantId?: string;
  readonly permissions?: string[];
  readonly credential?: "key" | "oauth";
}

export class Principal extends Context.Service<Principal, ApiPrincipal>()(
  "@tx-agent-kit/application/api-primitives/Principal",
) {}

export class Authentication extends HttpApiMiddleware.Service<
  Authentication,
  { provides: Principal }
>()("Authentication", { error: AuthenticationError }) {}

export const errors = AppHttpErrors;
export const tenantParams = { tenantId: ApiId };
export const resourceParams = { tenantId: ApiId, id: ApiId };
export const idParams = { id: ApiId };
