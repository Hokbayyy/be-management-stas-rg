const express = require("express");
const swaggerUi = require("swagger-ui-express");
const openApiSpec = require("../../docs/openapi-event-portal.json");

const router = express.Router();

// Raw OpenAPI 3.0.3 JSON spec for Postman / Insomnia / Swagger Editor import
router.get("/openapi.json", (_req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.json(openApiSpec);
});

const swaggerOptions = {
  customSiteTitle: "STAS-RG Event Portal API — Swagger Docs",
  swaggerOptions: {
    persistAuthorization: true,
    displayRequestDuration: true,
    docExpansion: "list",
    filter: true
  }
};

router.use("/", swaggerUi.serve, swaggerUi.setup(openApiSpec, swaggerOptions));

module.exports = router;
