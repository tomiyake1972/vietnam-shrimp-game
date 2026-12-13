// 攻略本の裏付け用: baseline 32Q を Standard AI 5社で回し、TSVとその内訳、
// および各社の経営実態を実測する。パラメータの上書きは一切しない。
import { CompanyLabConfig } from "../app/lib/v2/companyLab/types";
import { runCompanyLabWithAutoPolicyForAllCompanies } from "../app/lib/v2/companyLab/runner";
import { createStandardAiProvider } from "../app/lib/v2/companyLab/standardAi/policy";
import { resolveEvaluationHistory } from "../app/lib/v2/companyLab/evaluation/evaluationHistory";
import { computeAllCompaniesEvaluationSnapshot, rankCompaniesByTotalShareholderValue } from "../app/lib/v2/companyLab/evaluation/evaluationSemantics";
import type { CompanyId } from "../app/lib/v2/sales/types";
import { unwrapUnit } from "../app/lib/v2/core/units";
import { unwrapUsd } from "../app/lib/v2/finance/types";

const TURNS = 32;
const COMPANIES = ["BAL", "CONSV", "JPQ", "MASS", "VAP"] as unknown as CompanyId[];
const SEEDS = (process.env.SEEDS ?? "management-console-32q,sg-seed-02,sg-seed-03").split(",");

const m = (v: number | null | undefined, w = 9) => (v === null || v === undefined ? "－".padStart(w) : (v / 1e6).toFixed(1).padStart(w));

for (const seed of SEEDS) {
  const config: CompanyLabConfig = {
    scenarioId: process.env.SCENARIO ?? "baseline",
    mode: "canonical",
    seed,
    turns: TURNS,
    ...(process.env.SALES_MODEL ? { salesModelId: process.env.SALES_MODEL as never } : {}),
  };
  const { provider } = createStandardAiProvider();
  const result = runCompanyLabWithAutoPolicyForAllCompanies(config, provider);
  const history = resolveEvaluationHistory({ stateHistory: result.history });
  const snaps = computeAllCompaniesEvaluationSnapshot(history, COMPANIES, TURNS);

  console.log(`\n=== seed=${seed} / baseline / 32Q / 全社 Standard AI ===`);
  console.log("会社     TSV(M)  配当価値(M) 会社価値(M)  事業価値(M)   現金(M)   負債(M) 累計配当(M) 直近3Q営業CF平均(M) 累計売上(M) 累計営業利益(M) 平均営業利益率");
  for (const s of rankCompaniesByTotalShareholderValue(snaps)) {
    const b = s.currentCompanyValue;
    const k = s.kpis;
    console.log(
      `${String(s.companyId).padEnd(6)}${m(s.totalShareholderValueUsd, 9)}${m(s.currentDividendValueUsd, 11)}${m(b.currentCompanyValueUsd, 12)}` +
        `${m(b.enterpriseValueUsd, 13)}${m(b.cashUsd, 10)}${m(b.debtUsd, 10)}${m(k.cumulativeDividendUsd, 11)}${m(b.normalizedQuarterlyCashFlowUsd, 20)}` +
        `${m(k.cumulativeRevenueUsd, 12)}${m(k.cumulativeOperatingProfitUsd, 16)}` +
        `${k.averageOperatingMarginRatio === null ? "    －" : `${(k.averageOperatingMarginRatio * 100).toFixed(1).padStart(14)}%`}`
    );
  }

  // 主要Turnの実態
  console.log("\n  Turn別の実態（売上M / 営業利益M / 現金M / 借入M / 生産t / 成約t / 稼働率）");
  for (const turn of [1, 8, 16, 24, 32]) {
    const rec = result.history.find((h) => h.turn === turn);
    if (!rec) continue;
    for (const c of COMPANIES) {
      const s = rec.companySummaries.find((x) => x.companyId === c);
      const f = rec.financialResults.find((x) => x.companyId === c);
      if (!s || !f) continue;
      const prod = unwrapUnit(s.hosoProduced) + unwrapUnit(s.pdProduced) + unwrapUnit(s.vapProduced);
      console.log(
        `   Q${String(turn).padStart(2)} ${String(c).padEnd(6)}${m(unwrapUsd(f.profitAndLoss.netRevenue), 8)}${m(unwrapUsd(f.profitAndLoss.operatingProfit), 10)}` +
          `${m(unwrapUsd(f.balanceSheet.cash), 9)}${m(unwrapUsd(f.balanceSheet.shortTermLoans) + unwrapUsd(f.balanceSheet.longTermLoans), 9)}` +
          `${Math.round(prod).toLocaleString().padStart(9)}${Math.round(unwrapUnit(s.newContractedQuantity)).toLocaleString().padStart(9)}` +
          `${(unwrapUnit(s.equipmentUtilizationRate) * 100).toFixed(0).padStart(7)}%`
      );
    }
  }
}
