import cors from "@fastify/cors";
import Fastify from "fastify";
import { config } from "./config.js";
import { migrate } from "./db.js";
import { log } from "./log.js";
import { ensureSigningKeyPair } from "./runtimeConfig.js";
import { registerAdminRoutes } from "./admin.js";
import { registerAppReleasePublicRoutes, seedInitialAppReleaseFromStatic } from "./appReleaseService.js";
import { registerCollectorRoutes } from "./collector.js";
import { registerRegistryRoutes, seedBundledScripts } from "./registry.js";
import { startRepairScheduler } from "./repairScheduler.js";

async function bootstrap(): Promise<void> {
  await migrate();
  ensureSigningKeyPair();
  await seedBundledScripts();
  await seedInitialAppReleaseFromStatic();

  const app = Fastify({
    logger: false,
    bodyLimit: config.maxContentLength + 1024 * 64
  });
  await app.register(cors, { origin: false });

  app.get("/health", async () => ({ ok: true, service: "llm-backend", version: "2.0.0" }));

  await registerRegistryRoutes(app);
  await registerCollectorRoutes(app);
  await registerAppReleasePublicRoutes(app);
  await registerAdminRoutes(app);

  app.setErrorHandler(async (error, request, reply) => {
    log.error("request failed", { url: request.url, error: error.message });
    return reply.code(500).send({ code: 500, msg: "server_error", data: null });
  });

  await app.listen({ host: "0.0.0.0", port: config.port });
  // 必须在开始服务之后再启动：首次扫描会回收上一轮进程留下的僵尸修复作业。
  startRepairScheduler();
  log.info(`llm-backend listening on ${config.port}`);
}

bootstrap().catch((error) => {
  log.error("fatal startup error", { error: error instanceof Error ? error.stack || error.message : String(error) });
  process.exit(1);
});
