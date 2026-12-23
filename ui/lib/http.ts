import type { RestTransport } from "./types";

function entries(t: RestTransport) {
  return (
    t.recordsPath ??
    (t.pagination === "cursor" || t.pagination === "link" || t.countPath || t.totalPath ? "$.data" : undefined)
  );
}

export function connector(t: RestTransport, path: string, name: string) {
  const size = t.pageSize ?? 100;
  const limit = { limit: size, limitParameter: t.sizeParameter ?? "limit" };
  const pagination =
    t.pagination === "page"
      ? {
          type: "PAGE_NUMBER",
          pageParameter: t.parameter ?? "page",
          pageSizeParameter: t.sizeParameter ?? "size",
          pageSize: size,
          startPage: t.startPage ?? 0,
        }
      : t.pagination === "offset"
        ? { type: "LIMIT_OFFSET", ...limit, offsetParameter: t.parameter ?? "offset", countPath: t.countPath }
        : t.pagination === "cursor"
          ? {
              type: "CURSOR",
              ...limit,
              cursorParameter: t.parameter ?? "cursor",
              cursorIn: t.cursorHeader ? "HEADER" : "QUERY",
              cursorPath: t.nextPath ?? "$.next_cursor",
            }
          : t.pagination === "link"
            ? { type: "NEXT_LINK", nextLinkPath: t.nextPath ?? "$.links.next" }
            : undefined;
  const baseUrl = "https://generator.example.org";
  const auth =
    t.auth === "basic"
      ? { type: "BASIC", username: t.username, password: "<Passwort>" }
      : t.auth === "bearer"
        ? { type: "BEARER_TOKEN", token: "<Token>" }
        : t.auth === "oauth2"
          ? {
              type: "OAUTH2",
              clientId: t.username,
              clientSecret: "<Client Secret>",
              scope: t.scope,
              tokenUrl: baseUrl + path + "/token",
            }
          : t.auth === "mtls"
            ? { type: "CLIENT_CERTIFICATE", certificate: "<PEM>", privateKey: "<PEM>" }
            : t.auth === "query" || t.auth === "header"
              ? {
                  type: "API_TOKEN",
                  name: t.header ?? (t.auth === "query" ? "api_key" : "X-Api-Key"),
                  in: t.auth.toUpperCase(),
                  value: "<Token>",
                }
              : { type: "NONE" };
  const pairs = (map?: Record<string, string>) => Object.entries(map ?? {}).map(([name, value]) => ({ name, value }));
  return {
    connectorType: "HTTP",
    baseUrl,
    authentication: auth,
    apiCalls: [
      {
        name,
        path,
        method: t.method ?? "GET",
        entriesPath: entries(t),
        pagination,
        body: t.body,
        headers: pairs({ ...t.headers, ...(t.body ? { "Content-Type": "application/json" } : {}) }),
        queryParameters: pairs(t.query),
      },
    ],
  };
}
