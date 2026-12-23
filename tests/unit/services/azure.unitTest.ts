import { KeyFetchError } from "../../../src/models/KeyFetchError";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const key = (kid: string) => ({ kid, kty: "RSA", use: "sig", x5t: "thumbprint", n: "rsa-n", e: "rsa-e", x5c: [`cert-${kid}`] });
const certificate = (kid: string) => `-----BEGIN CERTIFICATE-----\ncert-${kid}\n-----END CERTIFICATE-----`;
const respondWith =
  (...kids: string[]) =>
  async () =>
    new Response(JSON.stringify({ keys: kids.map(key) }));

describe("azure signing keys", () => {
  let azure: typeof import("../../../src/services/azure");
  let fetchMock: jest.SpyInstance;

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    jest.resetModules(); // each test starts with an empty cache, like a new container
    azure = await import("../../../src/services/azure");
    fetchMock = jest.spyOn(global, "fetch").mockImplementation(respondWith("current"));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.KEY_FETCH_TIMEOUT_MS;
  });

  // KeyFetchError is loaded again by resetModules, so compare by name
  const expectKeyFetchError = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ name: KeyFetchError.name });
  const expectUnknownKey = async (promise: Promise<unknown>) => {
    const error = (await promise.catch((e) => e)) as Error;
    expect(error.message).toContain("no public key");
    expect(error.name).toBe("Error");
  };

  describe("getCertificateChain()", () => {
    it("should return an x5c given an existing key ID", async () => {
      await expect(azure.getCertificateChain("tenantId", "current")).resolves.toEqual(certificate("current"));
    });

    it("should download once, and then use the cache", async () => {
      await azure.getCertificateChain("tenantId", "current");
      jest.advanceTimersByTime(23 * HOUR);
      await azure.getCertificateChain("tenantId", "current");

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should share one download between parallel callers", async () => {
      await Promise.all([1, 2, 3].map(() => azure.getCertificateChain("tenantId", "current")));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should keep the keys of each tenant apart", async () => {
      await azure.getCertificateChain("tenantA", "current");
      fetchMock.mockImplementation(respondWith("other"));

      await expectUnknownKey(azure.getCertificateChain("tenantB", "current"));
    });

    it("should skip keys that have no certificate", async () => {
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ keys: [{ kid: "bare" }, key("current")] })));

      await expect(azure.getCertificateChain("tenantId", "current")).resolves.toEqual(certificate("current"));
      await expectUnknownKey(azure.getCertificateChain("tenantId", "bare"));
    });
  });

  describe("key rotation", () => {
    it("should accept a new key on a warm container after one refresh", async () => {
      await azure.getCertificateChain("tenantId", "current");
      fetchMock.mockImplementation(respondWith("current", "new"));
      jest.advanceTimersByTime(MINUTE);

      await expect(azure.getCertificateChain("tenantId", "new")).resolves.toEqual(certificate("new"));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("should reject a withdrawn key after 24 hours", async () => {
      await azure.getCertificateChain("tenantId", "current");
      fetchMock.mockImplementation(respondWith("new"));
      jest.advanceTimersByTime(24 * HOUR);

      await expectUnknownKey(azure.getCertificateChain("tenantId", "current"));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("should not fall back to old keys when the daily refresh fails", async () => {
      await azure.getCertificateChain("tenantId", "current");
      fetchMock.mockRejectedValue(new Error("network down"));
      jest.advanceTimersByTime(24 * HOUR);

      await expectKeyFetchError(azure.getCertificateChain("tenantId", "current"));
    });
  });

  describe("refresh cooldown", () => {
    it("should download at most once a minute for unknown key IDs", async () => {
      await azure.getCertificateChain("tenantId", "current");
      jest.advanceTimersByTime(MINUTE);

      for (let i = 0; i < 50; i++) {
        await expectUnknownKey(azure.getCertificateChain("tenantId", `random-${i}`));
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(MINUTE);
      await expectUnknownKey(azure.getCertificateChain("tenantId", "random"));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("should not download twice for an unknown key ID on a cold container", async () => {
      await expectUnknownKey(azure.getCertificateChain("tenantId", "random"));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should start after a failed download too, and still accept known keys", async () => {
      await azure.getCertificateChain("tenantId", "current");
      fetchMock.mockRejectedValue(new Error("network down"));
      jest.advanceTimersByTime(MINUTE);

      await expectKeyFetchError(azure.getCertificateChain("tenantId", "new"));
      await expectKeyFetchError(azure.getCertificateChain("tenantId", "new"));
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(azure.getCertificateChain("tenantId", "current")).resolves.toEqual(certificate("current"));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("failed downloads", () => {
    it.each([
      ["a 500 response", async () => new Response(JSON.stringify({ keys: [key("current")] }), { status: 500 })],
      ["a body that is not JSON", async () => new Response("<html></html>")],
      ["a null body", async () => new Response("null")],
      ["a body with no list of keys", async () => new Response(JSON.stringify({ error: "oops" }))],
      ["a list with no usable keys", async () => new Response(JSON.stringify({ keys: [] }))],
    ])("should reject with KeyFetchError on %s", async (_, response) => {
      fetchMock.mockImplementation(response);

      await expectKeyFetchError(azure.getCertificateChain("tenantId", "current"));
    });

    it.each([
      ["1500 by default", undefined, 1500],
      ["the configured value", "200", 200],
      ["1500 if the configured value is invalid", "abc", 1500],
    ])("should time out after %s", async (_, configured, expected) => {
      if (configured) {
        process.env.KEY_FETCH_TIMEOUT_MS = configured;
      }
      const timeout = jest.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
      fetchMock.mockImplementation(async (_url, init) => init.signal.throwIfAborted());

      await expectKeyFetchError(azure.getCertificateChain("tenantId", "current"));
      expect(timeout).toHaveBeenCalledWith(expected);
    });
  });

  describe("warmKeys()", () => {
    it("should save the first request a download", async () => {
      await azure.warmKeys("tenantId");
      await azure.getCertificateChain("tenantId", "current");

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should let the first request try again straight after a failure", async () => {
      fetchMock.mockRejectedValueOnce(new Error("network down"));

      await expectKeyFetchError(azure.warmKeys("tenantId"));
      await expect(azure.getCertificateChain("tenantId", "current")).resolves.toEqual(certificate("current"));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("should do nothing without a tenant ID", async () => {
      await azure.warmKeys(undefined);

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
