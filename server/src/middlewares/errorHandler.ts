import { ErrorRequestHandler } from "express";
import { AppError } from "../errors/AppError";

// Client-side errors raised by express.json() (body-parser 2.x / raw-body 3.x)
// before any route runs. Some carry the raw request `body` -- which can
// contain a password or a reset token -- so they are answered here and never
// passed to console.error. raw-body's own 500s (stream.encoding.set,
// stream.not.readable) are deliberately NOT listed: they are server bugs, carry
// no body, and stay on the normal log-and-500 path below.
const BODY_PARSER_ERROR_TYPES = new Set([
  "entity.parse.failed", // 400, carries `body`
  "entity.verify.failed", // 403, carries `body` (only with a `verify` option)
  "entity.too.large", // 413
  "encoding.unsupported", // 415
  "charset.unsupported", // 415
  "request.aborted", // 400
  "request.size.invalid", // 400
]);

function isBodyParserError(err: unknown): err is { type: string; status: number } {
  if (typeof err !== "object" || err === null) return false;
  const { type, status } = err as { type?: unknown; status?: unknown };
  return typeof type === "string" && BODY_PARSER_ERROR_TYPES.has(type) && typeof status === "number";
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // A response is already on its way: Express's default handler is the only
  // safe option (it closes the connection instead of writing a second reply).
  if (res.headersSent) {
    next(err);
    return;
  }

  // The client is gone (e.g. an aborted upload) -- there is no one to answer.
  const connectionClosed = res.destroyed || res.writableEnded || req.socket?.destroyed === true;

  if (isBodyParserError(err) && err.status >= 400 && err.status < 500) {
    if (connectionClosed) return;
    const message =
      err.type === "entity.parse.failed" ? "Request body must be valid JSON." : "Invalid request body.";
    res.status(err.status).json({ success: false, error: message });
    return;
  }

  if (err instanceof AppError) {
    if (connectionClosed) return;
    res.status(err.statusCode).json({ success: false, error: err.message });
    return;
  }

  console.error(err);
  if (connectionClosed) return;
  res.status(500).json({ success: false, error: "Internal server error." });
};
