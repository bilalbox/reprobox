export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/artifacts/")) {
      return new Response("Not Found", { status: 404 });
    }

    const key = url.pathname.slice("/artifacts/".length);
    if (!key) {
      return new Response("Missing artifact key", { status: 400 });
    }

    const hasRange = request.headers.has("range");
    const object = await env.VM_IMAGES.get(
      key,
      hasRange ? { range: request.headers } : undefined,
    );
    if (!object) {
      return new Response("Artifact not found", { status: 404 });
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    headers.set("accept-ranges", "bytes");

    const isPartial =
      hasRange &&
      object.range !== undefined &&
      "offset" in object.range &&
      "length" in object.range &&
      object.range.offset !== undefined &&
      object.range.length !== undefined;

    if (isPartial) {
      const start = object.range.offset!;
      const end = start + object.range.length! - 1;
      headers.set("content-range", `bytes ${start}-${end}/${object.size}`);
      headers.set("content-length", String(object.range.length!));
    } else {
      headers.set("content-length", String(object.size));
    }

    return new Response(request.method === "HEAD" ? null : object.body, {
      status: isPartial ? 206 : 200,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
