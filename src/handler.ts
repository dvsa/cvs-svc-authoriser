import { authorizer } from "./functions/authorizer";
import { warmKeys } from "./services/azure";

// Download the signing keys while the container starts. If this fails, the first request tries again
await warmKeys(process.env.AZURE_TENANT_ID).catch(() => undefined);

export { authorizer as handler };
