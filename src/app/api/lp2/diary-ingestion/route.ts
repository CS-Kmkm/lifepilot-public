import { z } from "zod";
import { failure, requireOwner, success, bodyJson } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { parse, uuid } from "@/lp2/kernel";
import { createLocalDiaryExtractionModel } from "@/lp2/diary-local-model";
import type { DiaryExtractionModel } from "@/lp2/diary-extraction";
import type { DiaryJob } from "@/contracts/lp2-diary-ingestion";

/** #230 C06: the diary capture read (permission, stored diaries and, for one diary, its jobs, provenance and source items) and the job runner. */
const snippetCodePoints = 60;
const runInput = z.strictObject({ job_id: uuid });
/** No external model is configured: an external_ai job fails as retryable, recording nothing. */
const unconfiguredExternalModel: DiaryExtractionModel = {
  model: "external-unconfigured", model_version: "external-unconfigured/v0",
  async complete() { throw Object.assign(new Error("external diary extraction model is not configured"), { kind: "unavailable" }); },
};

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), runtime = await getLp2Runtime(), params = new URL(request.url).searchParams;
    const [permission, listed] = await Promise.all([runtime.diaryIngestion.getPermission(owner), runtime.diaryIngestion.listSources(owner)]);
    // The list holds no text; each diary's snippet is read from its current revision.
    const sources = await Promise.all(listed.map(async s => ({ ...s, snippet: Array.from((await runtime.diaryIngestion.getSource(owner, s.id)).raw_text).slice(0, snippetCodePoints).join("") })));
    if (!params.has("source_id")) return success({ permission, sources });
    const sourceId = parse(uuid, params.get("source_id")), jobId = params.has("job_id") ? parse(uuid, params.get("job_id")) : null;
    const [selected_source, provenance] = await Promise.all([runtime.diaryIngestion.getSource(owner, sourceId), runtime.diaryIngestion.listProvenanceForSource(owner, sourceId)]);
    // Jobs that received items for this diary, plus the one asked for; newest finished first.
    const jobIds = [...new Set([...provenance.map(p => p.job_id), ...(jobId ? [jobId] : [])])];
    const jobs = (await Promise.all(jobIds.map(id => runtime.diaryIngestion.getJob(owner, id)))).filter(j => j.source_id === sourceId)
      .sort((a: DiaryJob, b: DiaryJob) => (b.finished_at ?? "￿").localeCompare(a.finished_at ?? "￿"));
    const items = await Promise.all([...new Set(provenance.map(p => p.source_item_id))].map(id => runtime.ingestion.get(owner, id)));
    return success({ permission, sources, selected_source, jobs, provenance, items });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request), runtime = await getLp2Runtime(), { job_id } = parse(runInput, await bodyJson(request));
    const job = await runtime.diaryIngestion.getJob(owner, job_id);
    const model = job.destination === "local_only" ? createLocalDiaryExtractionModel() : unconfiguredExternalModel;
    return success(await runtime.diaryIngestion.runExtractionJob(owner, job_id, model));
  } catch (error) { return failure(error); }
}
