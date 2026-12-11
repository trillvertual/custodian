import Fastify from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import staticPlugin from "@fastify/static";
import { ZodError } from "zod";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config.ts";
import { type Database } from "./db.ts";
import { HttpError, sessionCookieName } from "./http.ts";
import { equal, hash } from "./security.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerMemberRoutes } from "./routes/members.ts";
import { registerRecordRoutes } from "./routes/records.ts";
import { registerRotationRoutes } from "./routes/rotation.ts";
import { registerTokenRoutes } from "./routes/tokens.ts";
import { registerIntegrationRoutes } from "./routes/integrations.ts";
import { registerMcpRoutes } from "./routes/mcp.ts";
import { registerRecordBatch } from "./records-batch.ts";
import { registerTrustedDevices } from "./trusted-devices.ts";
import { registerOAuth } from "./oauth.ts";

export { HttpError } from "./http.ts";

export async function buildApp(
  db: Database,
  {
    serveStatic = true,
    logger = true,
  }: { serveStatic?: boolean; logger?: boolean } = {},
) {
  const app = Fastify({
    logger: logger
      ? {
          redact: [
            "req.headers.cookie",
            "req.headers.authorization",
            "req.headers['x-custodian-ticket']",
            "req.headers['x-custodian-integration-key']",
            "res.headers.set-cookie",
          ],
          serializers: {
            req: (r) => ({
              method: r.method,
              url: String(r.url).split("?")[0],
              hostname: r.hostname,
            }),
          },
        }
      : false,
    bodyLimit: 8 * 1024 * 1024,
    trustProxy: false,
  });
  app.decorateRequest("auth", null);
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.secure ? [] : null,
      },
    },
    referrerPolicy: { policy: "no-referrer" },
  });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
  app.addHook("onRequest", async (req, reply) => {
    reply.header(
      "Permissions-Policy",
      "camera=(self), microphone=(), geolocation=()",
    );
    if (!req.url.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    const pathname = req.url.split("?")[0];
    if (pathname === "/api/mcp" || pathname === "/api/mcp/env") return;

    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.headers.origin !== config.origin
    )
      throw new HttpError(403, "Недопустимый источник запроса.");
    const raw = req.cookies[sessionCookieName()];
    if (raw) {
      const { rows } = await db.query(
        "SELECT u.*,s.csrf,s.method,s.authenticated_at,s.credential_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status<>'suspended'",
        [hash(raw)],
      );
      if (rows[0])
        req.auth = {
          user: rows[0],
          csrf: rows[0].csrf,
          method: rows[0].method,
          authenticatedAt: rows[0].authenticated_at,
          sessionHash: hash(raw),
          credentialId: rows[0].credential_id,
        };
    }
    if (
      req.auth &&
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      (typeof req.headers["x-csrf-token"] !== "string" ||
        !equal(req.headers["x-csrf-token"], req.auth.csrf))
    )
      throw new HttpError(403, "Сессия изменилась. Обновите страницу.");
  });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        error: "Некорректные данные запроса.",
        issues: error.issues.map((i) => ({
          path: i.path,
          message: i.message,
        })),
      });
    const status = Number((error as { statusCode?: number }).statusCode ?? 500);
    if (status === 429)
      return reply.code(429).send({
        error: "Слишком много попыток. Подождите минуту и попробуйте снова.",
      });
    if (error instanceof HttpError && status === 502)
      return reply.code(502).send({ error: error.message });
    if (status >= 500) {
      req.log.error({ err: error }, "Request failed");
      return reply
        .code(500)
        .send({ error: "Не удалось выполнить действие. Повторите запрос." });
    }
    return reply.code(status).send({
      error: error instanceof Error ? error.message : "Некорректный запрос.",
    });
  });

  registerAuthRoutes(app, db);
  registerOAuth(app, db);
  registerMemberRoutes(app, db);
  registerRecordBatch(app, db);
  registerTrustedDevices(app, db);
  registerRecordRoutes(app, db);
  registerRotationRoutes(app, db);
  registerTokenRoutes(app, db);
  registerIntegrationRoutes(app, db);
  registerMcpRoutes(app, db);

  const root = resolve(
    process.cwd(),
    process.cwd().endsWith("/apps/server") ? "../web/dist" : "apps/web/dist",
  );
  if (serveStatic && existsSync(root)) {
    await app.register(staticPlugin, {
      root,
      index: "index.html",
      preCompressed: true,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/"))
        return reply.code(404).send({ error: "Маршрут не найден." });
      return reply.sendFile("index.html");
    });
  }
  return app;
}
