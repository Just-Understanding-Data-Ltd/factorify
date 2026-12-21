import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import {
  createApplication,
  operations,
  operationsById,
  type Operation,
} from "@tx-agent-kit/application";
import {
  AgentsListQuery,
  AnnotationsListQuery,
  Authentication,
  BanditArmsListQuery,
  EdgeApi,
  EvalResultsListQuery,
  FactoriesListQuery,
  FactoryRunsListQuery,
  HostsListQuery,
  Principal,
  QueuesListQuery,
  RubricsListQuery,
  SpendListQuery,
} from "@tx-agent-kit/application/api";
import { publicPages } from "@tx-agent-kit/config";
import {
  authDatabaseProvider,
  traceCarrier,
  withDatabaseEnv,
  type EdgeEnv,
  type PlatformEnv,
} from "@tx-agent-kit/runtime";
import {
  AuthenticationError,
  UnavailableError,
  ValidationError,
  toHttpError,
} from "@tx-agent-kit/runtime/errors";
import { Context, Effect, FileSystem, Layer, Path, Scheduler, Schema } from "effect";
import {
  Etag,
  HttpPlatform,
  HttpRouter,
  HttpServerRequest,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { nativeBridge } from "./native-bridge";
import { handleStripeWebhook } from "./stripe-webhook";
import { observeHttp } from "./telemetry";
// scaffold:api-handler-imports

type ApiEnv = EdgeEnv & { readonly RELEASE_COMMIT?: string };

const RequestApp = Context.Reference<
  ReturnType<typeof createApplication> | undefined
>("@tx-agent-kit/api/index/RequestApp", { defaultValue: () => undefined });

const requireRequestApp = Effect.flatMap(RequestApp, (app) =>
  app
    ? Effect.succeed(app)
    : Effect.fail(
        new UnavailableError({ message: "Application context unavailable." }),
      ),
);

const runPublic = <Op extends Operation>(
  operation: Op,
  input: Op["input"]["Type"],
) =>
  Effect.flatMap(requireRequestApp, (app) =>
    app.invoke(operation, input).pipe(Effect.mapError(toHttpError)),
  );

const runAuthed = <Op extends Operation>(
  operation: Op,
  input: Op["input"]["Type"],
) =>
  Effect.flatMap(requireRequestApp, (app) =>
    Effect.flatMap(Principal, (actor) =>
      app
        .invoke(operation, input, actor, { preAuthenticated: true })
        .pipe(Effect.mapError(toHttpError)),
    ),
  );

interface ParsedListQuery {
  readonly limit?: number;
  readonly cursor?: string;
  readonly offset?: number;
  readonly sortBy?: string;
  readonly sortOrder?: "asc" | "desc";
}

const parseListQueryFromRequest = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const searchParams = new URL(req.url, "http://localhost").searchParams;
  const out: { -readonly [K in keyof ParsedListQuery]: ParsedListQuery[K] } = {};
  const rawLimit = searchParams.get("limit");
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      return yield* new ValidationError({
        message: "limit must be a positive integer",
      });
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      return yield* new ValidationError({
        message: "limit must be between 1 and 100",
      });
    }
    out.limit = parsed;
  }
  const rawCursor = searchParams.get("cursor");
  if (rawCursor !== null) out.cursor = rawCursor;
  const rawOffset = searchParams.get("offset");
  if (rawOffset !== null) {
    if (!/^\d+$/.test(rawOffset)) {
      return yield* new ValidationError({
        message: "offset must be a non-negative integer",
      });
    }
    const parsed = Number(rawOffset);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10000) {
      return yield* new ValidationError({
        message: "offset must be between 0 and 10000",
      });
    }
    out.offset = parsed;
  }
  const rawSortBy = searchParams.get("sortBy");
  if (rawSortBy !== null) out.sortBy = rawSortBy;
  const rawSortOrder = searchParams.get("sortOrder");
  if (rawSortOrder !== null) {
    if (rawSortOrder !== "asc" && rawSortOrder !== "desc") {
      return yield* new ValidationError({
        message: "sortOrder must be asc or desc",
      });
    }
    out.sortOrder = rawSortOrder;
  }
  return out;
});

