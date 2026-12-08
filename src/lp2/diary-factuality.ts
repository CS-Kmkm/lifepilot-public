import type { DiaryExtraction } from "../contracts/lp2-diary-extraction";
import type { DiaryResolution } from "./diary-resolution";

/**
 * #230 C04: which events of a resolved diary extraction (C03) may be recorded by C05, and which deterministic evidence
 * checks ask for confirmation. Pure and synchronous: never mutates the resolution and never changes a factuality,
 * actor or qualifier the model gave; a doubtful event only gains a warning and `needs_confirmation`.
 */
export const diaryFactualityVersion = "lifepilot.diary-factuality/v1";

type Event = DiaryExtraction["output"]["events"][number];

export type FactualityExclusionReason =
  | "planned" | "not_occurred" | "uncertain" | "non_author_actor" | "conditional" | "reported" | "superseded" | "unsupported";
export type FactualityWarningCode =
  | "negation_cue_in_occurred" | "missing_negation_cue_in_not_occurred" | "inferred_attribute_present" | "unresolved_confirmation_needed";

export interface DiaryEventEligibility {
  event_id: string;
  classification: Event["classification"];
  /** True if and only if `exclusion_reasons` is empty. Warnings never change it. */
  recordable: boolean;
  exclusion_reasons: FactualityExclusionReason[];
  warnings: { code: FactualityWarningCode; detail: string }[];
  needs_confirmation: boolean;
  /** For a corrected event, the events its `corrects` relations replace. */
  replaces_event_ids: string[];
}

export interface DiaryFactualityAssessment {
  schema: typeof diaryFactualityVersion;
  events: DiaryEventEligibility[];
  recordable_ids: string[];
  excluded_ids: string[];
}

/** Wording that says a written action did not happen, which an `occurred` event should not rest on. */
export const strongNegationCues = [
  "しなかった", "行かなかった", "買わなかった", "食べなかった", "やめた", "中止", "キャンセル", "できなかった", "やめておいた", "見送った",
] as const;
/** Wording of which a `not_occurred` event should rest on at least one. */
export const negationCues = [
  "ない", "なかっ", "ず", "やめ", "中止", "キャンセル", "見送", "控え", "せず", "なし", "不参加", "欠席", "飛ばし",
] as const;
const excludedQualifiers = ["conditional", "reported", "superseded"] as const;

function exclusionReasons(event: Event): FactualityExclusionReason[] {
  const reasons: FactualityExclusionReason[] = [];
  if (event.classification.type === "unsupported") reasons.push("unsupported");
  if (event.factuality !== "occurred") reasons.push(event.factuality);
  if (event.actor !== "author") reasons.push("non_author_actor");
  for (const qualifier of excludedQualifiers) if (event.qualifiers.includes(qualifier)) reasons.push(qualifier);
  return reasons;
}

/** Assesses every event of the resolution, in extraction order. */
export function assessDiaryFactuality(resolution: DiaryResolution): DiaryFactualityAssessment {
  const byId = new Map(resolution.events.map(item => [item.event_id, item]));
  const events = resolution.extraction.output.events.map((event): DiaryEventEligibility => {
    const resolved = byId.get(event.id);
    if (!resolved) throw new Error(`Missing event resolution for ${event.id}`);
    const reasons = exclusionReasons(event);
    const warnings: DiaryEventEligibility["warnings"] = [];
    const quotes = event.evidence.map(span => span.quote);
    if (event.factuality === "occurred") {
      const cues = strongNegationCues.filter(cue => quotes.some(quote => quote.includes(cue)));
      if (cues.length) warnings.push({ code: "negation_cue_in_occurred", detail: `occurred, but the evidence says ${cues.join(", ")}` });
    } else if (event.factuality === "not_occurred" && !negationCues.some(cue => quotes.some(quote => quote.includes(cue)))) {
      warnings.push({ code: "missing_negation_cue_in_not_occurred", detail: "not_occurred, but no evidence quote negates the action" });
    }
    // A value the model inferred rather than read; withheld values are not used, so they do not count.
    const inferred = resolved.attributes.filter(item => item.original.certainty === "inferred" && item.status !== "withheld_derived").map(item => item.name);
    if (inferred.length) warnings.push({ code: "inferred_attribute_present", detail: `inferred: ${inferred.join(", ")}` });
    if (resolved.needs_confirmation) warnings.push({ code: "unresolved_confirmation_needed", detail: "a resolved value or check needs confirmation" });
    return {
      event_id: event.id,
      classification: { ...event.classification },
      recordable: reasons.length === 0,
      exclusion_reasons: reasons,
      warnings,
      needs_confirmation: warnings.length > 0,
      replaces_event_ids: event.qualifiers.includes("corrected")
        ? [...new Set(event.relations.filter(relation => relation.type === "corrects").map(relation => relation.target_id))]
        : [],
    };
  });
  return {
    schema: diaryFactualityVersion,
    events,
    recordable_ids: events.filter(item => item.recordable).map(item => item.event_id),
    excluded_ids: events.filter(item => !item.recordable).map(item => item.event_id),
  };
}
