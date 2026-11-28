/** Small Response helpers shared by the audio and video compat wrappers. */

/**
 * Reshape a successful provider Response while keeping its status and non-body
 * headers (X-OmniRoute-* meta, CORS, request ids). Transport/body headers are
 * dropped because the JSON body is being replaced.
 */
export function cloneJsonResponse(source: Response, body: unknown): Response {
  const headers = new Headers();
  for (const [name, value] of source.headers.entries()) {
    const lower = name.toLowerCase();
    if (
      lower === "content-length" ||
      lower === "content-encoding" ||
      lower === "transfer-encoding" ||
      lower === "content-type"
    ) {
      continue;
    }
    headers.set(name, value);
  }
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), {
    status: source.status,
    statusText: source.statusText,
    headers,
  });
}

export function manifestErrorResponse(status: number, message: string, type: string): Response {
  return Response.json({ error: { message, type } }, { status });
}

export function notAllowedResponse(): Response {
  return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
}
