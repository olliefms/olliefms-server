import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BlobStore, s3BlobStore, sha256Of } from "../../src/documents/blobStore.js";

// The S3 store against Adobe's S3Mock (the requests a deployer's bucket sees
// with DOCUMENT_STORE=s3 and path-style addressing). S3Mock does not check
// signatures, so signing is checked against a real bucket by hand (the
// operations guide says how).

let minio: StartedTestContainer;
let store: BlobStore;
const KEY = "olliefms-test";
const SECRET = "olliefms-test-secret";

beforeAll(async () => {
  minio = await new GenericContainer("adobe/s3mock:3.12.0")
    .withEnvironment({ COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS: "docs", initialBuckets: "docs" })
    .withExposedPorts(9090)
    .withWaitStrategy(Wait.forHttp("/favicon.ico", 9090).forStatusCodeMatching(() => true))
    .start();
  store = s3BlobStore({
    endpoint: `http://${minio.getHost()}:${minio.getMappedPort(9090)}`,
    bucket: "docs",
    region: "us-east-1",
    accessKeyId: { value: KEY },
    secretAccessKey: { value: SECRET },
    forcePathStyle: true,
  });
}, 120_000);
afterAll(async () => {
  await minio?.stop();
});

describe("S3 blob store", () => {
  it("puts, checks, gets and deletes by SHA-256, and answers null for a missing key", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7 s3 test");
    const sha = sha256Of(bytes);
    expect(await store.get(sha)).toBeNull();
    expect(await store.has(sha)).toBe(false);
    await store.put(sha, bytes);
    await store.put(sha, bytes);
    expect(await store.has(sha)).toBe(true);
    expect(await store.get(sha)).toEqual(bytes);
    const listed: string[] = [];
    for await (const item of store.list()) {
      listed.push(item.sha256);
      expect(item.modifiedAt.getTime()).toBeGreaterThan(Date.now() - 3600_000);
    }
    expect(listed).toContain(sha);
    await store.delete(sha);
    expect(await store.get(sha)).toBeNull();
    await store.delete(sha);
  });

  it("answers an error status as a failure", async () => {
    const missingBucket = s3BlobStore({
      endpoint: `http://${minio.getHost()}:${minio.getMappedPort(9090)}`,
      bucket: "no-such-bucket",
      region: "us-east-1",
      accessKeyId: { value: KEY },
      secretAccessKey: { value: SECRET },
      forcePathStyle: true,
    });
    await expect(missingBucket.put("a".repeat(64), new Uint8Array([1]))).rejects.toThrow(
      /S3 PUT answered 404/,
    );
  });
});
