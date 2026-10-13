import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    return success(await (await getLp2Runtime()).service.summary(owner));
  } catch (error) { return failure(error); }
}
