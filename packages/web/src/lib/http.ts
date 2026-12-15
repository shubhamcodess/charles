/** The server's own error message from a failed response body (JSON with an error field), else a plain line. */
export function errorText(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as { error?: unknown };
    if (j && typeof j.error === "string") return j.error;
  } catch {
    /* not JSON */
  }
  return status === 413 ? "The file is larger than this server accepts." : `The server answered ${status}.`;
}
