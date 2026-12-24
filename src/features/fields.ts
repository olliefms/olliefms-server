import { z } from "@hono/zod-openapi";
import { FEATURE_NAMES, FEATURES, type Feature } from "./catalog.js";

// {"ifta": false, "tracking": true}: the features named, and only those.
export const FeaturesIn = z
  .object(
    Object.fromEntries(
      FEATURE_NAMES.map((name) => [
        name,
        z
          .boolean()
          .optional()
          .openapi({ description: `${FEATURES[name].summary}. false switches it off` }),
      ]),
    ) as Record<Feature, z.ZodOptional<z.ZodBoolean>>,
  )
  .strict()
  .openapi("FeaturesPatch");
