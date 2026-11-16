// 攻略本（三層顧客価格モデル版）の裏付け。
// 操作する1社の意思決定だけを機械的に変え、他4社は Standard AI のまま 32Q 回す。
// エンジンのパラメータ・計算式は一切変更しない。
import { CompanyLabConfig, CompanyDecisionInput, CompanyOwnState } from "../app/lib/v2/companyLab/types";
import { runCompanyLabWithAutoPolicyForAllCompanies } from "../app/lib/v2/companyLab/runner";
import { createStandardAiProvider } from "../app/lib/v2/companyLab/standardAi/policy";
import { resolveEvaluationHistory } from "../app/lib/v2/companyLab/evaluation/evaluationHistory";
import { computeCompanyEvaluationSnapshot } from "../app/lib/v2/companyLab/evaluation/evaluationSemantics";
import { computeMaxDividendUsd } from "../app/lib/v2/finance/dividend";
import type { CompanyId } from "../app/lib/v2/sales/types";
import type { CapitalProjectType } from "../app/lib/v2/capex/types";
import { ratio } from "../app/lib/v2/core/units";

const TURNS = 32;
const SEEDS = (process.env.SEEDS ?? "management-console-32q,sg-seed-02,sg-seed-03").split(",");
const SCENARIO = "dynamic-scenario-2";
const SALES_MODEL = "tiered-v200-crowding-v1";

type Mutator = (d: CompanyDecisionInput, own: CompanyOwnState, turn: number) => CompanyDecisionInput;

const price = (d: CompanyDecisionInput, delta: number): CompanyDecisionInput => ({
  ...d,
  salesPlans: d.salesPlans.map((p) => ({ ...p, priceAdjustmentUsdPerHosoEqKg: p.priceAdjustmentUsdPerHosoEqKg + delta })),
});
const priceBy = (d: CompanyDecisionInput, f: (market: string, product: string) => number): CompanyDecisionInput => ({
  ...d,
  salesPlans: d.salesPlans.map((p) => ({
    ...p,
    priceAdjustmentUsdPerHosoEqKg: p.priceAdjustmentUsdPerHosoEqKg + f(String(p.market), String(p.product)),
  })),
});
const overtime = (d: CompanyDecisionInput, rate: number): CompanyDecisionInput => ({
  ...d,
  workerAssignments: d.workerAssignments.map((w) => ({ ...w, overtimeRate: ratio(rate) })),
});
const temps = (d: CompanyDecisionInput, share: number): CompanyDecisionInput => ({
  ...d,
  workerAssignments: d.workerAssignments.map((w) => ({ ...w, temporaryHeadcount: Math.round(w.regularHeadcount * share) })),
});
const propose = (d: CompanyDecisionInput, turn: number, at: number, types: CapitalProjectType[]): CompanyDecisionInput =>
  turn !== at
    ? d
    : {
        ...d,
        capexDecision: {
          ...d.capexDecision,
          newProjectProposals: [...d.capexDecision.newProjectProposals, ...types.map((projectType) => ({ projectType }))],
        },
      };
const noDiv = (d: CompanyDecisionInput): CompanyDecisionInput => ({
  ...d,
  dividendDecision: { dividendAmountUsd: 0 },
  annualDividendSettlement: d.annualDividendSettlement ? { ...d.annualDividendSettlement, payoutRatio: 0 } : undefined,
});

const VARIANTS: Record<string, Mutator> = {
  "BASE（AIのまま）": (d) => d,

  // --- 価格の刻みを細かく見る ---
  "価格 +0.40": (d) => price(d, 0.4),
  "価格 +0.50": (d) => price(d, 0.5),
  "価格 +0.60": (d) => price(d, 0.6),
  "価格 +0.70": (d) => price(d, 0.7),
  "価格 +0.80": (d) => price(d, 0.8),
  "価格 +0.90": (d) => price(d, 0.9),

  // --- 市場ごとに変える ---
  "価格 JP/EUだけ+0.9、他+0.4": (d) => priceBy(d, (m) => (m === "JP" || m === "EU" ? 0.9 : 0.4)),
  "価格 OTHERだけ0、他+0.6": (d) => priceBy(d, (m) => (m === "OTHER" ? 0 : 0.6)),
  "価格 CN/OTHERだけ+0.2、他+0.8": (d) => priceBy(d, (m) => (m === "CN" || m === "OTHER" ? 0.2 : 0.8)),

  // --- 商品ごとに変える ---
  "価格 VAPだけ+1.2、他+0.6": (d) => priceBy(d, (_m, p) => (p === "vap" ? 1.2 : 0.6)),
  "価格 HOSOだけ+0.6、他0": (d) => priceBy(d, (_m, p) => (p === "hoso" ? 0.6 : 0)),

  // --- 操業 ---
  "残業を常に30%": (d) => overtime(d, 0.3),
  "残業を常に0%": (d) => overtime(d, 0),
  "臨時工を常用の10%入れる": (d) => temps(d, 0.1),
  "臨時工を常用の30%入れる": (d) => temps(d, 0.3),

  // --- 設備投資（Standard AIは一切提案しないので、提案したらどうなるかを見る）---
  "投資 Turn2にHOSOライン増設": (d, _o, t) => propose(d, t, 2, ["hosoLineExpansion"]),
  "投資 Turn2に共通前処理増設": (d, _o, t) => propose(d, t, 2, ["commonProcessingExpansion"]),
  "投資 Turn2にVAPライン増設": (d, _o, t) => propose(d, t, 2, ["vapLineExpansion"]),
  "投資 Turn2に新工場建設": (d, _o, t) => propose(d, t, 2, ["newFactoryConstruction"]),
  "投資 Turn2に3点セット": (d, _o, t) => propose(d, t, 2, ["hosoLineExpansion", "commonProcessingExpansion", "freezingPackagingExpansion"]),
  "投資 Turn26にHOSOライン増設": (d, _o, t) => propose(d, t, 26, ["hosoLineExpansion"]),
  "投資 Turn2に排水・環境設備": (d, _o, t) => propose(d, t, 2, ["environmentalEquipment"]),
  "投資 Turn2に品質管理設備": (d, _o, t) => propose(d, t, 2, ["qualityControlEquipment"]),

  // --- 合わせ技（積み上げて効果が重なるかを見る）---
  "積み上げ1: 価格+0.5": (d) => price(d, 0.5),
  "積み上げ2: ＋残業0%": (d) => overtime(price(d, 0.5), 0),
  "積み上げ3: ＋Turn2に品質管理設備": (d, _o, t) => propose(overtime(price(d, 0.5), 0), t, 2, ["qualityControlEquipment"]),
  "積み上げ4: ＋配当なし": (d, _o, t) => noDiv(propose(overtime(price(d, 0.5), 0), t, 2, ["qualityControlEquipment"])),
  "積み上げ5: ＋Turn2にVAPライン増設": (d, _o, t) =>
    noDiv(propose(overtime(price(d, 0.5), 0), t, 2, ["qualityControlEquipment", "vapLineExpansion"])),
  "品質管理設備だけをTurn2": (d, _o, t) => propose(d, t, 2, ["qualityControlEquipment"]),
  "品質管理設備をTurn2とTurn10": (d, _o, t) =>
    propose(propose(d, t, 2, ["qualityControlEquipment"]), t, 10, ["qualityControlEquipment"]),

  // --- 旧・合わせ技 ---
  "合わせ技: 価格+0.6 ＋ 配当なし": (d) => noDiv(price(d, 0.6)),
  "合わせ技: 価格+0.6 ＋ 配当なし ＋ Turn2に3点セット": (d, _o, t) =>
    propose(noDiv(price(d, 0.6)), t, 2, ["hosoLineExpansion", "commonProcessingExpansion", "freezingPackagingExpansion"]),
};

