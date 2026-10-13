import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { exportLp2 } from "@/lp2/recovery";
import { DomainError } from "@/contracts/domain";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const bundle = await exportLp2((await getLp2Runtime()).store, owner);
    if (Buffer.byteLength(JSON.stringify({bundle,confirmed_source_owner:owner}), 'utf8') > 8 * 1024 * 1024) {
      throw new DomainError('LP2_EXPORT_TOO_LARGE', 'このAPIで復元できる出力サイズを超えています。大容量の出力・復元経路が必要です。', 413);
    }
    return success(bundle);
  } catch (error) { return failure(error); }
}
