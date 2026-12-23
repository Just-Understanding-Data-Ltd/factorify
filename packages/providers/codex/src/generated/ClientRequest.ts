// GENERATED CODE! DO NOT MODIFY BY HAND!

import type { InitializeParams } from "./InitializeParams";
import type { RequestId } from "./RequestId";
import type { GetAccountRateLimitsParams } from "./v2/GetAccountRateLimitsParams";
import type { LoginAccountParams } from "./v2/LoginAccountParams";
import type { ModelListParams } from "./v2/ModelListParams";
import type { ThreadForkParams } from "./v2/ThreadForkParams";
import type { ThreadResumeParams } from "./v2/ThreadResumeParams";
import type { ThreadStartParams } from "./v2/ThreadStartParams";
import type { TurnInterruptParams } from "./v2/TurnInterruptParams";
import type { TurnStartParams } from "./v2/TurnStartParams";

export type ClientRequest =
  { "method": "initialize", id: RequestId, params: InitializeParams, } |
  { "method": "account/login/start", id: RequestId, params: LoginAccountParams, } |
  { "method": "account/rateLimits/read", id: RequestId, params?: GetAccountRateLimitsParams | undefined, } |
  { "method": "model/list", id: RequestId, params: ModelListParams, } |
  { "method": "thread/start", id: RequestId, params: ThreadStartParams, } |
  { "method": "thread/resume", id: RequestId, params: ThreadResumeParams, } |
  { "method": "thread/fork", id: RequestId, params: ThreadForkParams, } |
  { "method": "turn/start", id: RequestId, params: TurnStartParams, } |
  { "method": "turn/interrupt", id: RequestId, params: TurnInterruptParams, };
