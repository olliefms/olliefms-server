// The WWW-Authenticate value of a bearer refusal (RFC 6750 §3), with the
// protected-resource metadata parameter of RFC 9728 §5.1. Every value given
// here is a fixed string, a catalog scope name with the configured prefix, or
// built from the configured API_RESOURCE: never anything from the request.

export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

// resource is API_RESOURCE, an origin with no trailing slash.
export const resourceMetadataUrl = (resource: string) => `${resource}${RESOURCE_METADATA_PATH}`;

// Printable ASCII without the quote and the backslash, which is all RFC 6750
// allows in error, error_description and scope. Anything else is dropped, so no
// value can end its quotes or the header line.
const NOT_ALLOWED = /[^\x20-\x21\x23-\x5b\x5d-\x7e]/g;

// A parameter whose value is undefined is left out.
export function bearerChallenge(params: ReadonlyArray<readonly [string, string | undefined]>): string {
  const quoted = params.flatMap(([name, value]) =>
    value === undefined ? [] : [`${name}="${value.replace(NOT_ALLOWED, "")}"`],
  );
  return quoted.length === 0 ? "Bearer" : `Bearer ${quoted.join(", ")}`;
}