function runVariant(player: CompanyId, seed: string, mutate: Mutator) {
  const config: CompanyLabConfig = { scenarioId: SCENARIO, mode: "canonical", seed, turns: TURNS, salesModelId: SALES_MODEL as never };
  const { provider } = createStandardAiProvider();
  const result = runCompanyLabWithAutoPolicyForAllCompanies(config, (f, own, pub, period, turn) => {
    const d = provider(f, own, pub, period, turn);
    return f.companyId === player ? mutate(d, own, turn) : d;
  });
  const history = resolveEvaluationHistory({ stateHistory: result.history });
  const s = computeCompanyEvaluationSnapshot(history, player, TURNS);
  return {
    tsv: s.totalShareholderValueUsd ?? 0,
    cf: s.currentCompanyValue.normalizedQuarterlyCashFlowUsd ?? 0,
    rev: s.kpis.cumulativeRevenueUsd,
    margin: s.kpis.averageOperatingMarginRatio ?? 0,
    distress: s.kpis.distressTurnCount,
  };
}

const M = (v: number, w = 9) => (v / 1e6).toFixed(1).padStart(w);
const PLAYER = (process.env.PLAYER ?? "BAL") as unknown as CompanyId;

console.log(`=== 攻略本・三層顧客価格モデル（${SCENARIO} / ${SALES_MODEL}）/ 操作社=${PLAYER} / 32Q / 3シード平均 ===\n`);
const names = Object.keys(VARIANTS);
const res: Record<string, ReturnType<typeof runVariant>[]> = {};
for (const n of names) res[n] = SEEDS.map((seed) => runVariant(PLAYER, seed, VARIANTS[n]));
const avg = (n: string, pick: (r: ReturnType<typeof runVariant>) => number) => res[n].reduce((s, r) => s + pick(r), 0) / res[n].length;
const base = avg(names[0], (r) => r.tsv);

console.log("やり方                                        TSV(M)   BASE比(M)  BASE比(%)  直近3Q営業CF(M) 累計売上(M) 営業利益率 危険Turn");
for (const n of names) {
  const t = avg(n, (r) => r.tsv);
  console.log(
    `${n.padEnd(44)}${M(t)}${M(t - base, 11)}${(((t - base) / base) * 100).toFixed(1).padStart(10)}%` +
      `${M(avg(n, (r) => r.cf), 16)}${M(avg(n, (r) => r.rev), 12)}${(avg(n, (r) => r.margin) * 100).toFixed(1).padStart(10)}%` +
      `${avg(n, (r) => r.distress).toFixed(1).padStart(9)}`
  );
}

// 5社それぞれで「価格+0.6」が効くかどうか
if (process.env.ALLCO) {
  console.log("\n=== 5社それぞれで「価格 +0.60」をやったときのTSV ===");
  console.log("会社    BASE(M)   +0.60(M)   差(M)    差(%)");
  for (const c of ["BAL", "MASS", "JPQ", "VAP", "CONSV"] as unknown as CompanyId[]) {
    const b = SEEDS.map((s) => runVariant(c, s, (d) => d)).reduce((a, r) => a + r.tsv, 0) / SEEDS.length;
    const p = SEEDS.map((s) => runVariant(c, s, (d) => price(d, 0.6))).reduce((a, r) => a + r.tsv, 0) / SEEDS.length;
    console.log(`${String(c).padEnd(7)}${M(b, 9)}${M(p, 11)}${M(p - b, 9)}${(((p - b) / b) * 100).toFixed(1).padStart(9)}%`);
  }
}
