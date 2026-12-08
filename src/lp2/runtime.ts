import { Lp2SettingsService } from "./settings";
import { Lp2PurchaseReconciliationService } from "./purchase-reconciliation";
import { Lp2IngestionService } from "./ingestion";
import { Lp2HouseholdConsumptionService } from "./household-consumption";
import { Lp2FoodService } from "./food";
import { Lp2FinanceService } from "./finance";
import { Lp2ProductService } from "./products";
import { Lp2WardrobeService } from "./wardrobe";
import { Lp2OwnedItemService } from "./owned-items";
import { Lp2LearningService } from "./learning";
import { Lp2WorkService } from "./work";
import { Lp2ExerciseService } from "./exercise";
import { Lp2HealthService } from "./health";
import { Lp2GoalService } from "./goals";
import { Lp2ProcedureService } from "./procedures";
import pg from "pg";
import { DomainError } from "@/contracts/domain";
import { postgresPoolConfig } from "@/platform/database/connection";
import { PgLp2Store } from "./store";
import { Lp2Service } from "./service";
import { Lp2ActivityService } from "./activity";
import { Lp2ScheduleService } from "./schedule";
import { Lp2TimelineService } from "./timeline";
import { Lp2ContextService } from "./contexts";
import { Lp2TaskService } from "./tasks";
import { Lp2HouseholdService } from "./household";
import { Lp2InventoryService } from "./inventory";
import { Lp2AiContextService } from "./ai-context";
import { Lp2AiWorkerCredentials } from "./ai-worker";
import { Lp2DiaryIngestionService } from "./diary-ingestion";

type Runtime = Promise<{ diaryIngestion: Lp2DiaryIngestionService; aiContext: Lp2AiContextService; aiWorker: Lp2AiWorkerCredentials; purchaseReconciliation: Lp2PurchaseReconciliationService; ingestion: Lp2IngestionService; settings: Lp2SettingsService; householdConsumption: Lp2HouseholdConsumptionService; food: Lp2FoodService; finance: Lp2FinanceService; products: Lp2ProductService; wardrobe: Lp2WardrobeService; ownedItems: Lp2OwnedItemService; learning: Lp2LearningService; work: Lp2WorkService; store: PgLp2Store; service: Lp2Service; activities: Lp2ActivityService; schedules: Lp2ScheduleService; timeline: Lp2TimelineService; contexts: Lp2ContextService; tasks: Lp2TaskService; goals: Lp2GoalService; procedures: Lp2ProcedureService; health: Lp2HealthService; exercise: Lp2ExerciseService; household: Lp2HouseholdService; inventory: Lp2InventoryService }>;
const cache = globalThis as typeof globalThis & { lp2Runtime?: Runtime };
/**
 * Production shares the legacy DATABASE_URL (its own lp2 schema) and the same verified-TLS checks.
 * Development and LIFEPILOT_LOCAL_ONLY builds stay on a dedicated loopback lifepilot_lp2_ database.
 */
function lp2PoolConfig(): pg.PoolConfig {
  if (process.env.NODE_ENV === "production" && process.env.LIFEPILOT_LOCAL_ONLY !== "1") {
    const value = process.env.DATABASE_URL;
    if (!value) throw new DomainError("LP2_SETUP_REQUIRED", "本番のデータベース（DATABASE_URL）を設定してください。", 503);
    // The checks name parameters only; the URL holds the password.
    try { return postgresPoolConfig(value); }
    catch (error) { throw new DomainError("LP2_DATABASE_REJECTED", `本番のデータベース接続の設定を確認してください。${error instanceof Error ? error.message : ""}`, 503); }
  }
  const value = process.env.LIFEPILOT_LP2_DATABASE_URL;
  if (!value) throw new DomainError("LP2_SETUP_REQUIRED", "LP2のローカル検証用データベースを設定してください。", 503);
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.startsWith('/lifepilot_lp2_')) {
    throw new DomainError("LP2_DATABASE_REJECTED", "LP2専用のローカルデータベースを指定してください。", 503);
  }
  return { connectionString: value, max: 5 };
}
export function getLp2Runtime() {
  if (!cache.lp2Runtime) {
    cache.lp2Runtime = (async () => {
      const store = new PgLp2Store(new pg.Pool(lp2PoolConfig()));
      try { await store.initialize(); }
      catch (error) { await store.close(); throw error; }
      const ingestion = new Lp2IngestionService(store);
      return { diaryIngestion: new Lp2DiaryIngestionService(store, ingestion), aiContext: new Lp2AiContextService(store), aiWorker: new Lp2AiWorkerCredentials(store), purchaseReconciliation: new Lp2PurchaseReconciliationService(store), ingestion, settings: new Lp2SettingsService(store), householdConsumption: new Lp2HouseholdConsumptionService(store), food: new Lp2FoodService(store), finance: new Lp2FinanceService(store), products: new Lp2ProductService(store), wardrobe: new Lp2WardrobeService(store), ownedItems: new Lp2OwnedItemService(store), learning: new Lp2LearningService(store), work: new Lp2WorkService(store), store, service: new Lp2Service(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store), timeline: new Lp2TimelineService(store), contexts: new Lp2ContextService(store), tasks: new Lp2TaskService(store), goals: new Lp2GoalService(store), procedures: new Lp2ProcedureService(store), health: new Lp2HealthService(store), exercise: new Lp2ExerciseService(store), household: new Lp2HouseholdService(store), inventory: new Lp2InventoryService(store) };
    })().catch(error => { cache.lp2Runtime = undefined; throw error; });
  }
  return cache.lp2Runtime;
}
