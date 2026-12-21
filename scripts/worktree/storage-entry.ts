import {
  handleStorage,
  clearStorage,
  type StorageBindings,
} from "./storage-handler";
export default {
  async fetch(request: Request, env: StorageBindings & { MASTER: string }) {
    const prefix = request.headers.get("x-storage-prefix");
    if (
      request.headers.get("x-storage-master") !== env.MASTER ||
      !prefix ||
      !/^tx-[a-f0-9]{12}-[a-f0-9]{24}$/.test(prefix)
    )
      return new Response(null, { status: 401 });
    try {
      if (
        new URL(request.url).pathname === "/clear" &&
        request.method === "POST"
      ) {
        await clearStorage(env, prefix);
        return Response.json({ ok: true });
      }
      return await handleStorage(request, env, prefix);
    } catch {
      return new Response(null, { status: 400 });
    }
  },
};