/** A list route merges its path params with the parsed query string; the operation's input schema checks the merge. */
const listInput = <Op extends Operation>(operation: Op, merged: object) =>
  Schema.decodeUnknownEffect(Schema.toType(operation.input))(merged).pipe(
    Effect.mapError((error) => new ValidationError({ message: error.message })),
  );

const runPublicList = <Op extends Operation>(operation: Op, base: object) =>
  parseListQueryFromRequest.pipe(
    Effect.flatMap((query) => listInput(operation, { ...base, ...query })),
    Effect.flatMap((input) => runPublic(operation, input)),
  );

const runAuthedList = <Op extends Operation>(
  operation: Op,
  base: object,
  queryDef?: {
    readonly fromSearchParams: (
      input: URLSearchParams | string,
    ) => Effect.Effect<object, { readonly message: string }>;
  },
) =>
  queryDef
    ? Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const parsed = yield* queryDef
          .fromSearchParams(new URL(req.url, "http://localhost").searchParams)
          .pipe(
            Effect.mapError(
              (err) => new ValidationError({ message: err.message }),
            ),
          );
        return yield* runAuthed(operation, yield* listInput(operation, { ...base, ...parsed }));
      })
    : parseListQueryFromRequest.pipe(
        Effect.flatMap((query) => listInput(operation, { ...base, ...query })),
        Effect.flatMap((input) => runAuthed(operation, input)),
      );

// Pre-build the Effect HttpApi router and Web handler ONCE at module scope.
const AuthenticationLive = Layer.succeed(Authentication, (httpEffect) =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const app = yield* RequestApp;
    if (!app) {
      return yield* new AuthenticationError({ message: "Please sign in to continue." });
    }
    const actor = yield* app
      .authenticate(new Headers(req.headers))
      .pipe(
        Effect.mapError(
          () =>
            new AuthenticationError({
              message: "Please sign in to continue.",
            }),
        ),
      );
    if (!actor) {
      return yield* new AuthenticationError({ message: "Please sign in to continue." });
    }
    return yield* httpEffect.pipe(Effect.provideService(Principal, actor));
  }),
);

