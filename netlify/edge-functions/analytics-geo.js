
/**
 * @param {any} request
 * @param {any} context
 */

export default async function (request, context) {
  const geo = context.geo || {};

  const location = {
    city: geo.city || "",
    region: geo.subdivision
      ? geo.subdivision.name || ""
      : "",
    country: geo.country
      ? geo.country.name || ""
      : ""
  };

  const headers = new Headers(request.headers);

  headers.set(
    "x-ai-king-location",
    JSON.stringify(location)
  );

  headers.set(
    "x-ai-king-ip",
    context.ip || ""
  );

  const updatedRequest = new Request(request, {
    headers: headers
  });

  return context.next(updatedRequest);
}
