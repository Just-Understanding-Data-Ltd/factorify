import { Schema } from "effect";
import {
  AnnotationsListQuery,
  AnnotationsPageSchema,
  AnnotationsRow,
  AnnotationsService,
  CreateAnnotations,
  UpdateAnnotations,
} from "@tx-agent-kit/annotations";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const annotationsOperations = [
  op(
    "annotations_list",
    "annotations list",
    "GET",
    "/api/organizations/:tenantId/annotations",
    Schema.Struct({
      ...Scope.fields,
      ...AnnotationsListQuery.InputSchema.fields,
    }),
    AnnotationsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AnnotationsService.use((s) => s.list(i)),
        AnnotationsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "annotations",
      action: "list",
      group: "annotations",
    },
  ),
  op(
    "annotations_get",
    "annotations get",
    "GET",
    "/api/organizations/:tenantId/annotations/:id",
    Resource,
    AnnotationsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AnnotationsService.use((s) => s.get(i.id)),
        AnnotationsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "annotations",
      action: "get",
      group: "annotations",
    },
  ),
  op(
    "annotations_create",
    "annotations create",
    "POST",
    "/api/organizations/:tenantId/annotations",
    Schema.Struct({ ...Scope.fields, ...CreateAnnotations.fields }),
    AnnotationsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AnnotationsService.use((s) => s.create({ runId: i.runId, rubricId: i.rubricId, artifactSha256: i.artifactSha256, verdict: i.verdict, annotatorEmail: i.annotatorEmail, criteriaOverridesJson: i.criteriaOverridesJson, notes: i.notes, timestampSec: i.timestampSec })),
        AnnotationsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "annotations",
      action: "create",
      group: "annotations",
    },
  ),
  op(
    "annotations_update",
    "annotations update",
    "PATCH",
    "/api/organizations/:tenantId/annotations/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateAnnotations.fields }),
    AnnotationsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AnnotationsService.use((s) => s.update(i.id, { ...(i.runId !== undefined ? { runId: i.runId } : {}), ...(i.rubricId !== undefined ? { rubricId: i.rubricId } : {}), ...(i.artifactSha256 !== undefined ? { artifactSha256: i.artifactSha256 } : {}), ...(i.verdict !== undefined ? { verdict: i.verdict } : {}), ...(i.annotatorEmail !== undefined ? { annotatorEmail: i.annotatorEmail } : {}), ...(i.criteriaOverridesJson !== undefined ? { criteriaOverridesJson: i.criteriaOverridesJson } : {}), ...(i.notes !== undefined ? { notes: i.notes } : {}), ...(i.timestampSec !== undefined ? { timestampSec: i.timestampSec } : {}) })),
        AnnotationsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "annotations",
      action: "update",
      group: "annotations",
    },
  ),
  op(
    "annotations_remove",
    "annotations remove",
    "DELETE",
    "/api/organizations/:tenantId/annotations/:id",
    Resource,
    AnnotationsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        AnnotationsService.use((s) => s.remove(i.id)),
        AnnotationsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: true,
        idempotent: true,
      },
      admin: true,
      kind: "crud",
      resource: "annotations",
      action: "remove",
      group: "annotations",
    },
  ),
];
export const annotationsResource = {
  name: "annotations",
  label: "Annotations",
  scope: "organization",
  fields: [{"name":"runId","type":"text"},{"name":"rubricId","type":"text"},{"name":"artifactSha256","type":"text"},{"name":"verdict","type":"text"},{"name":"annotatorEmail","type":"text"},{"name":"criteriaOverridesJson","type":"text"},{"name":"notes","type":"text"},{"name":"timestampSec","type":"integer"}],
  operations: {
    list: "annotations_list",
    get: "annotations_get",
    create: "annotations_create",
    update: "annotations_update",
    remove: "annotations_remove",
  },
} as const;
