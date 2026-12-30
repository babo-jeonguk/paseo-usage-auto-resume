export const ACCESS_DENIED = "USAGE_AUTO_RESUME_ACCESS_DENIED";

export function accessDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  if (
    "requestId" in error &&
    typeof error.requestId === "string" &&
    "userMessage" in error &&
    typeof error.userMessage === "string"
  ) {
    return (
      code === "access_denied" ||
      (code === "handler_error" && error.userMessage === `Request failed: ${ACCESS_DENIED}`)
    );
  }
  return code === "forbidden" && "cause" in error && accessDenied(error.cause);
}
