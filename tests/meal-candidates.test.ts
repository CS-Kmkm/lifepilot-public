import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { mealPlanningInput, mealCandidates, replenishmentCandidates } from "@/modules/rules/meal-planning";
import type { Command, ExportBundle } from "@/contracts/domain";
import type { Meal, Product, ShoppingItem } from "@/contracts/lifestyle";
import type { MealPlanningInput, MealTemplate, MealTradeoff } from "@/contracts/meal-planning";
import { emptyWorkSchedule } from "@/contracts/workdays";
const store=new EmbeddedPostgresStore(), service=new ApplicationService(store,{ credentialSecret:"synthetic-meal-template-test".repeat(3) });
const now=new Date("2026-10-05T01:00:00Z"), date="2026-10-05";
afterAll(()=>store.close());
const preferences={ recent_days:null,maximum_minutes:null,maximum_cost:null,avoided_products:[],available_equipment:[],required_equipment:[],required_groups:[],forbidden_groups:[],group_intentions:[],freshness_days:null,period_budget:null,demands:[] };
const product={ name:"合成米",unit:"g",quantity:1000,expiry:"2026-10-20",threshold:0 };
const template={ name:"合成定番",source:"home",mode:"direct",ingredients:[],yield_servings:1,preparation_minutes:35,cost:{ amount:300,currency:"JPY",scope:"材料一式",servings:1,basis:"本人の合成レシート確認" },food_groups:["soy"],equipment:[] };
const meal={ date,slot:"lunch",title:"手入力",source:"home",status:"planned",nutrition:{ kcal:null,protein_g:null,vegetable_g:null,basis:"" },tags:[],consumption:[] };
const demand=(day=date,slot="lunch",servings=1)=>({ id:randomUUID(),date:day,slot,servings,serving_context:"home",source:"本人確認" });
function fixture() {
 const owner=randomUUID(), snapshot=()=>service.snapshot(owner,now);
 const send=async(kind:string,payload:object,at=now)=>service.execute(owner,{ kind,payload,expected_version:(await snapshot()).state.revision,operation_key:randomUUID() },at);
 return { owner,snapshot,send,life:async()=>(await snapshot()).state.lifestyle };
}
const rehash=(b:ExportBundle)=>{b.manifest.sha256=digest(b.state);return b;};
describe("owner-confirmed meal candidates and replenishment on SQL",()=>{
 it("keeps null/zero/confirmed-none distinct and missing facts as confirmation, with no implicit records",async()=>{
  const f=fixture(); await f.send("meal.template.save",{ ...template,ingredients:null,yield_servings:null,preparation_minutes:null,cost:null,food_groups:null,equipment:null });
  await f.send("meal.template.save",{ ...template,name:"零費用",preparation_minutes:0,cost:{ ...template.cost,amount:0 },food_groups:[] });
  const p=await f.send("meal.proposal.create",{ start:date,end:date }); const l=await f.life(), proposal=l.meal_proposals!.find(i=>i.id===p.id)!;
  expect(proposal.candidates.map(c=>c.status)).toEqual(["recommended","confirm"]); expect(proposal.candidates[1].unknowns).toContain("食品群は未確認");
  expect(l.meals).toEqual([]);expect(l.shopping).toEqual([]);expect(l.stock_events).toEqual([]);expect(l.expenses).toEqual([]);
  await f.send("meal.proposal.reject",{ id:p.id });expect((await f.life()).meal_proposals![0].status).toBe("rejected");
 },30000);
 it("protects hard constraints, freshness and expiry before ranking, including future retired products",async()=>{
  const f=fixture(), raw=await f.send("product.save",product);
  const t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:200,unit:"g" }] });
  await f.send("meal.preferences.save",{ ...preferences,avoided_products:[raw.id],maximum_minutes:20,forbidden_groups:["soy"] });
  let state=(await f.snapshot()).state, c=mealCandidates(mealPlanningInput(state),date)[0];expect(c.status).toBe("excluded");expect(c.reasons.join()).toContain("避ける食品");
  await f.send("meal.preferences.save",{ ...preferences,freshness_days:0 });
  state=(await f.snapshot()).state;state.lifestyle.products[0].confirmed_at="2026-10-03T01:00:00Z";
  c=mealCandidates(mealPlanningInput(state),date)[0];expect(c.status).toBe("confirm");expect(c.unknowns.join()).toContain("古い");
  state.lifestyle.products[0].confirmed_at=now.toISOString();state.lifestyle.products[0].expiry=date;
  expect(mealCandidates(mealPlanningInput(state),date)[0].closest_expiry).toBeNull();
  Object.assign(state.lifestyle.products[0],{ expiry:"2026-10-20",usage_state:"retired" });
  expect(mealCandidates(mealPlanningInput(state),date)[0].status).toBe("excluded");expect(replenishmentCandidates(mealPlanningInput(state),date,date)).toEqual([]);
  expect(t.id).toBeDefined();
 },30000);
 it("uses first matching comparable tradeoff and records evidence without reviving excluded templates",async()=>{
  const f=fixture(), a=await f.send("meal.template.save",template), b=await f.send("meal.template.save",{ ...template,name:"短縮定番",preparation_minutes:10,cost:{ ...template.cost,amount:450,basis:"別の合成根拠" } });
  await f.send("meal.preferences.save",preferences);
  const r=await f.send("meal.tradeoff.save",{ name:"時短",baseline_id:a.id,alternate_id:b.id,minimum_saved_minutes:20,maximum_extra_cost:300,priority:0,enabled:true });
  await f.send("meal.tradeoff.save",{ name:"第二",baseline_id:a.id,alternate_id:b.id,minimum_saved_minutes:0,maximum_extra_cost:500,priority:1,enabled:true });
  let c=mealCandidates(mealPlanningInput((await f.snapshot()).state),date)[0];expect(c.template_id).toBe(b.id);expect(c.tradeoff).toMatchObject({ rule_id:r.id,saved_minutes:25,extra_cost:150,baseline_basis:template.cost.basis,alternate_basis:"別の合成根拠" });
  await f.send("meal.preferences.save",{ ...preferences,maximum_cost:400 });c=mealCandidates(mealPlanningInput((await f.snapshot()).state),date).find(c=>c.template_id===b.id)!;expect(c.status).toBe("excluded");expect(c.tradeoff).toBeNull();
  await f.send("meal.preferences.save",preferences); await f.send("meal.template.save",{ ...template,id:b.id,name:"短縮定番",preparation_minutes:10,cost:{ ...template.cost,amount:450,scope:"別の範囲" } });
  expect(mealCandidates(mealPlanningInput((await f.snapshot()).state),date).every(c=>c.tradeoff===null)).toBe(true);
 },30000);
 it("ranks close known expiry before repetition and counts linked templates/groups once per meal",async()=>{
  const f=fixture(), raw=await f.send("product.save",{ ...product,expiry:"2026-10-06" });
  const a=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:100,unit:"g" }] }), b=await f.send("meal.template.save",{ ...template,name:"遠い期限" });
  const d=demand();await f.send("meal.preferences.save",{ ...preferences,recent_days:7,demands:[d],group_intentions:[{ group:"soy",intent:"maintain" }] });
  const p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.proposal.adopt",{ id:p.id,template_id:a.id,demand_ids:[d.id],confirm_unknowns:false,batch:null });await f.send("meal.confirm",{ id:(await f.life()).meals[0].id });
  await f.send("meal.save",{ ...meal,status:"eaten",tags:["soy","vegetables"] });
  const candidates=mealCandidates(mealPlanningInput((await f.snapshot()).state),date);expect(candidates[0].template_id).toBe(a.id);expect(candidates[0]).toMatchObject({ recent_template_meals:1,recent_group_meals:2,history_unlinked:1 });expect(candidates.find(c=>c.template_id===b.id)!.reasons.join()).toContain("未記録は不明");
 },30000);
 it.each([[2,4,6],[3,3,6],[7,0,6],[8,0,0]])("computes Q=%s,D5,R2,S6 -> %s with T%s, no shopping-as-stock",async(Q,amount,T)=>{
  const f=fixture(),raw=await f.send("product.save",{ ...product,unit:"個",quantity:Q });
  await f.send("meal.save",{ ...meal,consumption:[{ product_id:raw.id,quantity:5 }] });await f.send("shopping.add",{ product_id:raw.id,quantity:100 });
  await f.send("meal.replenishment.save",{ product_id:raw.id,unit:"個",reorder_point:2,target_quantity:6 });
  const c=replenishmentCandidates(mealPlanningInput((await f.snapshot()).state),date,date)[0];expect(c).toMatchObject({ Q,D:5,R:2,S:6,T,quantity:amount,existing_quantity:100 });expect(c.demand_ids).toHaveLength(1);
 },30000);
 it("keeps unknown/coarse demand numeric null and preserves manual shopping until explicit replacement",async()=>{
  const f=fixture(), raw=await f.send("product.save",{ ...product,quantity:2 });await f.send("meal.save",{ ...meal,consumption:[{ product_id:raw.id,quantity:5 }] });
  await f.send("shopping.add",{ product_id:raw.id,quantity:9 });
  let p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.replenishment.apply",{ id:p.id,product_ids:[raw.id],replace_existing:[] });expect((await f.life()).shopping[0].quantity).toBe(9);
  p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.replenishment.apply",{ id:p.id,product_ids:[raw.id],replace_existing:[raw.id] });expect((await f.life()).shopping).toHaveLength(1);expect((await f.life()).shopping[0].quantity).toBe(3);
  await f.send("product.save",{ ...product,id:raw.id,quantity:null,quantity_level:"low" });
  expect(replenishmentCandidates(mealPlanningInput((await f.snapshot()).state),date,date)[0].quantity).toBeNull();
  expect((await f.life()).expenses).toEqual([]);
 },30000);
 it("stales immutable proposals on changed inputs and deadline; rejects/double-adopts atomically and replays once",async()=>{
  const f=fixture(),t=await f.send("meal.template.save",template),d=demand();await f.send("meal.preferences.save",{ ...preferences,demands:[d] });
  let p=await f.send("meal.proposal.create",{ start:date,end:date });const saved=structuredClone((await f.life()).meal_proposals![0]);
  const adopt={ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:false,batch:null };
  await f.send("meal.preferences.save",{ ...preferences,demands:[d],maximum_minutes:30 });await expect(f.send("meal.proposal.adopt",adopt)).rejects.toMatchObject({ code:"stale_proposal" });expect((await f.life()).meal_proposals![0]).toEqual(saved);
  await f.send("meal.preferences.save",{ ...preferences,demands:[d] });p=await f.send("meal.proposal.create",{ start:date,end:date });
  await expect(f.send("meal.proposal.adopt",{ ...adopt,id:p.id },new Date(now.getTime()+31*60000))).rejects.toMatchObject({ code:"stale_proposal" });
  const command:Command={ kind:"meal.proposal.adopt",payload:{ ...adopt,id:p.id },operation_key:randomUUID(),expected_version:(await f.snapshot()).state.revision };
  const both=await Promise.all([service.execute(f.owner,command,now),service.execute(f.owner,command,now)]);expect(both[0]).toEqual(both[1]);expect((await f.life()).meals).toHaveLength(1);
  await expect(f.send("meal.proposal.adopt",{ ...adopt,id:p.id })).rejects.toMatchObject({ code:"invalid_transition" });
  p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.proposal.reject",{ id:p.id });await expect(f.send("meal.proposal.adopt",{ ...adopt,id:p.id })).rejects.toMatchObject({ code:"invalid_transition" });
 },30000);
 it("concurrent independent adoption cannot duplicate a demand; multiple-slot rollback is atomic",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",template),a=demand(),b=demand(date,"dinner");await f.send("meal.preferences.save",{ ...preferences,demands:[a,b] });
  const p=await f.send("meal.proposal.create",{ start:date,end:date });const send=()=>service.execute(f.owner,{ kind:"meal.proposal.adopt",payload:{ id:p.id,template_id:t.id,demand_ids:[a.id,b.id],confirm_unknowns:false,batch:null },operation_key:randomUUID(),expected_version:(p.revision) },now);
  const results=await Promise.allSettled([send(),send()]);expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);expect((await f.life()).meals).toHaveLength(2);
  await f.send("meal.template.save",{ ...template,id:t.id,ingredients:[{ product_id:raw.id,quantity:1000000,unit:"g" }] });await f.send("meal.preferences.save",{ ...preferences,demands:[demand(date,"dinner",2)] });
  const next=await f.send("meal.proposal.create",{ start:date,end:date });const before=await f.snapshot();
  // Invalid extra demand ID must reject before partial saves.
  await expect(f.send("meal.proposal.adopt",{ id:next.id,template_id:t.id,demand_ids:[(await f.life()).meal_preferences!.demands[0].id,randomUUID()],confirm_unknowns:false,batch:null })).rejects.toBeDefined();expect(await f.snapshot()).toEqual(before);
 },30000);
 it("adopts exact batch demand once, refuses surplus/eating pending, then moves raw->prepared->eaten",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,mode:"batch",yield_servings:3,ingredients:[{ product_id:raw.id,quantity:600,unit:"g" }],cost:{ ...template.cost,servings:3 } });
  const ds=[demand(date,"lunch"),demand(date,"dinner"),demand("2026-10-06","lunch")];await f.send("meal.preferences.save",{ ...preferences,demands:ds });const p=await f.send("meal.proposal.create",{ start:date,end:"2026-10-06" });
  const payload={ id:p.id,template_id:t.id,demand_ids:ds.map(d=>d.id),confirm_unknowns:true,batch:{ prepare_on:date,eat_through:"2026-10-06",storage_basis:"本人確認の合成保管方法" } };
  const before=await f.snapshot();await expect(f.send("meal.proposal.adopt",{ ...payload,demand_ids:[ds[0].id] })).rejects.toMatchObject({ code:"meal_planning_conflict" });expect(await f.snapshot()).toEqual(before);
  await f.send("meal.proposal.adopt",payload);let l=await f.life(),prep=l.meal_preparations![0];expect(l.products[0].quantity).toBe(1000);expect(l.cooking).toEqual([]);expect(l.meals).toHaveLength(3);
  let input=mealPlanningInput((await f.snapshot()).state);expect(replenishmentCandidates(input,date,"2026-10-06")[0].D).toBe(600);expect(replenishmentCandidates(input,date,"2026-10-06")[0].demand_ids).toEqual([prep.id]);
  await expect(f.send("meal.confirm",{ id:l.meals[0].id })).rejects.toMatchObject({ code:"meal_planning_conflict" });await expect(f.send("meal.delete",{ id:l.meals[0].id })).rejects.toMatchObject({ code:"meal_planning_conflict" });
  await f.send("meal.preparation.confirm",{ id:prep.id,date,output:{ name:"合成作り置き",unit:"食",expiry:"2026-10-07" } });
  l=await f.life();prep=l.meal_preparations![0];expect(l.products.map(p=>p.quantity)).toEqual([400,3]);input=mealPlanningInput((await f.snapshot()).state);expect(replenishmentCandidates(input,date,"2026-10-06").find(c=>c.product_id===raw.id)!.D).toBe(0);expect(replenishmentCandidates(input,date,"2026-10-06").find(c=>c.product_id===prep.output_id)!.D).toBe(3);
  await f.send("meal.confirm",{ id:l.meals[0].id });expect((await f.life()).products.map(p=>p.quantity)).toEqual([400,2]);
  await expect(f.send("meal.preparation.confirm",{ id:prep.id,date,output:{ name:"合成作り置き",unit:"食",expiry:null } })).rejects.toMatchObject({ code:"invalid_transition" });
  await expect(f.send("cooking.delete",{ id:prep.cooking_id })).rejects.toMatchObject({ code:"meal_planning_conflict" });
  const bundle=await service.exportData(f.owner,now);await expect(service.restore(randomUUID(),bundle,randomUUID(),0,now)).resolves.toBeDefined();
 },30000);
 it("refuses actual batch on insufficient stock with total rollback, then cancels linked pending plans explicitly",async()=>{
  const f=fixture(),raw=await f.send("product.save",{ ...product,quantity:10 }),t=await f.send("meal.template.save",{ ...template,mode:"batch",yield_servings:2,ingredients:[{ product_id:raw.id,quantity:600,unit:"g" }] });const ds=[demand(),demand(date,"dinner")];
  await f.send("meal.preferences.save",{ ...preferences,demands:ds });const p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:ds.map(d=>d.id),confirm_unknowns:true,batch:{ prepare_on:date,eat_through:date,storage_basis:"本人確認" } });const prep=(await f.life()).meal_preparations![0], before=await f.snapshot();
  await expect(f.send("meal.preparation.confirm",{ id:prep.id,date,output:{ name:"出来上がり",unit:"食",expiry:null } })).rejects.toMatchObject({ code:"stock_conflict" });expect(await f.snapshot()).toEqual(before);
  await f.send("meal.preparation.cancel",{ id:prep.id });expect((await f.life()).meals).toEqual([]);expect((await f.life()).meal_preparations).toEqual([]);expect((await f.life()).products[0].quantity).toBe(10);
 },30000);
 it("unknown ingredient demand stays null; prepared templates consume output only, and protect intentions affect ranking",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),unknown=await f.send("meal.template.save",{ ...template,name:"必要量未確認",ingredients:[{ product_id:raw.id,quantity:null,unit:"g" }] }),d=demand();
  await f.send("meal.preferences.save",{ ...preferences,demands:[d],group_intentions:[{ group:"soy",intent:"protect" }] });const proposal=await f.send("meal.proposal.create",{ start:date,end:date });
  await f.send("meal.proposal.adopt",{ id:proposal.id,template_id:unknown.id,demand_ids:[d.id],confirm_unknowns:true,batch:null });
  expect(replenishmentCandidates(mealPlanningInput((await f.snapshot()).state),date,date)[0].D).toBeNull();
  const cooked=await f.send("cooking.save",{ date,title:"既存調理",consumption:[{ product_id:raw.id,quantity:200 }],quantity:2,output:{ name:"既存在庫",unit:"食",expiry:"2026-10-10" } });
  const output=(await f.life()).cooking!.find(c=>c.id===cooked.id)!.output_id;
  const prepared=await f.send("meal.template.save",{ ...template,name:"出来上がり定番",mode:"prepared",ingredients:[{ product_id:output,unit:"食",quantity:1 }] });
  const next=demand(date,"dinner");await f.send("meal.preferences.save",{ ...preferences,demands:[next],group_intentions:[{ group:"soy",intent:"protect" }] });const p=await f.send("meal.proposal.create",{ start:date,end:date });
  const candidate=(await f.life()).meal_proposals!.find(proposal=>proposal.id===p.id)!.candidates.find(c=>c.template_id===prepared.id);expect(candidate?.group_preference).toBe(-2);
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:prepared.id,demand_ids:[next.id],confirm_unknowns:false,batch:null });await f.send("meal.confirm",{ id:(await f.life()).meals.find(m=>m.template_id===prepared.id)!.id });
  expect((await f.life()).products.map(p=>p.quantity)).toEqual([800,1]);
 },30000);
 it("rechecks selected-date expiry and aggregate budget instead of applying single-serving facts blindly",async()=>{
  const f=fixture(),raw=await f.send("product.save",{ ...product,expiry:"2026-10-06" }),t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:100,unit:"g" }] }),d=demand("2026-10-06");
  await f.send("meal.preferences.save",{ ...preferences,demands:[d] });let p=await f.send("meal.proposal.create",{ start:date,end:"2026-10-06" });
  await expect(f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:false,batch:null })).rejects.toMatchObject({ code:"meal_planning_conflict" });
  const big=demand(date,"dinner",2);await f.send("meal.preferences.save",{ ...preferences,demands:[big],period_budget:{ month:"2026-10",ceiling:500 } });p=await f.send("meal.proposal.create",{ start:date,end:date });const before=await f.snapshot();
  await expect(f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[big.id],confirm_unknowns:false,batch:null })).rejects.toMatchObject({ code:"meal_planning_conflict" });expect(await f.snapshot()).toEqual(before);
 },30000);
 it("validates pending arithmetic/proposal evidence tampering and stale reset boundaries",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,mode:"batch",yield_servings:2,ingredients:[{ product_id:raw.id,quantity:200,unit:"g" }] });const ds=[demand(),demand(date,"dinner")];
  await f.send("meal.preferences.save",{ ...preferences,demands:ds });const p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:ds.map(d=>d.id),confirm_unknowns:true,batch:{ prepare_on:date,eat_through:date,storage_basis:"本人確認" } });
  const b=await service.exportData(f.owner,now),forged=structuredClone(b);forged.state.lifestyle.meal_preparations![0].consumption[0].quantity=300;rehash(forged);
  await expect(service.restore(randomUUID(),forged,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  const badReasons=structuredClone(b);badReasons.state.lifestyle.meal_proposals![0].candidates[0].reasons.push("偽の理由");rehash(badReasons);await expect(service.restore(randomUUID(),badReasons,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  const version=(await f.snapshot()).state.revision;await f.send("data.clear",{ confirmation:"DELETE" });await expect(service.execute(f.owner,{ kind:"meal.template.save",payload:template,operation_key:randomUUID(),expected_version:version },now)).rejects.toMatchObject({ code:"version_conflict" });
 },30000);
 it("deletes a template after an adopted meal was eaten and keeps the eaten meal without demand provenance",async()=>{
  const f=fixture(),t=await f.send("meal.template.save",template),d=demand();await f.send("meal.preferences.save",{ ...preferences,demands:[d] });const p=await f.send("meal.proposal.create",{ start:date,end:date });
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:false,batch:null });const m=(await f.life()).meals[0];
  await f.send("meal.confirm",{ id:m.id });await f.send("meal.template.delete",{ id:t.id });
  const l=await f.life();expect(l.meal_templates).toEqual([]);expect(l.meals[0]).toMatchObject({ id:m.id,status:"eaten",template_id:null,template_snapshot:null,demand_id:null });
 },30000);
 it("names template, rule and preference references before refusing a product purge, then purges once unlinked",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:200,unit:"g" }] });
  const r=await f.send("meal.replenishment.save",{ product_id:raw.id,unit:"g",reorder_point:200,target_quantity:600 });await f.send("meal.preferences.save",{ ...preferences,avoided_products:[raw.id] });
  const before=(await f.snapshot()).state;
  await expect(f.send("product.purge",{ id:raw.id,confirmation:"PURGE" })).rejects.toMatchObject({ code:"product_dependency",message:expect.stringMatching(/定番「合成定番」の材料.*補充規則.*献立条件の避ける商品/) });
  expect((await f.snapshot()).state).toEqual(before);
  await f.send("meal.template.save",{ ...template,id:t.id,ingredients:[] });await f.send("meal.replenishment.delete",{ id:r.id });await f.send("meal.preferences.save",{ ...preferences });
  await f.send("product.purge",{ id:raw.id,confirmation:"PURGE" });expect((await f.life()).products).toEqual([]);
 },30000);
 it("names a meal's template snapshot before a product purge and purges after an explicit unlink",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:null,unit:"g" }] }),d=demand();
  await f.send("meal.preferences.save",{ ...preferences,demands:[d] });const p=await f.send("meal.proposal.create",{ start:date,end:date });
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:true,batch:null });const m=(await f.life()).meals[0];
  expect(m.consumption).toEqual([]);await f.send("meal.template.save",{ ...template,id:t.id,ingredients:[] });
  const before=(await f.snapshot()).state;
  await expect(f.send("product.purge",{ id:raw.id,confirmation:"PURGE" })).rejects.toMatchObject({ code:"product_dependency",message:expect.stringContaining("の定番記録") });
  expect((await f.snapshot()).state).toEqual(before);
  await f.send("meal.template.unlink",{ id:m.id });await f.send("product.purge",{ id:raw.id,confirmation:"PURGE" });expect((await f.life()).products).toEqual([]);
 },30000);
 it("restoring an older linked snapshot after a product purge unlinks the meal instead of refusing the backup",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:null,unit:"g" }] }),d=demand();
  await f.send("meal.preferences.save",{ ...preferences,demands:[d] });const p=await f.send("meal.proposal.create",{ start:date,end:date });
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:true,batch:null });await f.send("meal.template.save",{ ...template,id:t.id,ingredients:[] });
  const old=await service.exportData(f.owner,now),m=(await f.life()).meals[0];
  await f.send("meal.template.unlink",{ id:m.id });await f.send("product.purge",{ id:raw.id,confirmation:"PURGE" });
  await service.restore(f.owner,old,randomUUID(),(await f.snapshot()).state.revision,now);
  const l=await f.life();expect(l.products).toEqual([]);expect(l.meal_templates!.map(i=>i.id)).toEqual([t.id]);expect(l.meals[0]).toMatchObject({ id:m.id,template_id:null,template_snapshot:null,demand_id:null });
 },30000);
 it("refuses a product unit change while an adopted meal snapshot still records the old unit",async()=>{
  const f=fixture(),raw=await f.send("product.save",product),t=await f.send("meal.template.save",{ ...template,ingredients:[{ product_id:raw.id,quantity:null,unit:"g" }] }),d=demand();
  await f.send("meal.preferences.save",{ ...preferences,demands:[d] });const p=await f.send("meal.proposal.create",{ start:date,end:date });
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:true,batch:null });await f.send("meal.template.save",{ ...template,id:t.id,ingredients:[] });
  await expect(f.send("product.save",{ ...product,id:raw.id,unit:"kg" })).rejects.toMatchObject({ code:"meal_planning_conflict",message:expect.stringContaining("食事の定番記録") });
  await f.send("meal.template.unlink",{ id:(await f.life()).meals[0].id });await f.send("product.save",{ ...product,id:raw.id,unit:"kg" });expect((await f.life()).products[0].unit).toBe("kg");
 },30000);
 it("rejects a backup whose meal-planning ID collides with a payment plan ID",async()=>{
  const f=fixture(),t=await f.send("meal.template.save",template);
  const plan=await f.send("payment.plan.save",{ title:"合成予定",due_on:date,amount:1000,kind:"expense",currency:"JPY",category:"housing",store:"合成先",source:"synthetic invoice" });
  const bundle=await service.exportData(f.owner,now);bundle.state.lifestyle!.meal_templates!.find(i=>i.id===t.id)!.id=plan.id!;
  await expect(service.restore(f.owner,rehash(bundle),randomUUID(),(await f.snapshot()).state.revision,now)).rejects.toMatchObject({ code:"invalid_backup" });
 },30000);
 it("strict lifecycle verifies old hashes before normalization, restores links, purges deleted template snapshots and clears",async()=>{
  const f=fixture(),t=await f.send("meal.template.save",template),d=demand();await f.send("meal.preferences.save",{ ...preferences,demands:[d] });const p=await f.send("meal.proposal.create",{ start:date,end:date });await f.send("meal.proposal.adopt",{ id:p.id,template_id:t.id,demand_ids:[d.id],confirm_unknowns:false,batch:null });
  const old=await service.exportData(f.owner,now);await expect(f.send("meal.template.delete",{ id:t.id })).rejects.toMatchObject({ code:"meal_planning_conflict" });
  const m=(await f.life()).meals[0];await f.send("meal.template.unlink",{ id:m.id });await f.send("meal.template.delete",{ id:t.id });await service.restore(f.owner,old,randomUUID(),(await f.snapshot()).state.revision,now);
  const restored=await f.life();expect(restored.meal_templates).toEqual([]);expect(restored.meal_proposals).toEqual([]);expect(restored.meals[0]).toMatchObject({ title:template.name,template_id:null,template_snapshot:null });
  const legacy=await service.exportData(f.owner,now);for(const key of ["meal_templates","meal_preferences","meal_tradeoffs","replenishment_rules","meal_proposals","meal_preparations"] as const) delete legacy.state.lifestyle[key];rehash(legacy);await expect(service.restore(randomUUID(),legacy,randomUUID(),0,now)).resolves.toBeDefined();
  const tampered=structuredClone(legacy);tampered.state.lifestyle.meal_templates=[];await expect(service.restore(randomUUID(),tampered,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  await f.send("data.clear",{ confirmation:"DELETE" });expect((await f.life()).meal_templates).toEqual([]);expect((await f.life()).meal_preparations).toEqual([]);await f.send("meal.save",meal);expect((await f.life()).meals).toHaveLength(1);
 },30000);
 it("judges inventory confirmation on the owner-local day for Asia/Tokyo and keeps portable proposal evidence",async()=>{
  const f=fixture(), stale="在庫確認が古いため再確認が必要";
  // 2026-10-04T16:00Z is 2026-10-05 01:00 in Tokyo (same local day); 14:59:59Z is 2026-10-04 23:59:59 (prior local day).
  const same=await f.send("product.save",{ ...product,name:"東京当日" },new Date("2026-10-04T16:00:00Z")), prior=await f.send("product.save",{ ...product,name:"東京前日" },new Date("2026-10-04T14:59:59Z"));
  const a=await f.send("meal.template.save",{ ...template,name:"当日確認",ingredients:[{ product_id:same.id,quantity:200,unit:"g" }] }), b=await f.send("meal.template.save",{ ...template,name:"前日確認",ingredients:[{ product_id:prior.id,quantity:200,unit:"g" }] });
  await f.send("meal.preferences.save",{ ...preferences,freshness_days:0 });
  const p=await f.send("meal.proposal.create",{ start:date,end:date }), saved=(await f.life()).meal_proposals!.find(i=>i.id===p.id)!;
  expect(saved).toMatchObject({ date,inputs:{ timezone:"Asia/Tokyo" } });
  const of=(id?:string)=>saved.candidates.find(c=>c.template_id===id)!;
  expect(of(a.id)).toMatchObject({ status:"recommended",unknowns:[] });expect(of(b.id).status).toBe("confirm");expect(of(b.id).unknowns).toEqual([`東京前日の${stale}`]);
  const input=mealPlanningInput((await f.snapshot()).state);input.preferences!.freshness_days=1;expect(mealCandidates(input,date).every(c=>c.status==="recommended")).toBe(true);
  const bundle=await service.exportData(f.owner,now),restored=randomUUID();await service.restore(restored,bundle,randomUUID(),0,now);
  expect((await service.snapshot(restored,now)).state.lifestyle.meal_proposals).toEqual([saved]);
  const utc=structuredClone(bundle);utc.state.lifestyle.meal_proposals![0].inputs.timezone="UTC";rehash(utc);await expect(service.restore(randomUUID(),utc,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  // Pre-timezone snapshots: hash is checked as written, then the unverifiable derived proposal is discarded, not reinterpreted.
  const legacy=structuredClone(bundle);delete (legacy.state.lifestyle.meal_proposals![0].inputs as Partial<MealPlanningInput>).timezone;
  await expect(service.restore(randomUUID(),legacy,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  const owner=randomUUID();await service.restore(owner,rehash(legacy),randomUUID(),0,now);const life=(await service.snapshot(owner,now)).state.lifestyle;
  expect(life.meal_proposals).toEqual([]);expect(life.meal_templates!.map(t=>t.id).sort()).toEqual([a.id,b.id].sort());expect(life.products).toHaveLength(2);
 },30000);
 it("uses a negative-offset owner timezone for the proposal date and confirmation day",async()=>{
  const f=fixture(), state=(await f.snapshot()).state;
  await f.send("settings.update",{ timezone:"America/Los_Angeles",notification_settings:state.notification_settings });
  // now is 2026-10-04 18:00 in Los Angeles. 06:00Z is 2026-10-03 23:00 there even though its UTC date equals the proposal date.
  const prior=await f.send("product.save",{ ...product,name:"西前日" },new Date("2026-10-04T06:00:00Z")), same=await f.send("product.save",{ ...product,name:"西当日" },new Date("2026-10-04T08:00:00Z"));
  const a=await f.send("meal.template.save",{ ...template,name:"前日",ingredients:[{ product_id:prior.id,quantity:200,unit:"g" }] }), b=await f.send("meal.template.save",{ ...template,name:"当日",ingredients:[{ product_id:same.id,quantity:200,unit:"g" }] });
  const d=demand("2026-10-04");await f.send("meal.preferences.save",{ ...preferences,freshness_days:0,demands:[d] });
  const p=await f.send("meal.proposal.create",{ start:"2026-10-04",end:"2026-10-04" }), saved=(await f.life()).meal_proposals!.find(i=>i.id===p.id)!;
  expect(saved).toMatchObject({ date:"2026-10-04",inputs:{ timezone:"America/Los_Angeles" } });
  expect(saved.candidates.map(c=>[c.template_id,c.status])).toEqual([[b.id,"recommended"],[a.id,"confirm"]]);expect(saved.candidates[1].unknowns).toEqual(["西前日の在庫確認が古いため再確認が必要"]);
  const bundle=await service.exportData(f.owner,now);await expect(service.restore(randomUUID(),bundle,randomUUID(),0,now)).resolves.toBeDefined();
  const tokyo=structuredClone(bundle);tokyo.state.lifestyle.meal_proposals![0].inputs.timezone="Asia/Tokyo";rehash(tokyo);await expect(service.restore(randomUUID(),tokyo,randomUUID(),0,now)).rejects.toMatchObject({ code:"invalid_backup" });
  await f.send("meal.proposal.adopt",{ id:p.id,template_id:b.id,demand_ids:[d.id],confirm_unknowns:false,batch:null });expect((await f.life()).meals.map(m=>m.date)).toEqual(["2026-10-04"]);
 },30000);
 it("indexes a large synthetic set once with exact ranks, counts, first tradeoff and Q/D/R/S demand dedupe",()=>{
  const G=["fish","meat","soy","vegetables"] as const, id=(kind:string,n:number)=>`${kind}-${String(n).padStart(5,"0")}`, at=now.toISOString();
  const products:Product[]=Array.from({ length:10000 },(_,k)=>({ id:id("p",k),version:1,name:`合成${k}`,unit:"g",quantity:k===150?null:k%9,expiry:k<100?`2026-10-${10+k%10}`:"2026-12-31",threshold:0,confirmed_at:at,kind:"ingredient",quantity_level:k===150?"low":"unknown",expiry_uncertain:false }));
  const templates:MealTemplate[]=Array.from({ length:1000 },(_,i)=>({ id:id("t",i),version:1,name:`定番${i}`,source:"home",mode:"direct",ingredients:[{ product_id:id("p",i%100),unit:"g",quantity:1 }],yield_servings:1,preparation_minutes:10+i%3,cost:{ amount:100,currency:"JPY",scope:"材料一式",servings:1,basis:"合成" },food_groups:i%5===0?null:[G[i%4]],equipment:[],confirmed_at:at }));
  const base={ version:1,slot:"lunch" as const,title:"合成",source:"home" as const,nutrition:meal.nutrition,consumption:[] };
  // Each recent meal repeats its group tag; even meals add the next group, so fish/soy 2500 and meat/vegetables 5000 meals.
  const meals:Meal[]=[...Array.from({ length:10000 },(_,j):Meal=>({ ...base,id:id("m",j),date,status:"eaten",template_id:j<6000?id("t",j%300):null,tags:[G[j%4],G[j%4],"合成タグ",...(j%2===0?[G[(j+1)%4]]:[])] })),
   ...Array.from({ length:2000 },(_,j):Meal=>({ ...base,id:id("o",j),date:"2026-09-01",status:"eaten",template_id:id("t",999),tags:["fish"] })),
   ...Array.from({ length:500 },(_,j):Meal=>({ ...base,id:id("q",j),date,status:"planned",template_id:id("t",998),demand_id:id("d",j%250),tags:["fish"],consumption:[{ product_id:id("p",100+j%250%50),quantity:1 }] }))];
  const rule=(name:string,baseline:number,alternate:number,minimum:number,priority:number,enabled=true):MealTradeoff=>({ id:name,version:1,name,baseline_id:id("t",baseline),alternate_id:id("t",alternate),minimum_saved_minutes:minimum,maximum_extra_cost:0,priority,enabled,confirmed_at:at });
  const shopping:ShoppingItem[]=[...Array.from({ length:20 },(_,n):ShoppingItem=>({ id:id("s",100+n),version:1,product_id:id("p",100+n),quantity:99,status:"needed",expense_id:null })),{ id:"s-duplicate",version:1,product_id:id("p",100),quantity:1,status:"needed",expense_id:null },
   ...Array.from({ length:10000 },(_,k):ShoppingItem=>({ id:id("b",k),version:1,product_id:id("p",k),quantity:1,status:"purchased",expense_id:null }))];
  const input:MealPlanningInput={ timezone:"Asia/Tokyo",templates,products,meals,expenses:[],shopping,cooking:[],preparations:[],work_schedule:emptyWorkSchedule(),
   preferences:{ ...preferences,version:1,confirmed_at:at,recent_days:7,maximum_minutes:11,freshness_days:30,group_intentions:[{ group:"meat",intent:"decrease" },{ group:"fish",intent:"maintain" }] },
   // Enabled order is r-a (not satisfied), r-b (wins), r-c; disabled r-0 would otherwise win first.
   tradeoffs:[rule("r-c",4,3,0,1),rule("r-b",1,3,1,0),rule("r-a",1,3,2,0),rule("r-0",4,6,0,0,false)],
   replenishment_rules:Array.from({ length:51 },(_,n)=>({ id:id("r",n),version:1,product_id:id("p",100+n),unit:"g",reorder_point:2,target_quantity:6,confirmed_at:at })) };
  const frozen=structuredClone(input), candidates=mealCandidates(input,date);
  const groups={ fish:2500,meat:5000,soy:2500,vegetables:5000 }, rank={ recommended:0,confirm:1,excluded:2 };
  const expected=templates.map((t,i)=>{ const g=t.food_groups?.[0], k=i%100;
   return { template_id:t.id,status:i%3===2?"excluded" as const:i%5===0?"confirm" as const:"recommended" as const,closest_expiry:k%9>0?products[k].expiry:null,recent_template_meals:i<300?20:0,recent_group_meals:g?groups[g]:0,history_unlinked:4000,group_preference:g==="meat"?1:g==="fish"?2500:0,minutes:10+i%3,tradeoff:i===3 }; });
  const order=[...expected].sort((a,b)=>rank[a.status]-rank[b.status]||Number(b.tradeoff)-Number(a.tradeoff)||(a.closest_expiry??"9999").localeCompare(b.closest_expiry??"9999")||a.recent_template_meals-b.recent_template_meals||a.group_preference-b.group_preference||a.recent_group_meals-b.recent_group_meals||a.minutes-b.minutes||a.template_id.localeCompare(b.template_id));
  expect(candidates.map(c=>c.template_id)).toEqual(order.map(e=>e.template_id));expect(candidates[0].template_id).toBe(id("t",3));
  expect(candidates.map(c=>({ template_id:c.template_id,status:c.status,closest_expiry:c.closest_expiry,recent_template_meals:c.recent_template_meals,recent_group_meals:c.recent_group_meals,history_unlinked:c.history_unlinked,group_preference:c.group_preference }))).toEqual(order.map(({ minutes:_m,tradeoff:_t,...e })=>e));
  expect(["recommended","confirm","excluded"].map(s=>candidates.filter(c=>c.status===s).length)).toEqual([534,133,333]);
  expect(candidates.filter(c=>c.tradeoff).map(c=>[c.template_id,c.tradeoff!.rule_id,c.tradeoff!.saved_minutes,c.tradeoff!.extra_cost])).toEqual([[id("t",3),"r-b",1,0]]);
  expect(candidates.find(c=>c.template_id===id("t",1))!.reasons).toContain("直近7日: 同一定番20食・食品群重複5000食・定番リンクなし4000食。記録上の比較であり未記録は不明");
  expect(candidates.find(c=>c.template_id===id("t",0))!.unknowns).toEqual(["食品群は未確認"]);
  const replenishment=replenishmentCandidates(input,date,date);expect(replenishment).toHaveLength(10000);
  expect(replenishment.map(({ reasons:_r,...c })=>c)).toEqual(products.map((p,k)=>{
   const Q=p.quantity, demanded=k>=100&&k<150, ruled=k>=100&&k<=150, D=demanded?5:0, T=Q===null?null:ruled&&Q-D<=2?6:0;
   return { product_id:p.id,unit:"g",Q,D,R:ruled?2:null,S:ruled?6:null,T,quantity:Q===null||T===null?null:Math.max(0,Math.max(D,T)-Q),existing_id:k>=100&&k<120?id("s",k):null,existing_quantity:k>=100&&k<120?99:null,demand_ids:demanded?[0,1,2,3,4].map(n=>id("d",k-100+50*n)):[] };
  }));
  expect(replenishment[100].reasons).toContain("既存の本人入力99gを維持。差分は採用前に確認");
  // Indexes are per call: the input is untouched and a changed input is counted afresh.
  expect(()=>mealCandidates({ ...input,timezone:undefined as unknown as string },date)).toThrow(expect.objectContaining({ code:"invalid_timezone" }));
  expect(input).toEqual(frozen);const changed=structuredClone(input);changed.meals[0].template_id=null;
  expect(mealCandidates(changed,date).find(c=>c.template_id===id("t",0))).toMatchObject({ recent_template_meals:19,history_unlinked:4001 });
  expect(mealCandidates(input,date).find(c=>c.template_id===id("t",0))).toMatchObject({ recent_template_meals:20,history_unlinked:4000 });
 },30000);
});
