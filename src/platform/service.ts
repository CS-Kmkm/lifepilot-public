import { ApplicationService } from "@/modules/application";
import { getStore } from "./database/store";
import { authConfig } from "./auth/session";
export function getService() {return new ApplicationService(getStore(),{credentialSecret:authConfig().secret});}
