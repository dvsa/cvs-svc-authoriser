import { APIGatewayTokenAuthorizerEvent, Context } from "aws-lambda";
import { APIGatewayAuthorizerResult } from "aws-lambda/trigger/api-gateway-authorizer";
import { authorizer } from "../../../src/functions/authorizer";
import { coreFunctionalConfig } from "../../../src/functions/functionalConfig";
import { getValidJwt } from "../../../src/services/tokens";
import jwtJson from "../../resources/jwt.json";

jest.mock("../../../src/services/tokens");

const event: APIGatewayTokenAuthorizerEvent = {
  type: "TOKEN",
  authorizationToken: "Bearer myBearerToken",
  methodArn: "arn:aws:execute-api:eu-west-1:*:*/*/*/*",
};

const arn = (verb: string, path: string) => `arn:aws:execute-api:eu-west-1:*:*/*/${verb}/${path}`;

const resourcesFor = async (roles: string[]): Promise<string[]> => {
  const jwt = JSON.parse(JSON.stringify(jwtJson));
  jwt.payload.roles = roles;
  jest.mocked(getValidJwt).mockResolvedValue(jwt);

  const result: APIGatewayAuthorizerResult = await authorizer(event, {} as Context);

  expect(result.principalId).toEqual(jwtJson.payload.sub);
  return result.policyDocument.Statement.map((statement) => {
    expect(statement.Effect).toEqual("Allow");
    return (statement as { Resource: string }).Resource;
  });
};

describe("PracticeMode role", () => {
  beforeEach(() => {
    process.env = { AZURE_TENANT_ID: "tenant", AZURE_CLIENT_ID: "client" };
  });

  const referenceDataPaths = ["defects", "defects/*", "test-types", "test-types/*", "test-stations", "test-stations/*", "reference/*"];

  it("should only allow read access to reference data plus the core paths", async () => {
    const resources = await resourcesFor(["PracticeMode"]);

    expect(resources).toHaveLength(referenceDataPaths.length * 2 + coreFunctionalConfig.length * 2);
    for (const path of referenceDataPaths) {
      expect(resources).toContain(arn("GET", path));
      expect(resources).toContain(arn("OPTIONS", path));
    }
    for (const { verbs, path } of coreFunctionalConfig) {
      for (const verb of verbs) {
        expect(resources).toContain(arn(verb, path));
      }
    }
  });

  it.each([
    ["GET", "vehicles/*"],
    ["GET", "test-results/*"],
    ["POST", "test-results"],
    ["POST", "activities"],
    ["GET", "activities/*"],
    ["PUT", "reference/*"],
    ["POST", "defects"],
    ["GET", "*"],
  ])("should not allow %s %s", async (verb, path) => {
    const resources = await resourcesFor(["PracticeMode"]);

    expect(resources).not.toContain(arn(verb, path));
  });

  it("should keep full access when the user also has a tester role", async () => {
    const resources = await resourcesFor(["CVSFullAccess", "PracticeMode"]);

    expect(resources).toEqual([arn("*", "*")]);
  });
});
