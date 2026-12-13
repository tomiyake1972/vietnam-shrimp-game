// 攻略本の裏付け用: 1社（既定 BAL）の意思決定だけを機械的に変えて、
// 32Q後のTSVがどれだけ動くかを実測する。
// 他4社は Standard AI のまま。エンジンのパラメータ・計算式は一切変更しない。
import { CompanyLabConfig, CompanyDecisionInput, CompanyOwnState } from "../app/lib/v2/companyLab/types";
import { runCompanyLabWithAutoPolicyForAllCompanies } from "../app/lib/v2/companyLab/runner";
import { createStandardAiProvider } from "../app/lib/v2/companyLab/standardAi/policy";
import { resolveEvaluationHistory } from "../app/lib/v2/companyLab/evaluation/evaluationHistory";
import { computeCompanyEvaluationSnapshot } from "../app/lib/v2/companyLab/evaluation/evaluationSemantics";
import { computeMaxDividendUsd } from "../app/lib/v2/finance/dividend";
import type { CompanyId } from "../app/lib/v2/sales/types";
import { unwrapUnit, hosoEqTons } from "../app/lib/v2/core/units";

const TURNS = 32;
const PLAYER = (process.env.PLAYER ?? "BAL") as unknown as CompanyId;
const SEEDS = (process.env.SEEDS ?? "management-console-32q,sg-seed-02,sg-seed-03").split(",");

type Mutator = (d: CompanyDecisionInput, own: CompanyOwnState, turn: number) => CompanyDecisionInput;

const scaleProduct = (d: CompanyDecisionInput, from: "hoso" | "pd" | "vap", to: "hoso" | "pd" | "vap", ratio: number): CompanyDecisionInput => {
  let moved = 0;
  const plans = d.salesPlans.map((p) => {
    if (p.product !== from) return p;
    const q = unwrapUnit(p.desiredQuantity);
    const cut = q * ratio;
    moved += cut;
    return { ...p, desiredQuantity: hosoEqTons(Math.max(0, q - cut)) };
  });
  const targets = plans.filter((p) => p.product === to);
  const base = targets.reduce((s, p) => s + unwrapUnit(p.desiredQuantity), 0);
  const out = plans.map((p) => {
    if (p.product !== to) return p;
    const q = unwrapUnit(p.desiredQuantity);
    const share = base > 0 ? q / base : 1 / Math.max(1, targets.length);
    return { ...p, desiredQuantity: hosoEqTons(q + moved * share) };
  });
  return { ...d, salesPlans: out };
};

const noDiv = (d: CompanyDecisionInput): CompanyDecisionInput => ({
  ...d,
  dividendDecision: { dividendAmountUsd: 0 },
  // Standard AI は Q4 に年間精算で配当する。配当性向0を明示しないと止まらない。
  annualDividendSettlement: d.annualDividendSettlement ? { ...d.annualDividendSettlement, payoutRatio: 0 } : undefined,
});

const price = (d: CompanyDecisionInput, delta: number): CompanyDecisionInput => ({
  ...d,
  salesPlans: d.salesPlans.map((p) => ({ ...p, priceAdjustmentUsdPerHosoEqKg: p.priceAdjustmentUsdPerHosoEqKg + delta })),
});

const marketsOf = (d: CompanyDecisionInput) => [...new Set(d.salesPlans.map((p) => p.market))];

// 全員を「販売希望量が最大の市場」へ寄せる
const concentrate = (d: CompanyDecisionInput): CompanyDecisionInput => {
  const total = [...new Map(d.salesPlans.map((p) => [p.market, p.salesForceHeadcount])).values()].reduce((a, b) => a + b, 0);
  const byMarket = new Map<string, number>();
  for (const p of d.salesPlans) byMarket.set(p.market, (byMarket.get(p.market) ?? 0) + unwrapUnit(p.desiredQuantity));
  let best = marketsOf(d)[0];
  for (const [mk, q] of byMarket) if (q > (byMarket.get(best) ?? -1)) best = mk as typeof best;
  return { ...d, salesPlans: d.salesPlans.map((p) => ({ ...p, salesForceHeadcount: p.market === best ? total : 0 })) };
};

