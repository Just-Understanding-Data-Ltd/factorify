import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export async function observabilityStack() {
  const project = `tx-otel-${process.pid}-${Date.now()}`;
  const args = [
    "compose",
    "-p",
    project,
    "-f",
    "deployment/observability/compose.local.yaml",
  ];
  const command = (more: string[]) =>
    exec("docker", [...args, ...more], { maxBuffer: 1024 * 1024 * 8 });
  const close = () => command(["down", "--volumes", "--remove-orphans"]);
  try {
    await command(["up", "-d"]);
    const port = async (service: string, port: number) => {
      const result = await command(["port", service, String(port)]);
      return `http://${result.stdout.trim()}`;
    };
    const urls = {
      collector: await port("collector", 4318),
      health: await port("collector", 13133),
      prometheus: await port("prometheus", 9090),
      jaeger: await port("jaeger", 16686),
      loki: await port("loki", 3100),
    };
    const stopAt = Date.now() + 60000;
    for (;;) {
      try {
        if (
          (await fetch(urls.health)).ok &&
          (await fetch(`${urls.loki}/ready`)).ok &&
          (await fetch(`${urls.prometheus}/-/ready`)).ok
        )
          break;
      } catch {}
      if (Date.now() > stopAt)
        throw new Error("Observability stack did not become healthy");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return { urls, close, command };
  } catch (error) {
    await close();
    throw error;
  }
}
