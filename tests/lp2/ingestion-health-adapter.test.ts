import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { HealthExportError, healthExportDate, healthRows, openHealthExport, scanHealthExport, type HealthDataType } from "../../src/features/lp2/ingestion/apple-health";

/** #200: a synthetic Apple Health export in the assumed shape (no real data). */
const record = (type: string, source: string, start: string, end: string, value: string, unit = "", meta = "") =>
  `<Record type="${type}" sourceName="${source}" sourceVersion="1" ${unit ? `unit="${unit}" ` : ""}creationDate="${end}" startDate="${start}" endDate="${end}" value="${value}"${meta ? `>${meta}</Record>` : "/>"}`;
const sleep = (source: string, start: string, end: string, stage: string) => record("HKCategoryTypeIdentifierSleepAnalysis", source, start, end, `HKCategoryValueSleepAnalysis${stage}`);
const steps = (source: string, start: string, end: string, value: number) => record("HKQuantityTypeIdentifierStepCount", source, start, end, String(value), "count");
const tz = (zone: string) => `<MetadataEntry key="HKTimeZone" value="${zone}"/>`;
const xml = (...body: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE HealthData [
<!-- HealthKit Export Version: synthetic; a comment with a > and someone's apostrophe -->
<!ELEMENT HealthData (ExportDate,Me,(Record|Workout)*)>
<!ATTLIST Record type CDATA #REQUIRED>
]>
<HealthData locale="ja_JP">
 <ExportDate value="2026-10-23 08:00:00 +0900"/>
 <Me HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexNotSet"/>
 ${record("HKQuantityTypeIdentifierHeartRate", "合成のWatch", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "62", "count/min", `<MetadataEntry key="HKMetadataKeyHeartRateMotionContext" value="1"/>`)}
 ${body.join("\n ")}
</HealthData>`;
const zip = (name: string, text: string) => {
  const data = Buffer.from(text, "utf8"), packed = deflateRawSync(data), nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(0, 42);
  const directoryAt = local.length + nameBytes.length + packed.length, directory = Buffer.concat([central, nameBytes]);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(directoryAt, 16);
  return new Blob([Buffer.concat([local, nameBytes, packed, directory, end])]);
};
const all: HealthDataType[] = ["sleep", "activity", "body_weight", "body_temperature", "resting_heart_rate", "step_count"];
const read = async (text: string, types = all, from = "2026-10-01", to = "2026-10-31", timezone = "Asia/Tokyo") =>
  scanHealthExport(await openHealthExport(new Blob([text]), "export.xml"), { types, from, to, timezone });

describe("Apple Health export adapter", () => {
  it("reads export.xml inside a zip as it would the XML itself, with the export date", async () => {
    const text = xml(steps("合成のWatch", "2026-10-21 09:00:00 +0900", "2026-10-21 09:10:00 +0900", 800));
    const fromZip = await openHealthExport(zip("apple_health_export/export.xml", text), "書き出し.zip");
    expect(await healthExportDate(fromZip)).toMatchObject({ at: "2026-10-23 08:00:00 +0900" });
    const scan = await scanHealthExport(fromZip, { types: all, from: "2026-10-01", to: "2026-10-31", timezone: "Asia/Tokyo" });
    expect(scan.samples).toHaveLength(1);
    await expect(openHealthExport(zip("other.txt", "x"), "a.zip")).rejects.toBeInstanceOf(HealthExportError);
    await expect(openHealthExport(new Blob(["x"]), "a.csv")).rejects.toBeInstanceOf(HealthExportError);
  });

  it("makes one sleep per night: stages united across sources, the bed interval from the first to the last in-bed sample", async () => {
    const scan = await read(xml(
      sleep("合成のiPhone", "2026-10-20 23:00:00 +0900", "2026-10-21 03:00:00 +0900", "InBed"),
      sleep("合成のiPhone", "2026-10-21 03:20:00 +0900", "2026-10-21 06:40:00 +0900", "InBed"),
      sleep("合成のWatch", "2026-10-20 23:30:00 +0900", "2026-10-21 02:00:00 +0900", "AsleepCore"),
      sleep("合成のWatch", "2026-10-21 02:00:00 +0900", "2026-10-21 02:30:00 +0900", "Awake"),
      sleep("合成のWatch", "2026-10-21 02:30:00 +0900", "2026-10-21 06:30:00 +0900", "AsleepDeep"),
      // Another source's overlapping sleep counts once, and a nap before 18:00 is the same day's sleep.
      sleep("合成のアプリ", "2026-10-21 05:00:00 +0900", "2026-10-21 06:00:00 +0900", "AsleepUnspecified"),
      sleep("合成のWatch", "2026-10-21 13:00:00 +0900", "2026-10-21 13:30:00 +0900", "AsleepCore"),
      // Ending after 18:00, an evening nap is the next night's: its bed would end the day before, so that night waits.
      sleep("合成のiPhone", "2026-10-21 19:00:00 +0900", "2026-10-21 20:00:00 +0900", "InBed"),
      sleep("合成のWatch", "2026-10-21 19:10:00 +0900", "2026-10-21 19:50:00 +0900", "AsleepCore"),
    ));
    const { rows, counts } = healthRows(scan, null);
    expect(rows.map(r => r.external_id)).toEqual([JSON.stringify(["sleep", "2026-10-21"]), JSON.stringify(["sleep", "2026-10-22"])]);
    expect(rows[0].candidate).toEqual({ kind: "sleep", content: { sleep_date: "2026-10-21", timezone: "Asia/Tokyo", sleep_minutes: 150 + 240 + 30, quality: null, note: null,
      bed: { kind: "interval", start: "2026-10-20T23:00:00+09:00", end: "2026-10-21T06:40:00+09:00", timezone: "Asia/Tokyo" } } });
    expect(rows[0].raw.split("\n")).toHaveLength(7);
    expect(rows[1]).toMatchObject({ observed_on: "2026-10-22", candidate: null, note: "就床区間が睡眠日（起きた日）に終わらないため、確認してください。" });
    expect(counts.sleep).toEqual({ samples: 9, candidates: 1, waiting: 1 });
  });

  it("totals one chosen source's steps per day and never adds sources together", async () => {
    const scan = await read(xml(
      steps("合成のWatch", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", 1200),
      steps("合成のWatch", "2026-10-21 23:55:00 +0900", "2026-10-22 00:05:00 +0900", 300),
      steps("合成のiPhone", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", 1100),
      steps("合成のWatch", "2026-10-22 10:00:00 +0900", "2026-10-22 10:10:00 +0900", 900),
    ), ["step_count"]);
    const none = healthRows(scan, null);
    expect(none.rows).toEqual([]);
    expect(none.stepSources).toEqual([{ source: "合成のWatch", days: 2, total: 2400 }, { source: "合成のiPhone", days: 1, total: 1100 }].sort((a, b) => a.source < b.source ? -1 : 1));
    const watch = healthRows(scan, "合成のWatch");
    expect(watch.rows.map(r => [r.external_id, r.candidate?.kind === "measurement" ? r.candidate.content.value : null])).toEqual([
      [JSON.stringify(["steps", "合成のWatch", "2026-10-21"]), 1500], [JSON.stringify(["steps", "合成のWatch", "2026-10-22"]), 900]]);
    expect(watch.coverage).toEqual([{ data_type: "step_count", from_date: "2026-10-01", to_date: "2026-10-31", state: "partial", timezone: "Asia/Tokyo", source_label: "合成のWatch", sample_count: 3 }]);
  });

  it("converts measurements to LP2's units, names workouts, and uses a sample's own timezone when it agrees", async () => {
    const scan = await read(xml(
      record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:05:30 +0900", "2026-10-21 07:05:30 +0900", "132.5", "lb"),
      record("HKQuantityTypeIdentifierBodyTemperature", "合成の体温計", "2026-10-21 07:10:00 +0900", "2026-10-21 07:10:00 +0900", "98.6", "degF"),
      record("HKQuantityTypeIdentifierRestingHeartRate", "合成のWatch", "2026-10-21 00:00:00 +0900", "2026-10-21 23:59:00 +0900", "54", "count/min"),
      `<Workout workoutActivityType="HKWorkoutActivityTypeWalking" duration="30" durationUnit="min" sourceName="合成のWatch" startDate="2026-10-21 18:00:20 +0900" endDate="2026-10-21 18:30:40 +0900">${tz("Asia/Tokyo")}<WorkoutStatistics type="HKQuantityTypeIdentifierStepCount" sum="3000" unit="count"/></Workout>`,
      `<Workout workoutActivityType="HKWorkoutActivityTypeCurling" sourceName="合成のWatch" startDate="2026-10-22 09:00:00 +0700" endDate="2026-10-22 10:00:00 +0700">${tz("Asia/Bangkok")}</Workout>`,
    ));
    const rows = healthRows(scan, null).rows;
    // Rows follow the file order within a day.
    expect(rows.map(r => r.candidate && "content" in r.candidate ? r.candidate.content : null)).toEqual([
      { measured_on: "2026-10-21", measured_at: "2026-10-21T07:05:00+09:00", timezone: "Asia/Tokyo", metric: "body_weight", value: 60.101, unit: "kg", method: "device", source_label: "合成の体重計", note: null },
      { measured_on: "2026-10-21", measured_at: "2026-10-21T07:10:00+09:00", timezone: "Asia/Tokyo", metric: "body_temperature", value: 37, unit: "celsius", method: "device", source_label: "合成の体温計", note: null },
      { measured_on: "2026-10-21", measured_at: "2026-10-21T00:00:00+09:00", timezone: "Asia/Tokyo", metric: "resting_heart_rate", value: 54, unit: "bpm", method: "device", source_label: "合成のWatch", note: null },
      { title: "ウォーキング", activity_kind: "generic", time: { kind: "interval", start: "2026-10-21T18:00:00+09:00", end: "2026-10-21T18:30:00+09:00", timezone: "Asia/Tokyo" }, domains: ["exercise"] },
      { title: "ワークアウト（Curling）", activity_kind: "generic", time: { kind: "interval", start: "2026-10-22T09:00:00+07:00", end: "2026-10-22T10:00:00+07:00", timezone: "Asia/Bangkok" }, domains: ["exercise"] },
    ]);
    const workout = rows.find(r => r.data_type === "activity" && r.candidate && "content" in r.candidate && "title" in r.candidate.content && r.candidate.content.title === "ワークアウト（Curling）")!;
    expect(workout.external_id).toBe(JSON.stringify(["workout", "HKWorkoutActivityTypeCurling", "合成のWatch", "2026-10-22T02:00:00.000Z", "2026-10-22T03:00:00.000Z"]));
    expect(workout.raw).toContain("HKTimeZone");
  });

  it("leaves a sample whose offset disagrees with the timezone waiting, and refuses two different samples it cannot tell apart", async () => {
    const weight = (value: string) => record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", value, "kg");
    const abroad = record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-22 07:00:00 -0700", "2026-10-22 07:00:00 -0700", "61", "kg");
    const scan = await read(xml(weight("60"), weight("60"), abroad));
    const { rows, counts } = healthRows(scan, null);
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.raw.includes("-0700"))).toMatchObject({ candidate: null, note: "時差が選んだタイムゾーンと合わないサンプルです。" });
    expect(counts.body_weight).toEqual({ samples: 2, candidates: 1, waiting: 1 });
    expect(() => healthRows(scan.samples.length ? { ...scan, samples: [...scan.samples, { ...scan.samples[0], raw: weight("60.5"), value: "60.5" }] } : scan, null)).toThrow(HealthExportError);
  });

  it("counts a repeated sample once, refuses a truncated file, and waits on a sample whose own timezone disagrees", async () => {
    const step = steps("合成のWatch", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", 1200);
    expect(healthRows(await read(xml(step, step), ["step_count"]), "合成のWatch").rows[0].candidate).toMatchObject({ content: { value: 1200 } });
    await expect(read(xml(step).replace("</HealthData>", ""), ["step_count"])).rejects.toBeInstanceOf(HealthExportError);
    await expect(read("ただの文字", ["step_count"])).rejects.toBeInstanceOf(HealthExportError);
    // A sample's own zone is kept with the instant written, as a real export wrote a trip's samples with the phone's offset.
    const london = record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "60", "kg", tz("Europe/London"));
    expect(healthRows(await read(xml(london), ["body_weight"], "2026-10-20", "2026-10-20"), null).rows[0].candidate).toMatchObject({ content: { measured_on: "2026-10-20", measured_at: "2026-10-20T23:00:00+01:00", timezone: "Europe/London" } });
    const nowhere = record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "60", "kg", tz("Nowhere/Unknown"));
    expect(healthRows(await read(xml(nowhere), ["body_weight"]), null).rows[0]).toMatchObject({ candidate: null });
    // A sample read in its own agreeing zone is filtered by the day it is stored on.
    const angeles = record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-20 23:30:00 -0700", "2026-10-20 23:30:00 -0700", "60", "kg", tz("America/Los_Angeles"));
    const scan = await read(xml(angeles), ["body_weight"], "2026-10-21", "2026-10-21");
    expect(scan.samples).toHaveLength(0);
    expect(healthRows(await read(xml(angeles), ["body_weight"], "2026-10-20", "2026-10-20"), null).rows[0].candidate).toMatchObject({ content: { measured_on: "2026-10-20", timezone: "America/Los_Angeles" } });
  });

  it("uses the sample written last when one interval has two, and keeps the other in the raw text", async () => {
    const at = (value: number, created: string) => steps("合成のWatch", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", value).replace(/creationDate="[^"]*"/, `creationDate="${created}"`);
    const rows = healthRows(await read(xml(at(1200, "2026-10-21 08:11:00 +0900"), at(1300, "2026-10-21 09:00:00 +0900"), at(1300, "2026-10-21 09:30:00 +0900")), ["step_count"]), "合成のWatch").rows;
    expect(rows[0].candidate).toMatchObject({ content: { value: 1300 } });
    expect(rows[0].raw).toContain("同じ区間の先に書かれたサンプル（使っていない）");
    // Two that differ and were written at the same time cannot be told apart.
    await expect((async () => healthRows(await read(xml(at(1200, "2026-10-21 08:11:00 +0900"), at(1300, "2026-10-21 08:11:00 +0900")), ["step_count"]), "合成のWatch"))()).rejects.toBeInstanceOf(HealthExportError);
  });

  it("reads a night recorded abroad in its own zone, though the export wrote it with the phone's offset", async () => {
    // Madrid (+0200 in October): asleep 23:30-06:30 local, written by the export in Tokyo time (+0900).
    const madrid = (start: string, end: string, stage: string) => record("HKCategoryTypeIdentifierSleepAnalysis", "合成のWatch", start, end, `HKCategoryValueSleepAnalysis${stage}`, "", tz("Europe/Madrid"));
    const rows = healthRows(await read(xml(madrid("2026-10-21 06:30:00 +0900", "2026-10-21 13:30:00 +0900", "AsleepCore"))), null).rows;
    expect(rows[0]).toMatchObject({ observed_on: "2026-10-21", candidate: { content: { sleep_date: "2026-10-21", timezone: "Europe/Madrid", sleep_minutes: 420 } } });
    // A night mixing zones cannot be dated in one and waits.
    const mixed = healthRows(await read(xml(madrid("2026-10-21 06:30:00 +0900", "2026-10-21 08:00:00 +0900", "AsleepCore"), sleep("合成のiPhone", "2026-10-21 08:00:00 +0900", "2026-10-21 09:00:00 +0900", "AsleepDeep"))), null).rows;
    expect(mixed.find(r => r.observed_on === "2026-10-21")).toMatchObject({ candidate: null, note: "1つの夜に、またはその夜と重なるサンプルに、タイムゾーンの違うものがあります。" });
  });

  it("keeps one identity, raw text and winner whatever offset or order the export writes them in", async () => {
    const weight = (start: string, value: string, created: string, zone: string) => record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", start, start, value, "kg", tz(zone)).replace(/creationDate="[^"]*"/, `creationDate="${created}"`);
    const tokyo = weight("2026-10-21 06:00:00 +0900", "60", "2026-10-21 06:00:00 +0900", "Asia/Tokyo"), madrid = weight("2026-10-21 06:00:00 +0900", "61", "2026-10-21 08:00:00 +0900", "Europe/Madrid");
    // The latest repeat (Madrid, 20 Oct locally) wins even when only 21 Oct is read: the older one is not imported.
    expect(healthRows(await read(xml(tokyo, madrid), ["body_weight"], "2026-10-21", "2026-10-21"), null).rows).toEqual([]);
    expect(healthRows(await read(xml(madrid, tokyo), ["body_weight"], "2026-10-20", "2026-10-20"), null).rows[0].candidate).toMatchObject({ content: { value: 61, timezone: "Europe/Madrid" } });
    // The same instant written with another offset is the same identity.
    const a = healthRows(await read(xml(record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "60", "kg", tz("Asia/Tokyo")))), null).rows[0];
    const b = healthRows(await read(xml(record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 00:00:00 +0200", "2026-10-21 00:00:00 +0200", "60", "kg", tz("Asia/Tokyo")))), null).rows[0];
    expect(a.external_id).toBe(b.external_id);
    // A day's samples in another order give the same raw text.
    const s1 = steps("合成のWatch", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", 100), s2 = steps("合成のWatch", "2026-10-21 09:00:00 +0900", "2026-10-21 09:10:00 +0900", 200);
    const [x, y] = await Promise.all([[s1, s2], [s2, s1]].map(async list => healthRows(await read(xml(...list), ["step_count"]), "合成のWatch").rows[0].raw));
    expect(x).toBe(y);
    // Two sources' overlapping sleep read in different zones lands on different nights; both wait.
    const night = (source: string, zone: string) => record("HKCategoryTypeIdentifierSleepAnalysis", source, "2026-10-21 12:00:00 +0900", "2026-10-21 19:00:00 +0900", "HKCategoryValueSleepAnalysisAsleepCore", "", tz(zone));
    const both = healthRows(await read(xml(night("合成のWatch", "Asia/Tokyo"), night("合成のアプリ", "Europe/Madrid"))), null).rows;
    expect(both.map(r => r.candidate)).toEqual([null, null]);
    // Read with only the Madrid night in the period, the Tokyo one just outside still makes it wait.
    const edge = healthRows(await read(xml(night("合成のWatch", "Asia/Tokyo"), night("合成のアプリ", "Europe/Madrid")), ["sleep"], "2026-10-21", "2026-10-21"), null).rows;
    expect(edge).toHaveLength(1);
    expect(edge[0].candidate).toBeNull();
    // Repeats that cannot be told apart, dated outside the period, do not refuse it.
    const odd = (value: string) => record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-18 07:00:00 +0900", "2026-10-18 07:00:00 +0900", value, "kg");
    const fine = record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "60", "kg");
    expect(healthRows(await read(xml(odd("59"), odd("59.5"), fine), ["body_weight"], "2026-10-20", "2026-10-21"), null).rows).toHaveLength(1);
  });

  it("refuses an element left open or anything after the end of the export", async () => {
    const step = steps("合成のWatch", "2026-10-21 08:00:00 +0900", "2026-10-21 08:10:00 +0900", 1200);
    await expect(read(xml(step).replace("</HealthData>", "<Other></HealthData>"), ["step_count"])).rejects.toBeInstanceOf(HealthExportError);
    await expect(read(`${xml()}
${step}`, ["step_count"])).rejects.toBeInstanceOf(HealthExportError);
    await expect(read(`${xml()}
<Record`, ["step_count"])).rejects.toBeInstanceOf(HealthExportError);
  });

  it("keeps a long workout's timezone and a fingerprint of the children it leaves out", async () => {
    const workout = (zone: string, last: string) => `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" sourceName="合成のWatch" startDate="2026-10-21 07:00:00 +0900" endDate="2026-10-21 08:00:00 +0900">${
      Array.from({ length: 400 }, (_, i) => `<WorkoutEvent type="HKWorkoutEventTypeSegment" date="2026-10-21 07:00:00 +0900" duration="${i === 399 ? last : "1"}" durationUnit="min"/>`).join("")}${tz(zone)}</Workout>`;
    const [a, b] = await Promise.all(["1", "2"].map(async last => healthRows(await read(xml(workout("Asia/Tokyo", last)), ["activity"]), null).rows[0]));
    expect(a.raw).toContain("HKTimeZone");
    expect(a.raw).toContain("長さの上限のため子要素");
    expect(a.raw).not.toBe(b.raw);
    expect(a.candidate).toMatchObject({ content: { title: "ランニング" } });
  });

  it("keeps a shortened raw text distinct when a sample it leaves out changes", async () => {
    const day = (last: number) => Array.from({ length: 1400 }, (_, i) => steps("合成のWatch", `2026-10-21 ${String(Math.floor(i / 60) % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00 +0900`, `2026-10-21 ${String(Math.floor(i / 60) % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:30 +0900`, i === 1399 ? last : 1));
    const [a, b] = await Promise.all([10, 11].map(async last => healthRows(await read(xml(...day(last)), ["step_count"]), "合成のWatch").rows[0].raw));
    expect(a.length).toBeLessThanOrEqual(200000);
    expect(a).toContain("長さの上限のため省略");
    expect(a).not.toBe(b);
  });

  it("keeps only the chosen types and the period, counts what fell outside, and marks the export day partial", async () => {
    const scan = await read(xml(
      steps("合成のWatch", "2026-09-30 10:00:00 +0900", "2026-09-30 10:10:00 +0900", 10),
      steps("合成のWatch", "2026-10-22 10:00:00 +0900", "2026-10-22 10:10:00 +0900", 20),
      record("HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21 07:00:00 +0900", "2026-10-21 07:00:00 +0900", "60", "kg"),
    ), ["step_count"], "2026-10-01", "2026-10-21");
    expect(scan.samples).toHaveLength(0);
    expect(scan.outOfPeriod).toBe(2);
    const result = healthRows(scan, "合成のWatch");
    // An empty period is still covered, with no rows: nothing becomes 0 steps.
    expect(result.rows).toEqual([]);
    expect(result.coverage).toMatchObject([{ data_type: "step_count", state: "success", sample_count: 0 }]);
  });
});
