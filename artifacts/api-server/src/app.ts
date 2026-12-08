import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import compression from "compression";
import pinoHttp from "pino-http";
import path from "node:path";
import router from "./routes";
import { logger } from "./lib/logger";
import { DatabaseUnavailableError } from "./lib/mysql";
import { linkupsUploadDirectory } from "./lib/linkups-uploads";

const app: Express = express();
app.set("trust proxy", 1);
app.use(compression({ threshold: 1024 }));

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
// A bulk tour import carries many listings in one request, so that route gets
// a larger body limit. It must be registered before the global parser.
app.use("/api/admin/adventures/bulk", express.json({ limit: "2mb" }));
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: true, limit: "32kb" }));
app.use(cookieParser());

app.use(
  "/api/uploads",
  express.static(linkupsUploadDirectory, {
    dotfiles: "deny",
    index: false,
    immutable: true,
    maxAge: "1y",
    setHeaders(res) {
      res.setHeader("X-Content-Type-Options", "nosniff");
    },
  }),
);

app.use("/api", router);

const staticDirectory = process.env["STATIC_DIR"];
if (staticDirectory) {
  const staticRoot = path.resolve(process.cwd(), staticDirectory);
  app.use(
    express.static(staticRoot, {
      index: "index.html",
      setHeaders(res, filePath) {
        const relativePath = path
          .relative(staticRoot, filePath)
          .split(path.sep)
          .join("/");

        if (
          relativePath.startsWith("assets/") &&
          /-[A-Za-z0-9_-]{8,}\.(?:js|css)$/.test(relativePath)
        ) {
          res.setHeader(
            "Cache-Control",
            "public, max-age=31536000, immutable",
          );
        } else if (
          /\.(?:avif|webp|png|jpe?g|svg|woff2?)$/i.test(relativePath)
        ) {
          res.setHeader(
            "Cache-Control",
            "public, max-age=604800, stale-while-revalidate=2592000",
          );
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );
  app.use((req, res, next) => {
    if (
      (req.method !== "GET" && req.method !== "HEAD") ||
      req.path === "/api" ||
      req.path.startsWith("/api/")
    ) {
      next();
      return;
    }

    res.sendFile(path.join(staticRoot, "index.html"), (error) => {
      if (error) next(error);
    });
  });
}

app.use(
  (
    error: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    // Body parsers reject oversized or malformed payloads before a route runs;
    // surface those as client errors instead of a generic 500.
    const parserErrorType =
      typeof error === "object" && error !== null && "type" in error
        ? String((error as { type?: unknown }).type)
        : "";
    if (parserErrorType === "entity.too.large") {
      req.log.info({ err: error }, "Request body rejected as too large");
      res.status(413).json({
        error:
          "That request body is too large. Split it into smaller requests — a bulk tour import accepts up to 300 tours (2 MB) at a time.",
      });
      return;
    }
    if (parserErrorType === "entity.parse.failed") {
      req.log.info({ err: error }, "Request body rejected as malformed JSON");
      res.status(400).json({ error: "That request body is not valid JSON." });
      return;
    }

    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "";
    if (error instanceof DatabaseUnavailableError) {
      req.log.warn({ err: error }, "Database is not available");
      res.status(503).json({ error: error.message });
      return;
    }
    if (code === "ER_DUP_ENTRY") {
      req.log.info({ err: error }, "Duplicate value rejected");
      res.status(409).json({
        error: "That slug or email address is already in use.",
      });
      return;
    }
    if (
      /^(ECONN|ENOTFOUND|ETIMEDOUT|PROTOCOL|ER_CON_COUNT_ERROR)/.test(code)
    ) {
      req.log.error({ err: error }, "Database connection failed");
      res.status(503).json({
        error: "The booking system cannot reach its database right now.",
      });
      return;
    }

    req.log.error({ err: error }, "API request failed");
    res.status(500).json({ error: "The request could not be completed." });
  },
);

export default app;
