// The signatures a new passkey may use, as COSE algorithm ids, best first: the
// authenticator makes the first one it can. Passkeys made before keep the one
// they have, whatever is listed here.
const ML_DSA_65 = -49;
const ML_DSA_44 = -48;
const ES384 = -35;
const ES512 = -36;
const ES256 = -7;
const RS256 = -257;

// Post-quantum signatures, where this Node can verify them (24.7 on). Offering
// one it can't would enrol passkeys that never sign in.
const canVerify = (name: string): boolean => {
  const { supports } = SubtleCrypto as { supports?: (operation: string, algorithm: string) => boolean };
  return supports?.call(SubtleCrypto, "verify", name) === true;
};

export const passkeyAlgorithms = (): number[] => [
  ...(canVerify("ML-DSA-65") ? [ML_DSA_65] : []),
  ...(canVerify("ML-DSA-44") ? [ML_DSA_44] : []),
  ES384,
  ES512,
  // What most password managers and security keys can do today.
  ES256,
  RS256,
];
