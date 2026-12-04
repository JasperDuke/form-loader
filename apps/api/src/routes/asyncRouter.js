// Express 4 does not forward rejected handler promises to error middleware.
export function forwardErrors(router) {
  for (const layer of router.stack) {
    for (const route of layer.route?.stack || []) {
      const handler = route.handle;
      route.handle = (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
    }
  }
  return router;
}
