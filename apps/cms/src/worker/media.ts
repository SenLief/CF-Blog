function mediaHeaders(object: R2Object): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function hasObjectBody(object: R2Object | R2ObjectBody): object is R2ObjectBody {
  return "body" in object;
}

export async function serveMedia(
  bucket: R2Bucket,
  encodedKey: string,
  request?: Request
): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(encodedKey);
  } catch {
    return new Response("Invalid media key", { status: 400 });
  }

  if (!key || key.includes("\0")) {
    return new Response("Invalid media key", { status: 400 });
  }

  if (request?.method === "HEAD") {
    const object = await bucket.head(key);
    if (!object) {
      return new Response("Media not found", { status: 404 });
    }
    const headers = mediaHeaders(object);
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }

  const object = await bucket.get(
    key,
    request ? { onlyIf: request.headers } : undefined
  );
  if (!object) {
    return new Response("Media not found", { status: 404 });
  }

  const headers = mediaHeaders(object);
  if (!hasObjectBody(object)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(object.body, { headers });
}
