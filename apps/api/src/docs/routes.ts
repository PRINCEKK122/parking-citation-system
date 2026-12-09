import express, { Router } from "express";
import { absolutePath } from "swagger-ui-dist";
import type { AppDeps } from "../deps.js";
import { buildOpenApi } from "./openapi.js";

/**
 * Swagger UI at /docs, with the spec at /docs/openapi.json. The UI files come from the
 * swagger-ui-dist package (no CDN). "Try it out" requests run on this origin with the session
 * cookie, and the page copies the pcs_csrf cookie into X-CSRF-Token on every request.
 */
const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Parking Citation API</title>
  <link rel="stylesheet" href="/docs/ui/swagger-ui.css">
</head>
<body>
  <div id="swagger"></div>
  <script src="/docs/ui/swagger-ui-bundle.js"></script>
  <script src="/docs/ui/swagger-ui-standalone-preset.js"></script>
  <script src="/docs/init.js"></script>
</body>
</html>`;

// Kept in a separate file so the page needs no inline script.
const INIT = `
function csrf() {
  var m = document.cookie.match(/(?:^|; )pcs_csrf=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}
window.ui = SwaggerUIBundle({
  url: "/docs/openapi.json",
  dom_id: "#swagger",
  deepLinking: true,
  displayRequestDuration: true,
  tryItOutEnabled: true,
  presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
  layout: "StandaloneLayout",
  requestInterceptor: function (req) {
    req.headers["X-CSRF-Token"] = csrf();
    req.credentials = "same-origin";
    return req;
  },
});
`;

export function docsRouter(_deps: AppDeps) {
  const router = Router();
  router.use("/docs/ui", express.static(absolutePath(), { index: false, maxAge: "1h" }));
  router.get("/docs/openapi.json", (_req, res) => {
    // Relative: "Try it out" calls whatever origin served this page (the proxy in production).
    res.json(buildOpenApi("/"));
  });
  router.get("/docs/init.js", (_req, res) => {
    res.type("application/javascript").send(INIT);
  });
  router.get(["/docs", "/docs/"], (_req, res) => {
    res.type("html").send(PAGE);
  });
  return router;
}
