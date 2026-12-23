import { decode, Jwt, JwtPayload, verify } from "jsonwebtoken";
import { JWT_MESSAGE } from "../models/enums";
import { ILogEvent } from "../models/ILogEvent";
import { checkSignature } from "./signature-check";

interface CVSJWTPayload extends JwtPayload {
  unique_name: string;
  preferred_username: string;
}

export const getValidJwt = async (authorizationToken: string, logEvent: ILogEvent, tenantId: string, clientId: string): Promise<Jwt> => {
  checkFormat(authorizationToken);

  authorizationToken = authorizationToken.substring(7); // remove 'Bearer '

  const decoded: Jwt | null = decode(authorizationToken, { complete: true });

  if (!decoded) {
    throw new Error(JWT_MESSAGE.DECODE_FAILED);
  }

  const payload = decoded.payload as CVSJWTPayload;

  logEvent.email = payload?.preferred_username || payload?.unique_name;
  logEvent.roles = payload?.roles;

  // The signature check only rejects an expiry in the past, and accepts a token with no expiry
  if (typeof payload?.exp !== "number") {
    throw new Error(JWT_MESSAGE.NO_EXPIRY);
  }

  logEvent.tokenExpiry = new Date(payload.exp * 1000).toISOString();

  await checkSignature(authorizationToken, decoded, tenantId, clientId);

  return decoded;
};

const checkFormat = (authorizationToken: string) => {
  if (!authorizationToken) {
    throw new Error(JWT_MESSAGE.NO_AUTH_HEADER);
  }

  const [bearerPrefix, token] = authorizationToken.split(" ");

  if ("Bearer" !== bearerPrefix) {
    throw new Error(JWT_MESSAGE.NO_BEARER_PREFIX);
  }

  if (!token || !token.trim()) {
    throw new Error(JWT_MESSAGE.BLANK_TOKEN);
  }
};
