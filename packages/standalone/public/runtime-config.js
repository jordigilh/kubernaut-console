// Local dev / non-chart-deploy fallback for /runtime-config.js. When deployed
// via kubernaut-operator or kubernaut's own Helm chart, their nginx
// ConfigMap serves an exact-match `location = /runtime-config.js` response
// templated from their own values, which nginx always prefers over a
// same-path static file -- this copy only takes effect for
// `vite dev`/`vite preview` and any other serving path that doesn't go
// through that chart-managed nginx config.
//
// #226: a deployment sets the authoritative console topology by templating
// `deploymentMode: "fleet"` or `"local"` here (kubernaut-operator#702). It
// is deliberately commented out in this fallback: absent stays the honest
// fail-closed "unknown", never a silent default.
window.__KUBERNAUT_CONFIG__ = window.__KUBERNAUT_CONFIG__ || {
  enableRawThinking: true,
  // deploymentMode: "local",
};
