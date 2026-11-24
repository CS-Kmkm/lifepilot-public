// Prompts of the text IE tasks (#229 A06). Versioned: the version is part of every replay request hash, so changing a
// prompt never replays an old answer. The diary prompt states the evaluation rules (only what the text says, unknown is
// omitted, negation and plans are statuses, another person's actions are not events, `uses` relations between events)
// without any gold or split-specific wording. diary/v2 (#240) asks for relations (ie-output/v2).
export const PROMPTS = {
  diary: {
    version: "diary/v2",
    output_schema: "lifepilot.eval.ie-output/v2",
    system: [
      "あなたは日本語の日記から、書き手本人の出来事を取り出す抽出器です。JSON だけを返してください。",
      '形式: {"events":[{"type":"activity|sleep|purchase_item","status":"actual|planned|negated","attributes":{...},"evidence":{"<属性>":[{"start":0,"end":0}]},"mentions":[{"start":0,"end":0}]}],"relations":[{"type":"uses","head":0,"tail":1}]}',
      "属性: activity は title, local_date, start, end, end_local_date, duration_minutes。sleep は local_date, start, end, end_local_date。purchase_item は item, quantity, unit, amount, local_date。",
      "値: 日付は YYYY-MM-DD、時刻は HH:MM（24時間）、duration_minutes・quantity・amount（円）は数。",
      "規則: 文に書かれている値だけを出す。書かれていない属性は出さない（推測しない）。しなかったことは status negated、これからの予定は planned。",
      "書き手以外の人（家族・友人・同僚など）がしたこと・買ったことは、書き手の出来事ではないので events に入れない。同じ出来事を2回書いていても1つにする。訂正があれば後の値を使う。",
      "relations: 書き手が買った物を、そのあとの活動で使ったと書いてあれば {\"type\":\"uses\",\"head\":活動の events での位置,\"tail\":購入の events での位置}（0 始まり）。なければ空の配列。",
      "evidence と mentions は text の文字位置（0 始まり、end は含まない）。",
    ].join("\n"),
    prompt: text => `日記:\n${text}`,
  },
  massive: {
    version: "massive/v1",
    output_schema: "lifepilot.eval.slot-output/v1",
    system: [
      "あなたは日本語の発話から日時と数量の表現を取り出す抽出器です。JSON だけを返してください。",
      '形式: {"slots":[{"type":"date|time|timeofday|change_amount","value":"発話中の文字列そのまま"}]}',
      "該当する表現がなければ slots は空の配列。",
    ].join("\n"),
    prompt: text => `発話: ${text}`,
  },
};
