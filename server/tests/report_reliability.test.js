/**
 * report_reliability.test.js
 *
 * Deterministic tests for TITAN's final-report generation reliability fixes.
 * 10 tests covering: token budget, fallback routing, overflow handling,
 * cleanup logging, and env variable configuration.
 *
 * Plain-Node deterministic pattern — no test framework, no DB connection.
 * Run: node tests/report_reliability.test.js  (from server/)
 */
"use strict";

const assert = require("assert");
const fs     = require("fs");
const path   = require("path");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") {
      await r;
    }
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

const AI_SVC_PATH       = path.join(__dirname, "../src/services/ai/aiService.js");
const ENV_PATH          = path.join(__dirname, "../src/config/env.js");
const INTERVIEW_SVC_PATH = path.join(__dirname, "../src/services/interviewService.js");
const REPORT_PROMPT_PATH = path.join(__dirname, "../src/services/ai/prompts/interview/finalReport/generateFinalReport.js");

// Ensure env.js is loaded before we patch it
require(ENV_PATH);

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeOverflowError() {
  const e = new Error("Reasoning overflow");
  e.code = "AI_REASONING_OVERFLOW";
  return e;
}

function makeValidReportRaw() {
  return JSON.stringify({
    strengths: ["Strong technical foundation"],
    improvements: ["Could be more concise"],
    knowledgeGaps: [],
    recommendations: ["Practice system design"],
    technicalSummary: "Candidate demonstrated solid knowledge.",
    communicationSummary: "Answers were clear and structured.",
    progressSummary: "Good overall performance.",
    nextSteps: ["Review advanced topics"],
  });
}