// 全員を市場数で均等割りする
const spreadEven = (d: CompanyDecisionInput): CompanyDecisionInput => {
  const total = [...new Map(d.salesPlans.map((p) => [p.market, p.salesForceHeadcount])).values()].reduce((a, b) => a + b, 0);
  const mks = marketsOf(d);
  const each = Math.floor(total / mks.length);
  const extra = total - each * mks.length;
  const per = new Map(mks.map((mk, i) => [mk, each + (i < extra ? 1 : 0)]));
  const out = { ...d, salesPlans: d.salesPlans.map((p) => ({ ...p, salesForceHeadcount: per.get(p.market) ?? 0 })) };
  if (process.env.DBG) console.error("SPREAD before", JSON.stringify([...new Map(d.salesPlans.map((p) => [p.market, p.salesForceHeadcount])).entries()]), "after", JSON.stringify([...new Map(out.salesPlans.map((p) => [p.market, p.salesForceHeadcount])).entries()]));
  return out;
};

// 採用上限は max(3人, 現員の30%)。超える入力は提出時に弾かれるので、ここで丸める。
const hireCap = (own: CompanyOwnState) => Math.max(3, Math.floor(own.salesForceHiringState.headcount * 0.3));
const hire = (d: CompanyDecisionInput, own: CompanyOwnState, n: number): CompanyDecisionInput => ({
  ...d,
  salesForceHireCount: Math.min(n, hireCap(own)),
  salesForceLayoffCount: 0,
});

const VARIANTS: Record<string, Mutator> = {
  "BASE（AIのまま）": (d) => d,
  "配当: 毎期かならず上限まで出す": (d, own) => ({ ...d, dividendDecision: { dividendAmountUsd: computeMaxDividendUsd(own.financeState) } }),
  "配当: 32Qまで一度も出さない": (d) => noDiv(d),
  "配当: 前半16Qだけ上限まで出す": (d, own, t) =>
    t <= 16 ? { ...d, dividendDecision: { dividendAmountUsd: computeMaxDividendUsd(own.financeState) } } : noDiv(d),
  "配当: 後半16Qだけ上限まで出す": (d, own, t) =>
    t > 16 ? { ...d, dividendDecision: { dividendAmountUsd: computeMaxDividendUsd(own.financeState) } } : noDiv(d),
  "営業: 毎期5人ずつ採用": (d, own) => hire(d, own, 5),
  "営業: 毎期10人ずつ採用": (d, own) => hire(d, own, 10),
  "営業: 毎期20人ずつ採用": (d, own) => hire(d, own, 20),
  // 採用上限 max(3人, 現員の30%) を毎期使い切る。複利で人数が爆発する極端ケース。
  "営業: 毎期かならず採用上限いっぱい": (d, own) => {
    return { ...d, salesForceHireCount: hireCap(own), salesForceLayoffCount: 0 };
  },
  "営業: 一切採用しない": (d) => ({ ...d, salesForceHireCount: 0 }),
  "価格: 全市場で +0.15 $/kg": (d) => price(d, 0.15),
  "価格: 全市場で +0.30 $/kg": (d) => price(d, 0.3),
  "価格: 全市場で +0.60 $/kg": (d) => price(d, 0.6),
  "価格: 全市場で +1.00 $/kg": (d) => price(d, 1.0),
  "価格: 全市場で −0.30 $/kg": (d) => price(d, -0.3),
  "ミックス: HOSOの30%をVAPへ寄せる": (d) => scaleProduct(d, "hoso", "vap", 0.3),
  "ミックス: VAPの50%をHOSOへ寄せる": (d) => scaleProduct(d, "vap", "hoso", 0.5),
  "VAP開発費: 毎期50万ドル投じる": (d) => ({ ...d, vapProductDevelopmentSpendUsd: 500_000 }),
  "VAP開発費: 毎期0にする": (d) => ({ ...d, vapProductDevelopmentSpendUsd: 0 }),
  "営業配置: 一番大きい市場へ全員集中": (d) => concentrate(d),
  "営業配置: 5市場へ均等に配る": (d) => spreadEven(d),
  "財務: 一切借りない": (d) => ({ ...d, financingRequest: { ...d.financingRequest, desiredAmountUsd: 0, emergencyAcceptable: true } }),
  "財務: 余裕資金を繰上返済に回す": (d, own) => ({
    ...d,
    financingRequest: { ...d.financingRequest, desiredPrepaymentUsd: Math.max(0, Number(own.financeState.cash) * 0.3) },
  }),
};

