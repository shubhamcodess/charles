import { apiRoutes, openApiDocument, type HttpApiDeps } from "@kg/http-api";

/**
 * The OpenAPI document as the server would serve it. Building the route table reads no dependency,
 * so empty ones are enough; the version is fixed so the file only changes when a route does.
 */
export function currentOpenApi(): unknown {
  return openApiDocument(apiRoutes({} as HttpApiDeps), "0.1.0");
}
