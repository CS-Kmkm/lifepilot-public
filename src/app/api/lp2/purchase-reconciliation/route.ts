import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
export async function POST(request: Request) { try { assertSameOrigin(request); const owner=await requireOwner(request); const {purchaseReconciliation}=await getLp2Runtime(); return success(await purchaseReconciliation.preview(owner,await bodyJson(request))); } catch(error) { return failure(error); } }
export async function PATCH(request: Request) { try { assertSameOrigin(request); const owner=await requireOwner(request); const {purchaseReconciliation}=await getLp2Runtime(); return success(await purchaseReconciliation.reconcile(owner,await bodyJson(request))); } catch(error) { return failure(error); } }
