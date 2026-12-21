import {Effect} from "effect";
import {user} from "@tx-agent-kit/auth";
import {Credits} from "@tx-agent-kit/credits";
import {member,organization} from "@tx-agent-kit/organization";
import {attempt,connect,type EdgeEnv} from "@tx-agent-kit/runtime";
import {createApplication} from "./application";
import {inTenant} from "./context";
/** An explicit scenario composes public application behaviour on disposable storage. */
export const createTenantScenario=(env:EdgeEnv,options:{email:string;name?:string;credits?:number})=>Effect.gen(function*(){
 const app=createApplication(env);
 const login=yield* attempt(()=>app.auth.api.signUpEmail({body:{email:options.email,name:options.name??"Test user",password:"disposable-test-password-123"}}));
 const actor={userId:login.user.id,headers:new Headers({authorization:`Bearer ${login.token}`})};
 const organization=yield* app.execute("createOrganization",{name:options.name??"Test organization",slug:crypto.randomUUID()},actor);
 const workspaces=yield* app.execute("listWorkspaces",{tenantId:organization.id},actor);
 const credits=options.credits;
 if(credits)yield* inTenant(env,organization.id,Credits.use(service=>service.grant("scenario-fixture",credits)),Credits.Live);
 return {app,actor,organization,workspaces};
});

/** Inserts a user who owns a new organization straight into the control database, without signing up or placing the tenant. */
export const seedOrganizationOwner = (
  controlDb: EdgeEnv["CONTROL_DB"],
  owner: { tenantId: string; userId: string; userName: string; organizationName: string },
) => {
  const db = connect(controlDb);
  return Effect.all([
    attempt(() => db.insert(user).values({
      id: owner.userId,
      name: owner.userName,
      email: `${owner.userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    attempt(() => db.insert(organization).values({
      id: owner.tenantId,
      name: owner.organizationName,
      slug: owner.tenantId,
      createdAt: new Date(),
    })),
    attempt(() => db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: owner.tenantId,
      userId: owner.userId,
      role: "owner",
      createdAt: new Date(),
    })),
  ], { discard: true });
};
