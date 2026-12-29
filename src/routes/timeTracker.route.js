// The time tracker is written as ES modules, so it is loaded with import().
const logger = require("../utils/logger");

const loading = import("../timeTracker/router.js").then((m) => m.default);
loading.catch((err) => logger.error(`Time tracker failed to load: ${err.stack}`));

module.exports = (req, res, next) =>
  loading.then((router) => router(req, res, next), next);
