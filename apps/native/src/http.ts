import {
  bridgeAuthorized,
  validNativeMessage,
  type NativeMessage,
  traceCarrier,
  type TraceCarrier,
} from "@tx-agent-kit/runtime";
export async function handleDispatch(
  request: Request,
  secret: string | undefined,
  deliver: (message: NativeMessage, trace?: TraceCarrier) => Promise<void>,
) {
  if (request.method === "GET" && new URL(request.url).pathname === "/health")
    return Response.json({ ok: true });
  if (
    request.method !== "POST" ||
    new URL(request.url).pathname !== "/dispatch"
  )
    return new Response(null, { status: 404 });
  if (!(await bridgeAuthorized(request, secret)))
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  // unknown-input: HTTP JSON is validated before dispatch.
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > 2048) return new Response(null, { status: 413 });
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!validNativeMessage(body))
    return Response.json({ error: "Invalid reference" }, { status: 400 });
  try {
    const trace = traceCarrier(request.headers);
    if (trace) await deliver(body, trace);
    else await deliver(body);
    return Response.json({ accepted: true });
  } catch {
    return Response.json({ accepted: false }, { status: 503 });
  }
}
