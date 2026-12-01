// How the server treats a verified token whose (issuer, sub) has no principal.
// off: only pre-registered principals. link-verified-email: link an existing
// principal by verified email on both sides, else create. create: any token
// with at least one catalog scope creates one.
export const PROVISIONING_MODES = ["off", "link-verified-email", "create"] as const;
export type ProvisioningMode = (typeof PROVISIONING_MODES)[number];

// auto: the provider's userinfo endpoint is called only when provisioning needs
// it (profile data, never permissions). off: never.
export type UserinfoMode = "auto" | "off";

export type ProvisioningConfig = {
  mode: ProvisioningMode;
  // Honoured only while no user or service principal exists. Compared with sub exactly.
  bootstrapSubject: string | null;
  userinfo: UserinfoMode;
};