function runVariant(seed: string, mutate: Mutator) {
  const config: CompanyLabConfig = {
    scenarioId: process.env.SCENARIO ?? "baseline",
    mode: "canonical",
    seed,
    turns: TURNS,
    ...(process.env.SALES_MODEL ? { salesModelId: process.env.SALES_MODEL as never } : {}),
  };
  const { provider } = createStandardAiProvider();
  const result = runCompanyLabWithAutoPolicyForAllCompanies(config, (f, own, pub, period, turn) => {
    const d = provider(f, own, pub, period, turn);
    return f.companyId === PLAYER ? mutate(d, own, turn) : d;
  });
  const history = resolveEvaluationHistory({ stateHistory: result.history });
  const s = computeCompanyEvaluationSnapshot(history, PLAYER, TURNS);
  const last = result.history[result.history.length - 1];
  const lastDecision = last?.decisions.find((x) => x.companyId === PLAYER);
  const endHeadcount = lastDecision
    ? [...new Map(lastDecision.salesPlans.map((p) => [p.market, p.salesForceHeadcount])).values()].reduce((a, b) => a + b, 0)
    : 0;
  return {
    endHeadcount,
    tsv: s.totalShareholderValueUsd ?? 0,
    div: s.currentDividendValueUsd,
    cv: s.currentCompanyValue.currentCompanyValueUsd ?? 0,
    ev: s.currentCompanyValue.enterpriseValueUsd ?? 0,
    cash: s.currentCompanyValue.cashUsd ?? 0,
    debt: s.currentCompanyValue.debtUsd ?? 0,
    cf: s.currentCompanyValue.normalizedQuarterlyCashFlowUsd ?? 0,
    rev: s.kpis.cumulativeRevenueUsd,
    op: s.kpis.cumulativeOperatingProfitUsd,
    margin: s.kpis.averageOperatingMarginRatio ?? 0,
    cumDiv: s.kpis.cumulativeDividendUsd,
    distress: s.kpis.distressTurnCount,
  };
}

const M = (v: number, w = 8) => (v / 1e6).toFixed(1).padStart(w);

console.log(`=== 攻略本・感度実験 / 操作する会社=${PLAYER} / baseline / 32Q / 他4社はStandard AI ===`);
console.log(`seed: ${SEEDS.join(", ")}（3シードの平均と、シードごとの値を出す）\n`);

const names = Object.keys(VARIANTS);
const perSeed: Record<string, ReturnType<typeof runVariant>[]> = {};
for (const name of names) {
  perSeed[name] = SEEDS.map((seed) => runVariant(seed, VARIANTS[name]));
}
const avg = (name: string, pick: (r: ReturnType<typeof runVariant>) => number) =>
  perSeed[name].reduce((s, r) => s + pick(r), 0) / perSeed[name].length;

const baseTsv = avg(names[0], (r) => r.tsv);
console.log("やり方                              TSV(M)   BASE比(M)  BASE比(%)  配当価値(M) 会社価値(M)  直近3Q営業CF平均(M) 累計売上(M) 営業利益率 累計配当(M) 危険Turn数 最終営業人員");
for (const name of names) {
  const t = avg(name, (r) => r.tsv);
  console.log(
    `${name.padEnd(34)}${M(t)}${M(t - baseTsv, 11)}${(((t - baseTsv) / baseTsv) * 100).toFixed(1).padStart(10)}%` +
      `${M(avg(name, (r) => r.div), 12)}${M(avg(name, (r) => r.cv), 12)}${M(avg(name, (r) => r.cf), 21)}` +
      `${M(avg(name, (r) => r.rev), 12)}${(avg(name, (r) => r.margin) * 100).toFixed(1).padStart(10)}%` +
      `${M(avg(name, (r) => r.cumDiv), 12)}${avg(name, (r) => r.distress).toFixed(1).padStart(11)}${avg(name, (r) => r.endHeadcount).toFixed(0).padStart(13)}`
  );
}

if (process.env.FULL) {
  console.log("\n--- シードごとのTSV（フル桁・USD）---");
  for (const name of names) console.log(`${name.padEnd(34)}${perSeed[name].map((r) => r.tsv.toFixed(0).padStart(14)).join("")}`);
}
console.log("\n--- シードごとのTSV(M) ---");
console.log(`やり方                              ${SEEDS.map((s) => s.padStart(12)).join("")}`);
for (const name of names) {
  console.log(`${name.padEnd(34)}${perSeed[name].map((r) => M(r.tsv, 12)).join("")}`);
}
