import { featureAsked, featureOfPath } from "../features/catalog.js";

// `x-feature` on each operation of a feature a company can switch off, so that
// a client or an agent can leave out what GET /v1/me says is off. Returns a new
// document.

const METHODS = new Set(["get", "put", "post", "delete", "patch"]);

export const FEATURE_NOTE =
  "`x-feature` on an operation names the feature it belongs to. A company can switch features off " +
  "(`/v1/settings/features`); `features` in `GET /v1/me` lists those that are on. While one is off its " +
  "writes answer 403 `feature-off`, but for those with `x-taken-while-off`, which take something back, and its " +
  "reads still answer.";

export function annotateFeatures<D extends { info: { description?: string }; paths?: object }>(
  document: D,
): D {
  const paths = Object.fromEntries(
    Object.entries((document.paths ?? {}) as Record<string, object>).map(([path, item]) => {
      const feature = featureOfPath(path);
      if (!feature) return [path, item];
      return [
        path,
        Object.fromEntries(
          Object.entries(item).map(([key, value]) => [
            key,
            METHODS.has(key)
              ? {
                  ...(value as object),
                  "x-feature": feature,
                  ...(key !== "get" && !featureAsked(key.toUpperCase(), path)
                    ? { "x-taken-while-off": true }
                    : {}),
                }
              : value,
          ]),
        ),
      ];
    }),
  );
  const { description } = document.info;
  return {
    ...document,
    info: { ...document.info, description: description ? `${description}\n\n${FEATURE_NOTE}` : FEATURE_NOTE },
    paths,
  };
}