const nativeHandlers = HttpApiBuilder.group(EdgeApi, "native", (handlers) =>
  handlers
    .handle("nativeBudget", (req) =>
      runAuthed(operationsById.nativeBudget, { ...req.params }),
    )
    .handle("approveNativeBudget", (req) =>
      runAuthed(operationsById.approveNativeBudget, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("rejectNativeBudget", (req) =>
      runAuthed(operationsById.rejectNativeBudget, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("reconcileNativeUsage", (req) =>
      runAuthed(operationsById.reconcileNativeUsage, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("nativeDeliveries", (req) =>
      runAuthedList(operationsById.nativeDeliveries, { ...req.params }),
    )
    .handle("replayNativeDelivery", (req) =>
      runAuthed(operationsById.replayNativeDelivery, { ...req.params }),
    )
    .handle("requestNativeJob", (req) =>
      runAuthed(operationsById.requestNativeJob, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("getNativeJob", (req) =>
      runAuthed(operationsById.getNativeJob, { ...req.params }),
    )
    .handle("listNativeJobs", (req) =>
      runAuthedList(operationsById.listNativeJobs, { ...req.params }),
    )
    .handle("cancelNativeJob", (req) =>
      runAuthed(operationsById.cancelNativeJob, { ...req.params }),
    ),
);

const authHandlers = HttpApiBuilder.group(EdgeApi, "auth", (handlers) =>
  handlers
    .handle("getCapabilities", (req) =>
      runAuthed(operationsById.getCapabilities, { ...req.query }),
    )
    .handle("identity", () => runAuthed(operationsById.identity, {})),
);

const healthHandlers = HttpApiBuilder.group(EdgeApi, "health", (handlers) =>
  handlers.handle("health", () => runPublic(operationsById.health, {})),
);

const organizationsHandlers = HttpApiBuilder.group(
  EdgeApi,
  "organizations",
  (handlers) =>
    handlers
      .handle("listOrganizations", () =>
        runAuthedList(operationsById.listOrganizations, {}),
      )
      .handle("createOrganization", (req) =>
        runAuthed(operationsById.createOrganization, { ...req.payload }),
      )
      .handle("bootstrapOrganization", (req) =>
        runAuthed(operationsById.bootstrapOrganization, { ...req.params }),
      )
      .handle("updateOrganization", (req) =>
        runAuthed(operationsById.updateOrganization, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("deleteOrganization", (req) =>
        runAuthed(operationsById.deleteOrganization, { ...req.params }),
      )
      .handle("transferOwnership", (req) =>
        runAuthed(operationsById.transferOwnership, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("listNotifications", (req) =>
        runAuthedList(operationsById.listNotifications, { ...req.params }),
      )
      .handle("listAuditLog", (req) =>
        runAuthedList(operationsById.listAuditLog, { ...req.params }),
      ),
);

const workspaceHandlers = HttpApiBuilder.group(
  EdgeApi,
  "workspace",
  (handlers) =>
    handlers
      .handle("listWorkspaces", (req) =>
        runAuthed(operationsById.listWorkspaces, { ...req.params }),
      )
      .handle("createWorkspace", (req) =>
        runAuthed(operationsById.createWorkspace, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("listWorkspaceMembers", (req) =>
        runAuthed(operationsById.listWorkspaceMembers, { ...req.params }),
      )
      .handle("getWorkspace", (req) =>
        runAuthed(operationsById.getWorkspace, { ...req.params }),
      )
      .handle("updateWorkspace", (req) =>
        runAuthed(operationsById.updateWorkspace, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("deleteWorkspace", (req) =>
        runAuthed(operationsById.deleteWorkspace, { ...req.params }),
      )
      .handle("assignWorkspaceMember", (req) =>
        runAuthed(operationsById.assignWorkspaceMember, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("unassignWorkspaceMember", (req) =>
        runAuthed(operationsById.unassignWorkspaceMember, { ...req.params }),
      ),
);

const membersHandlers = HttpApiBuilder.group(EdgeApi, "members", (handlers) =>
  handlers
    .handle("listMembers", (req) =>
      runAuthedList(operationsById.listMembers, { ...req.params }),
    )
    .handle("updateMember", (req) =>
      runAuthed(operationsById.updateMember, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("removeMember", (req) =>
      runAuthed(operationsById.removeMember, { ...req.params }),
    )
    .handle("createInvitation", (req) =>
      runAuthed(operationsById.createInvitation, {
        ...req.params,
        ...req.payload,
      }),
    ),
);

const invitesHandlers = HttpApiBuilder.group(EdgeApi, "invites", (handlers) =>
  handlers
    .handle("listInvitations", (req) =>
      runAuthed(operationsById.listInvitations, { ...req.params }),
    )
    .handle("revokeInvitation", (req) =>
      runAuthed(operationsById.revokeInvitation, { ...req.params }),
    )
    .handle("acceptInvitation", (req) =>
      runAuthed(operationsById.acceptInvitation, { ...req.params }),
    ),
);

const permissionsHandlers = HttpApiBuilder.group(
  EdgeApi,
  "permissions",
  (handlers) =>
    handlers.handle("getPermissions", (req) =>
      runAuthed(operationsById.getPermissions, { ...req.params }),
    ),
);

const creditsHandlers = HttpApiBuilder.group(EdgeApi, "credits", (handlers) =>
  handlers
    .handle("getCreditAccount", (req) =>
      runAuthed(operationsById.getCreditAccount, { ...req.params }),
    )
    .handle("getCreditLedger", (req) =>
      runAuthedList(operationsById.getCreditLedger, { ...req.params }),
    )
    .handle("getUsage", (req) =>
      runAuthedList(operationsById.getUsage, { ...req.params }),
    )
    .handle("reserveCredits", (req) =>
      runAuthed(operationsById.reserveCredits, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("commitCredits", (req) =>
      runAuthed(operationsById.commitCredits, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("releaseCredits", (req) =>
      runAuthed(operationsById.releaseCredits, { ...req.params }),
    )
    .handle("setSpendCap", (req) =>
      runAuthed(operationsById.setSpendCap, {
        ...req.params,
        ...req.payload,
      }),
    ),
);

const featuresHandlers = HttpApiBuilder.group(
  EdgeApi,
  "features",
  (handlers) =>
    handlers
      .handle("listFeatures", (req) =>
        runAuthedList(operationsById.listFeatures, { ...req.params }),
      )
      .handle("createFeature", (req) =>
        runAuthed(operationsById.createFeature, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("voteFeature", (req) =>
        runAuthed(operationsById.voteFeature, { ...req.params }),
      )
      .handle("setFeatureStatus", (req) =>
        runAuthed(operationsById.setFeatureStatus, {
          ...req.params,
          ...req.payload,
        }),
      ),
);

const notificationsHandlers = HttpApiBuilder.group(
  EdgeApi,
  "notifications",
  (handlers) =>
    handlers.handle("readNotification", (req) =>
      runAuthed(operationsById.readNotification, {
        ...req.params,
        ...req.payload,
      }),
    ),
);

const billingHandlers = HttpApiBuilder.group(EdgeApi, "billing", (handlers) =>
  handlers
    .handle("getSubscription", (req) =>
      runAuthed(operationsById.getSubscription, { ...req.params }),
    )
    .handle("getBillingCapabilities", (req) =>
      runAuthed(operationsById.getBillingCapabilities, { ...req.params }),
    )
    .handle("checkout", (req) =>
      runAuthed(operationsById.checkout, { ...req.params }),
    )
    .handle("portal", (req) =>
      runAuthed(operationsById.portal, { ...req.params }),
    )
    .handle("topup", (req) =>
      runAuthed(operationsById.topup, { ...req.params }),
    )
    .handle("getRecharge", (req) =>
      runAuthed(operationsById.getRecharge, { ...req.params }),
    )
    .handle("updateRecharge", (req) =>
      runAuthed(operationsById.updateRecharge, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("getStripePublicKey", (req) =>
      runAuthed(operationsById.getStripePublicKey, { ...req.params }),
    )
    .handle("billingHistory", (req) =>
      runAuthed(operationsById.billingHistory, { ...req.params }),
    ),
);

const jobsHandlers = HttpApiBuilder.group(EdgeApi, "jobs", (handlers) =>
  handlers
    .handle("drainJobs", (req) =>
      runAuthed(operationsById.drainJobs, { ...req.params }),
    )
    .handle("listJobs", (req) =>
      runAuthed(operationsById.listJobs, { ...req.params }),
    ),
);

const feedbackPublicHandlers = HttpApiBuilder.group(
  EdgeApi,
  "feedbackPublic",
  (handlers) =>
    handlers
      .handle("listFeedback", () =>
        runPublicList(operationsById.listFeedback, {}),
      )
      .handle("listFeedbackComments", (req) =>
        runPublic(operationsById.listFeedbackComments, { ...req.params }),
      ),
);

const feedbackHandlers = HttpApiBuilder.group(
  EdgeApi,
  "feedback",
  (handlers) =>
    handlers
      .handle("getFeedbackAccess", () =>
        runAuthed(operationsById.getFeedbackAccess, {}),
      )
      .handle("createFeedback", (req) =>
        runAuthed(operationsById.createFeedback, { ...req.payload }),
      )
      .handle("voteFeedback", (req) =>
        runAuthed(operationsById.voteFeedback, { ...req.params }),
      )
      .handle("unvoteFeedback", (req) =>
        runAuthed(operationsById.unvoteFeedback, { ...req.params }),
      )
      .handle("feedbackStatus", (req) =>
        runAuthed(operationsById.feedbackStatus, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("commentFeedback", (req) =>
        runAuthed(operationsById.commentFeedback, {
          ...req.params,
          ...req.payload,
        }),
      ),
);

const emailHandlers = HttpApiBuilder.group(EdgeApi, "email", (handlers) =>
  handlers
    .handle("getEmailDeliveryStatus", (req) =>
      runAuthed(operationsById.getEmailDeliveryStatus, { ...req.params }),
    )
    .handle("emailPreviews", (req) =>
      runAuthedList(operationsById.emailPreviews, { ...req.params }),
    )
    .handle("emailPreferences", (req) =>
      runAuthed(operationsById.emailPreferences, { ...req.params }),
    )
    .handle("setEmailPreferences", (req) =>
      runAuthed(operationsById.setEmailPreferences, {
        ...req.params,
        ...req.payload,
      }),
    ),
);

const emailPublicHandlers = HttpApiBuilder.group(
  EdgeApi,
  "emailPublic",
  (handlers) =>
    handlers.handle("unsubscribe", (req) =>
      runPublic(operationsById.unsubscribe, { ...req.params }),
    ),
);

const keysHandlers = HttpApiBuilder.group(EdgeApi, "keys", (handlers) =>
  handlers
    .handle("listApiKeys", (req) =>
      runAuthed(operationsById.listApiKeys, { ...req.params }),
    )
    .handle("createApiKey", (req) =>
      runAuthed(operationsById.createApiKey, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("revokeApiKey", (req) =>
      runAuthed(operationsById.revokeApiKey, { ...req.params }),
    ),
);

const modulesPublicHandlers = HttpApiBuilder.group(
  EdgeApi,
  "modulesPublic",
  (handlers) =>
    handlers.handle("getModules", () =>
      runPublic(operationsById.getModules, {}),
    ),
);

const adminHandlers = HttpApiBuilder.group(EdgeApi, "admin", (handlers) =>
  handlers.handle("adminOrganizations", () =>
    runAuthed(operationsById.adminOrganizations, {}),
  ),
);

const campaignsHandlers = HttpApiBuilder.group(
  EdgeApi,
  "campaigns",
  (handlers) =>
    handlers
      .handle("listCampaigns", (req) =>
        runAuthedList(operationsById.listCampaigns, { ...req.params }),
      )
      .handle("createCampaign", (req) =>
        runAuthed(operationsById.createCampaign, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("enrollCampaign", (req) =>
        runAuthed(operationsById.enrollCampaign, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("cancelCampaign", (req) =>
        runAuthed(operationsById.cancelCampaign, { ...req.params }),
      ),
);

const automationsHandlers = HttpApiBuilder.group(
  EdgeApi,
  "automations",
  (handlers) =>
    handlers
      .handle("listAutomations", (req) =>
        runAuthedList(operationsById.listAutomations, { ...req.params }),
      )
      .handle("createAutomation", (req) =>
        runAuthed(operationsById.createAutomation, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("pauseAutomation", (req) =>
        runAuthed(operationsById.pauseAutomation, {
          ...req.params,
          ...req.payload,
        }),
      )
      .handle("automationHistory", (req) =>
        runAuthedList(operationsById.automationHistory, { ...req.params }),
      ),
);

const queuesHandlers = HttpApiBuilder.group(EdgeApi, "queues", (handlers) =>
  handlers
    .handle("queues_list", (req) =>
      runAuthedList(operationsById.queues_list, { ...req.params }, QueuesListQuery),
    )
    .handle("queues_get", (req) =>
      runAuthed(operationsById.queues_get, { ...req.params }),
    )
    .handle("queues_create", (req) =>
      runAuthed(operationsById.queues_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("queues_update", (req) =>
      runAuthed(operationsById.queues_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("queues_remove", (req) =>
      runAuthed(operationsById.queues_remove, { ...req.params }),
    ),
);

const hostsHandlers = HttpApiBuilder.group(EdgeApi, "hosts", (handlers) =>
  handlers
    .handle("hosts_list", (req) =>
      runAuthedList(operationsById.hosts_list, { ...req.params }, HostsListQuery),
    )
    .handle("hosts_get", (req) =>
      runAuthed(operationsById.hosts_get, { ...req.params }),
    )
    .handle("hosts_create", (req) =>
      runAuthed(operationsById.hosts_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("hosts_update", (req) =>
      runAuthed(operationsById.hosts_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("hosts_remove", (req) =>
      runAuthed(operationsById.hosts_remove, { ...req.params }),
    ),
);

const factoriesHandlers = HttpApiBuilder.group(EdgeApi, "factories", (handlers) =>
  handlers
    .handle("factories_list", (req) =>
      runAuthedList(operationsById.factories_list, { ...req.params }, FactoriesListQuery),
    )
    .handle("factories_get", (req) =>
      runAuthed(operationsById.factories_get, { ...req.params }),
    )
    .handle("factories_create", (req) =>
      runAuthed(operationsById.factories_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("factories_update", (req) =>
      runAuthed(operationsById.factories_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("factories_remove", (req) =>
      runAuthed(operationsById.factories_remove, { ...req.params }),
    ),
);

const factory_runsHandlers = HttpApiBuilder.group(EdgeApi, "factory_runs", (handlers) =>
  handlers
    .handle("factory_runs_list", (req) =>
      runAuthedList(operationsById.factory_runs_list, { ...req.params }, FactoryRunsListQuery),
    )
    .handle("factory_runs_get", (req) =>
      runAuthed(operationsById.factory_runs_get, { ...req.params }),
    )
    .handle("factory_runs_create", (req) =>
      runAuthed(operationsById.factory_runs_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("factory_runs_update", (req) =>
      runAuthed(operationsById.factory_runs_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("factory_runs_remove", (req) =>
      runAuthed(operationsById.factory_runs_remove, { ...req.params }),
    ),
);

const rubricsHandlers = HttpApiBuilder.group(EdgeApi, "rubrics", (handlers) =>
  handlers
    .handle("rubrics_list", (req) =>
      runAuthedList(operationsById.rubrics_list, { ...req.params }, RubricsListQuery),
    )
    .handle("rubrics_get", (req) =>
      runAuthed(operationsById.rubrics_get, { ...req.params }),
    )
    .handle("rubrics_create", (req) =>
      runAuthed(operationsById.rubrics_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("rubrics_update", (req) =>
      runAuthed(operationsById.rubrics_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("rubrics_remove", (req) =>
      runAuthed(operationsById.rubrics_remove, { ...req.params }),
    ),
);

const eval_resultsHandlers = HttpApiBuilder.group(EdgeApi, "eval_results", (handlers) =>
  handlers
    .handle("eval_results_list", (req) =>
      runAuthedList(operationsById.eval_results_list, { ...req.params }, EvalResultsListQuery),
    )
    .handle("eval_results_get", (req) =>
      runAuthed(operationsById.eval_results_get, { ...req.params }),
    )
    .handle("eval_results_create", (req) =>
      runAuthed(operationsById.eval_results_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("eval_results_update", (req) =>
      runAuthed(operationsById.eval_results_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("eval_results_remove", (req) =>
      runAuthed(operationsById.eval_results_remove, { ...req.params }),
    ),
);

const annotationsHandlers = HttpApiBuilder.group(EdgeApi, "annotations", (handlers) =>
  handlers
    .handle("annotations_list", (req) =>
      runAuthedList(operationsById.annotations_list, { ...req.params }, AnnotationsListQuery),
    )
    .handle("annotations_get", (req) =>
      runAuthed(operationsById.annotations_get, { ...req.params }),
    )
    .handle("annotations_create", (req) =>
      runAuthed(operationsById.annotations_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("annotations_update", (req) =>
      runAuthed(operationsById.annotations_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("annotations_remove", (req) =>
      runAuthed(operationsById.annotations_remove, { ...req.params }),
    ),
);

const bandit_armsHandlers = HttpApiBuilder.group(EdgeApi, "bandit_arms", (handlers) =>
  handlers
    .handle("bandit_arms_list", (req) =>
      runAuthedList(operationsById.bandit_arms_list, { ...req.params }, BanditArmsListQuery),
    )
    .handle("bandit_arms_get", (req) =>
      runAuthed(operationsById.bandit_arms_get, { ...req.params }),
    )
    .handle("bandit_arms_create", (req) =>
      runAuthed(operationsById.bandit_arms_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("bandit_arms_update", (req) =>
      runAuthed(operationsById.bandit_arms_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("bandit_arms_remove", (req) =>
      runAuthed(operationsById.bandit_arms_remove, { ...req.params }),
    ),
);

const agentsHandlers = HttpApiBuilder.group(EdgeApi, "agents", (handlers) =>
  handlers
    .handle("agents_list", (req) =>
      runAuthedList(operationsById.agents_list, { ...req.params }, AgentsListQuery),
    )
    .handle("agents_get", (req) =>
      runAuthed(operationsById.agents_get, { ...req.params }),
    )
    .handle("agents_create", (req) =>
      runAuthed(operationsById.agents_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("agents_update", (req) =>
      runAuthed(operationsById.agents_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("agents_remove", (req) =>
      runAuthed(operationsById.agents_remove, { ...req.params }),
    ),
);

const spendHandlers = HttpApiBuilder.group(EdgeApi, "spend", (handlers) =>
  handlers
    .handle("spend_list", (req) =>
      runAuthedList(operationsById.spend_list, { ...req.params }, SpendListQuery),
    )
    .handle("spend_get", (req) =>
      runAuthed(operationsById.spend_get, { ...req.params }),
    )
    .handle("spend_create", (req) =>
      runAuthed(operationsById.spend_create, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("spend_update", (req) =>
      runAuthed(operationsById.spend_update, {
        ...req.params,
        ...req.payload,
      }),
    )
    .handle("spend_remove", (req) =>
      runAuthed(operationsById.spend_remove, { ...req.params }),
    ),
);

// scaffold:api-handlers

const SyncScheduler = Layer.succeed(
  Scheduler.Scheduler,
  new Scheduler.MixedScheduler("sync"),
);

const PlatformLayer = Layer.mergeAll(
  Path.layer,
  Etag.layer,
  HttpPlatform.layer.pipe(Layer.provideMerge(FileSystem.layerNoop({}))),
);

const AllHandlers = Layer.mergeAll(
  nativeHandlers,
  authHandlers,
  healthHandlers,
  organizationsHandlers,
  workspaceHandlers,
  membersHandlers,
  invitesHandlers,
  permissionsHandlers,
  creditsHandlers,
  featuresHandlers,
  notificationsHandlers,
  billingHandlers,
  jobsHandlers,
  feedbackPublicHandlers,
  feedbackHandlers,
  emailHandlers,
  emailPublicHandlers,
  keysHandlers,
  modulesPublicHandlers,
  adminHandlers,
  campaignsHandlers,
  automationsHandlers,
  queuesHandlers,
  hostsHandlers,
  factoriesHandlers,
  factory_runsHandlers,
  rubricsHandlers,
  eval_resultsHandlers,
  annotationsHandlers,
  bandit_armsHandlers,
  agentsHandlers,
  spendHandlers,
  // scaffold:all-handlers
);

const ApiLayer = HttpApiBuilder.layer(EdgeApi).pipe(
  Layer.provide(AllHandlers),
  Layer.provide(AuthenticationLive),
  Layer.provide(PlatformLayer),
  Layer.provideMerge(SyncScheduler),
);

const apiWebHandler = HttpRouter.toWebHandler(ApiLayer, {
  disableLogger: true,
});

function handleHealth(
  request: Request,
  env: { readonly RELEASE_COMMIT?: string },
) {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") {
    return Response.json({
      status: "ok",
      commit: env.RELEASE_COMMIT ?? "dev",
      provider: authDatabaseProvider === "pg" ? "postgres" : "d1",
    });
  }
  return undefined;
}

const databaseHandler = {
  async fetch(request: Request, env: ApiEnv, ctx: ExecutionContext) {
    const health = handleHealth(request, env);
    if (health) return health;
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/internal/native/"))
      return nativeBridge(request, env);
    if (url.pathname === "/journal" || url.pathname.startsWith("/journal/"))
      return Response.redirect(
        new URL(
          url.pathname.replace(/^\/journal/, "/blog") + url.search,
          request.url,
        ),
        308,
      );
    if (url.pathname === "/mcp" && env.MCP) return env.MCP.fetch(request);
    if (
      !url.pathname.startsWith("/api/") &&
      !url.pathname.startsWith("/.well-known/")
    ) {
      const appRoute =
        /^\/(dashboard|onboarding|features|feedback|feedback-admin|roadmap|credits|billing|notifications|email|campaigns|automations|native-jobs|audit|data|settings|oauth|org|app|account|admin|sign-in|sign-up|forgot-password|reset-password|invite|device|authorize|unsubscribe)(\/|$)/.test(
          url.pathname,
        );
      const asset = /\.(js|css|png|svg|ico|woff2?|xml|txt|map)$/.test(
        url.pathname,
      );
      if (
        !appRoute &&
        !asset &&
        !publicPages.some(
          (page) =>
            page.path === url.pathname.replace(/\/$/, "") ||
            page.path === url.pathname,
        )
      )
        return new Response("Page not found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
      const response = await env.ASSETS.fetch(request);
      if (!appRoute) return response;
      const headers = new Headers(response.headers);
      headers.set("X-Robots-Tag", "noindex, nofollow");
      return new Response(response.body, { status: response.status, headers });
    }
    if (url.pathname === "/api/billing/webhook" && request.method === "POST")
      return handleStripeWebhook(request, env, ctx);
    if (env.RATE_LIMITER && request.method !== "GET") {
      const { success } = await env.RATE_LIMITER.limit({
        key: request.headers.get("CF-Connecting-IP") ?? "local",
      });
      if (!success)
        return Response.json({ error: "Too many requests" }, { status: 429 });
    }
    if (!env.AUTH_SECRET)
      return Response.json(
        { error: "Authentication unavailable" },
        { status: 503 },
      );

    // Construct the application context ONCE per request and share across auth + HttpApi.
    const trace = traceCarrier(request.headers);
    const app = createApplication(env, trace ? { trace } : {});
    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/oauth-authorization-server/api/auth"
    )
      return oauthProviderAuthServerMetadata(app.auth)(request);
    if (url.pathname === "/.well-known/openid-configuration")
      return oauthProviderOpenIdConfigMetadata(app.auth)(request);
    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    )
      return Response.json({
        resource: env.APP_URL + "/mcp",
        authorization_servers: [env.APP_URL + "/api/auth"],
        scopes_supported: [
          "api:read",
          "api:write",
          ...operations
            .filter((operation) => !operation.protocol)
            .map((operation) => `op:${operation.id}`),
        ],
      });
    if (url.pathname.startsWith("/api/auth/api-key/"))
      return Response.json(
        {
          code: "forbidden",
          message: "Manage scoped API keys through organization settings.",
        },
        { status: 403 },
      );
    if (
      url.pathname.startsWith("/api/auth/organization/") &&
      ![
        "/api/auth/organization/create",
        "/api/auth/organization/set-active",
        "/api/auth/organization/set-active-team",
      ].includes(url.pathname)
    )
      return Response.json(
        {
          code: "forbidden",
          message:
            "Use the organization application API for management operations.",
        },
        { status: 403 },
      );
    if (url.pathname.startsWith("/api/auth/"))
      return app.auth.handler(request);

    const requestContext = Context.make(RequestApp, app);
    return apiWebHandler.handler(request, requestContext);
  },
} satisfies ExportedHandler<ApiEnv>;

function localIdentity(
  response: Response,
  env: Pick<EdgeEnv, "ENVIRONMENT" | "WORKTREE_ID">,
) {
  if (env.ENVIRONMENT !== "local" || !env.WORKTREE_ID) return response;
  const headers = new Headers(response.headers);
  headers.set("x-tx-worktree", env.WORKTREE_ID);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const databaseApi = {
  fetch(request: Request, env: ApiEnv, ctx: ExecutionContext) {
    return observeHttp(request, env, (request) =>
      databaseHandler.fetch(request, env, ctx),
    ).then((response) => localIdentity(response, env));
  },
};

export default {
  fetch(
    request: Request,
    env: PlatformEnv & { readonly RELEASE_COMMIT?: string },
    ctx: ExecutionContext,
  ) {
    const health = handleHealth(request, env);
    if (health) return Promise.resolve(localIdentity(health, env));
    return observeHttp(request, env, (request) =>
      withDatabaseEnv(env, (databaseEnv) =>
        databaseHandler.fetch(request, databaseEnv, ctx),
      ),
    ).then((response) => localIdentity(response, env));
  },
} satisfies ExportedHandler<PlatformEnv>;
