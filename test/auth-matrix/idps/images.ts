// Every image the multi-IdP matrix runs, pinned by tag and digest so that a
// retagged image cannot change what a run tests. Nothing else names one.
export const IMAGES = {
  hydra: "oryd/hydra:v26.2.0@sha256:ff67c7fb5f95074fa53374d41151713554960504b340cd3f95b09e65deaea2a9",
  keycloak:
    "quay.io/keycloak/keycloak:26.8.2@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3",
  dex: "ghcr.io/dexidp/dex:v2.45.1@sha256:8499afd690c437f52301efd2b05b2455da5bd2dfc20332cd697dc9937f808462",
  authentik:
    "ghcr.io/goauthentik/server:2026.2.1@sha256:46a71d75dfd3eec9bd0fb42e5e13a245394e1be2d0828eebfbb2662421e66a35",
  // Authentik's database: the image the test database already uses.
  postgres: "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
} as const;

export const MATRIX_IDPS = ["hydra", "keycloak", "dex", "authentik"] as const;
export type MatrixIdp = (typeof MATRIX_IDPS)[number];

// The images each IdP's job needs.
export const IMAGES_FOR: Record<MatrixIdp, string[]> = {
  hydra: [IMAGES.hydra],
  keycloak: [IMAGES.keycloak],
  dex: [IMAGES.dex],
  authentik: [IMAGES.authentik, IMAGES.postgres],
};
