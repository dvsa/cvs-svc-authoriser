import { APIGatewayTokenAuthorizerEvent, Context } from "aws-lambda";
import { generateKeyPairSync } from "node:crypto";
import { sign, SignOptions } from "jsonwebtoken";
import { authorizer } from "../../../src/functions/authorizer";
import { JWT_MESSAGE } from "../../../src/models/enums";
import { KeyFetchError } from "../../../src/models/KeyFetchError";
import * as azure from "../../../src/services/azure";

const TENANT = "tenant";
const CLIENT = "client";
const METHOD_ARN = "arn:aws:execute-api:eu-west-1:*:*/*/*/*";

const newKeys = () => generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const trusted = newKeys();
const untrusted = newKeys();

const claims = { sub: "subject", roles: ["TechRecord.View"] };
const validOptions: SignOptions = { algorithm: "RS256", keyid: "kid", audience: CLIENT, issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`, expiresIn: "1h" };

/** Uses real tokens and real signature checks, and only replaces the source of the signing key */
describe("authorizer() with signed tokens", () => {
  const originalEnv = process.env;
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...originalEnv, AZURE_TENANT_ID: TENANT, AZURE_CLIENT_ID: CLIENT };
    jest.spyOn(azure, "getCertificateChain").mockResolvedValue(trusted.publicKey);
    consoleError = jest.spyOn(console, "error").mockImplementation();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  const authorise = (token: string) => {
    const event: APIGatewayTokenAuthorizerEvent = { type: "TOKEN", authorizationToken: `Bearer ${token}`, methodArn: METHOD_ARN };
    return authorizer(event, {} as Context);
  };

  const expectDeny = async (token: string) => {
    const policy = await authorise(token);
    expect(policy.principalId).toBe("Unauthorised");
    expect(policy.policyDocument.Statement.map((s) => s.Effect)).toEqual(["Deny"]);
  };

  it("should allow a valid token", async () => {
    const policy = await authorise(sign(claims, trusted.privateKey, validOptions));

    expect(policy.principalId).toBe("subject");
    expect(new Set(policy.policyDocument.Statement.map((s) => s.Effect))).toEqual(new Set(["Allow"]));
  });

  it("should deny an expired token", () => expectDeny(sign(claims, trusted.privateKey, { ...validOptions, expiresIn: -10 })));

  it("should deny a token signed with another key", () => expectDeny(sign(claims, untrusted.privateKey, validOptions)));

  it("should deny an unsigned token", () => expectDeny(sign(claims, "", { ...validOptions, algorithm: "none" })));

  it("should deny the wrong audience", () => expectDeny(sign(claims, trusted.privateKey, { ...validOptions, audience: "other" })));

  it("should deny the wrong issuer", () => expectDeny(sign(claims, trusted.privateKey, { ...validOptions, issuer: "https://example.com" })));

  it("should deny a malformed token", () => expectDeny("not-a-jwt"));

  it("should deny a token with no expiry", async () => {
    const { expiresIn, ...withoutExpiry } = validOptions;

    await expectDeny(sign(claims, trusted.privateKey, withoutExpiry));
    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ error: { name: "Error", message: JWT_MESSAGE.NO_EXPIRY } }));
  });

  it("should deny a token with no roles", async () => {
    await expectDeny(sign({ sub: "subject" }, trusted.privateKey, validOptions));
    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: JWT_MESSAGE.NO_ROLES }));
  });

  it("should deny an unknown key", async () => {
    (azure.getCertificateChain as jest.Mock).mockRejectedValue(new Error("no public key with ID 'kid'"));

    await expectDeny(sign(claims, trusted.privateKey, validOptions));
  });

  it("should include the request url and time in failure logs", async () => {
    await expectDeny("not-a-jwt");

    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ requestUrl: METHOD_ARN, timeOfRequest: expect.any(String), statusCode: 401 }));
  });

  describe("when the fault is ours", () => {
    it("should reject, and not return a policy, when the keys cannot be downloaded", async () => {
      (azure.getCertificateChain as jest.Mock).mockRejectedValue(new KeyFetchError("download failed"));

      await expect(authorise(sign(claims, trusted.privateKey, validOptions))).rejects.toThrow(KeyFetchError);
      expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ requestUrl: METHOD_ARN, statusCode: 500 }));
    });

    it.each(["AZURE_TENANT_ID", "AZURE_CLIENT_ID"])("should reject when %s is not set", async (name) => {
      delete process.env[name];

      await expect(authorise(sign(claims, trusted.privateKey, validOptions))).rejects.toThrow(JWT_MESSAGE.INVALID_ID_SETUP);
    });
  });
});
