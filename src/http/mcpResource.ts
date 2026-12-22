// The API's second name as a protected resource: API_RESOURCE followed by /mcp,
// the address of the OllieFMS MCP server on the same origin
// (docs/operations/agents.md). An MCP client asks for a token for the address
// its user typed, path included, and the MCP server hands that token to /v1 as
// it is. Both names mean this API: the built-in authorization server reads
// this one as API_RESOURCE (RFC 8707 §2 lets it map a resource to a more
// general identifier), so its tokens' aud names API_RESOURCE and never this; an external
// issuer may put either in aud (src/config.ts).
export const MCP_PATH = "/mcp";

// apiResource is API_RESOURCE, an origin with no trailing slash.
export const mcpResource = (apiResource: string) => `${apiResource}${MCP_PATH}`;

// The resource parameters of an OAuth request, with the second name read as
// the first, each once.
export const canonicalResources = (resources: readonly string[], apiResource: string): string[] => [
  ...new Set(resources.map((name) => (name === mcpResource(apiResource) ? apiResource : name))),
];