async function runTests() {

  // ── Test 1: maxTokens: 4096 in generateFinalReport ───────────────────────
  test("1. generateFinalReport uses maxTokens: 4096 (source inspection)", () => {
    const src = fs.readFileSync(AI_SVC_PATH, "utf8");
    // Extract the generateFinalReport function body
    const fnStart = src.indexOf("async function generateFinalReport(");
    assert.ok(fnStart !== -1, "generateFinalReport function not found");
    // Find the next function declaration after generateFinalReport
    const fnBody = src.slice(fnStart, src.indexOf("\nasync function ", fnStart + 1) || src.length);
    assert.ok(
      fnBody.includes("maxTokens:   4096") || fnBody.includes("maxTokens: 4096"),
      "generateFinalReport must use maxTokens: 4096"
    );
    assert.ok(
      !fnBody.includes("maxTokens:   2000") && !fnBody.includes("maxTokens: 2000"),
      "generateFinalReport must NOT use maxTokens: 2000"
    );
  });

  // ── Test 2: Empty AI_REPORT_MODELS → withRetry path ─────────────────────
  test("2. Empty AI_REPORT_MODELS → withRetry fallback present (source inspection)", () => {
    const src = fs.readFileSync(AI_SVC_PATH, "utf8");
    const fnStart = src.indexOf("async function generateFinalReport(");
    const fnBody = src.slice(fnStart, src.indexOf("\nmodule.exports", fnStart));
    // Guard must exist
    assert.ok(
      fnBody.includes("AI_REPORT_MODELS.length > 0"),
      "generateFinalReport must guard on AI_REPORT_MODELS.length > 0"
    );
    // withRetry fallback path must exist
    assert.ok(
      fnBody.includes("withRetry"),
      "generateFinalReport must contain withRetry fallback path"
    );
    // withEvalModelFallback path must also exist
    assert.ok(
      fnBody.includes("withEvalModelFallback"),
      "generateFinalReport must contain withEvalModelFallback path"
    );
  });

  // ── Test 3: AI_REASONING_OVERFLOW advances to next model ─────────────────
  await test("3. AI_REASONING_OVERFLOW causes withEvalModelFallback to skip to next model", async () => {
    const { withEvalModelFallback } = require(AI_SVC_PATH);
    const callLog = [];
    let callCount = 0;

    const operationFn = async (model) => {
      callLog.push(model);
      callCount++;
      if (model === "model-A") {
        throw makeOverflowError();
      }
      return { strengths: ["ok"] };
    };

    const result = await withEvalModelFallback(operationFn, ["model-A", "model-B"]);
    assert.deepStrictEqual(callLog, ["model-A", "model-B"], "Should try model-A then model-B");
    assert.deepStrictEqual(result, { strengths: ["ok"] }, "Should return model-B result");
    assert.strictEqual(callCount, 2, "Should call exactly 2 times (no retry of model-A on overflow)");
  });

  // ── Test 4: All models fail → last error propagates ──────────────────────
  await test("4. All report models fail with AI_REASONING_OVERFLOW → last error thrown", async () => {
    const { withEvalModelFallback } = require(AI_SVC_PATH);
    let threw = null;
    try {
      await withEvalModelFallback(async (model) => {
        throw makeOverflowError();
      }, ["model-A", "model-B", "model-C"]);
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, "Expected error to be thrown");
    assert.strictEqual(threw.code, "AI_REASONING_OVERFLOW", `Expected AI_REASONING_OVERFLOW, got ${threw.code}`);
  });

  // ── Test 5: Fallback with valid second model succeeds ────────────────────
  await test("5. Fallback: first model overflows, second returns valid result", async () => {
    const { withEvalModelFallback } = require(AI_SVC_PATH);
    const models = ["overflow-model", "good-model"];
    const result = await withEvalModelFallback(async (model) => {
      if (model === "overflow-model") throw makeOverflowError();
      return { strengths: ["solid"], improvements: ["minor"], knowledgeGaps: [], recommendations: [] };
    }, models);
    assert.ok(Array.isArray(result.strengths), "Result should have strengths array");
    assert.strictEqual(result.strengths[0], "solid");
  });

  // ── Test 6: AI_REPORT_MODELS source inspection in env.js ─────────────────
  test("6. env.js exports AI_REPORT_MODELS with IIFE pattern (source inspection)", () => {
    const src = fs.readFileSync(ENV_PATH, "utf8");
    assert.ok(src.includes("AI_REPORT_MODELS:"), "env.js must export AI_REPORT_MODELS");
    // Should use the same IIFE pattern as AI_EVAL_MODELS
    const evalIdx  = src.indexOf("AI_EVAL_MODELS:");
    const reportIdx = src.indexOf("AI_REPORT_MODELS:");
    assert.ok(evalIdx !== -1 && reportIdx !== -1, "Both AI_EVAL_MODELS and AI_REPORT_MODELS must be present");
    // Both should use the split/filter/dedup pattern
    const reportBlock = src.slice(reportIdx, reportIdx + 300);
    assert.ok(reportBlock.includes("split(\",\")"), "AI_REPORT_MODELS must split on comma");
    assert.ok(reportBlock.includes("seen.add"), "AI_REPORT_MODELS must deduplicate");
  });

  // ── Test 7: AI_REPORT_MODELS defaults to empty array ─────────────────────
  test("7. AI_REPORT_MODELS defaults to empty array when env var not set", () => {
    const envExports = require(ENV_PATH);
    if (!process.env.AI_REPORT_MODELS) {
      assert.strictEqual(
        envExports.AI_REPORT_MODELS.length,
        0,
        "AI_REPORT_MODELS must default to an empty array when unset"
      );
    } else {
      assert.ok(
        Array.isArray(envExports.AI_REPORT_MODELS),
        "AI_REPORT_MODELS must be an array"
      );
    }
  });

  // ── Test 8: Cleanup logging in generateReport ────────────────────────────
  test("8. generateReport catch block logs cleanup failures (source inspection)", () => {
    const src = fs.readFileSync(INTERVIEW_SVC_PATH, "utf8");
    // The specific generateReport cleanup must log, not silently swallow
    assert.ok(
      src.includes("[generateReport] Cleanup updateOne failed"),
      "Must log the cleanup failure message"
    );
    assert.ok(
      src.includes("cleanupErr.message"),
      "Must log cleanupErr.message"
    );
    assert.ok(
      src.includes('"Session:", sessionId'),
      "Must log the session ID for diagnosability"
    );
  });

  // ── Test 9: No silent swallow of generateReport cleanup ──────────────────
  test("9. generateReport cleanup must not use .catch(() => {}) (source inspection)", () => {
    const src = fs.readFileSync(INTERVIEW_SVC_PATH, "utf8");
    // Find the generateReport function block
    const fnStart = src.indexOf("async function generateReport(");
    assert.ok(fnStart !== -1, "generateReport not found");
    const fnEnd = src.indexOf("\nasync function ", fnStart + 1);
    const fnBody = src.slice(fnStart, fnEnd > -1 ? fnEnd : src.length);
    // The cleanup .catch in generateReport should NOT be an empty arrow function
    // Check that the .catch(() => {}) pattern is NOT immediately after the cleanup updateOne
    // We do this by checking the cleanup block no longer has .catch(() => {})
    const catchEmptyIdx = fnBody.indexOf(".catch(() => {})");
    // If it appears, check it's not near the cleanup updateOne block
    if (catchEmptyIdx !== -1) {
      const before = fnBody.slice(Math.max(0, catchEmptyIdx - 200), catchEmptyIdx);
      const isCleanup = before.includes('"finalReport.status"') && before.includes('"failed"');
      assert.ok(!isCleanup, "generateReport cleanup .catch must not silently swallow errors");
    }
    // The logged version must exist
    assert.ok(fnBody.includes("cleanupErr"), "generateReport cleanup must use named catch parameter");
  });

  // ── Test 10: parseFinalReportResponse is exported ────────────────────────
  test("10. parseFinalReportResponse is exported from the report prompt builder (source inspection)", () => {
    const src = fs.readFileSync(REPORT_PROMPT_PATH, "utf8");
    assert.ok(
      src.includes("parseFinalReportResponse"),
      "parseFinalReportResponse must be defined/exported in generateFinalReport.js"
    );
    assert.ok(
      src.includes("module.exports"),
      "generateFinalReport.js must export via module.exports"
    );
  });

  // ── Note: Concurrency tests (claim, stale lease, token ownership) ─────────
  // The existing tests 16-21 in checkpoint_hardening.test.js cover report-generation
  // concurrency, claim atomicity, stale-lease recovery, and token ownership.
  // They are not duplicated here.

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log("");
  console.log(`Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
