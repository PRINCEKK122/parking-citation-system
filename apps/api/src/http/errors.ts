import type { ErrorRequestHandler, RequestHandler } from "express";
import type { ApiError, ApiErrorCode } from "@pcs/shared";

/** Throw from any handler to send the one JSON error shape with this status and code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function errorBody(code: ApiErrorCode, message: string, details?: unknown): ApiError {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody("not_found", "No such route."));
};

/** Last middleware. Known errors keep their status; anything else is logged and becomes a 500. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json(errorBody(err.code, err.message, err.details));
    return;
  }
  // express.json() parse failures and oversized bodies.
  if (err?.type === "entity.parse.failed") {
    res.status(400).json(errorBody("validation_failed", "The request body is not valid JSON."));
    return;
  }
  if (err?.type === "entity.too.large") {
    res.status(413).json(errorBody("validation_failed", "The request body is too large."));
    return;
  }
  req.log.error({ err }, "unhandled error");
  res.status(500).json(errorBody("internal", "Something went wrong."));
};
