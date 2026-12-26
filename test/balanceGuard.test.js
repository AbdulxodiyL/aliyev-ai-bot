import test from "node:test";
import assert from "node:assert/strict";

import { evaluateServiceAccess } from "../src/userStore.js";

test("blocks service access when balance is zero or negative", () => {
  const zero = evaluateServiceAccess({ balance: 0, pricePerMinute: 285 });
  assert.equal(zero.allowed, false);
  assert.equal(zero.reason, "empty");

  const neg = evaluateServiceAccess({ balance: -50, pricePerMinute: 285 });
  assert.equal(neg.allowed, false);
  assert.equal(neg.reason, "empty");
});

test("blocks service access when balance is below minimum or required cost", () => {
  const belowMin = evaluateServiceAccess({ balance: 40, pricePerMinute: 285 });
  assert.equal(belowMin.allowed, false);
  assert.equal(belowMin.reason, "insufficient");
  assert.equal(belowMin.required, 65);

  const belowReq = evaluateServiceAccess({ balance: 200, pricePerMinute: 285, requiredCost: 570 });
  assert.equal(belowReq.allowed, false);
  assert.equal(belowReq.reason, "insufficient");
  assert.equal(belowReq.required, 570);
});

test("allows service access when balance covers minimum or required cost", () => {
  const okMin = evaluateServiceAccess({ balance: 65, pricePerMinute: 285 });
  assert.equal(okMin.allowed, true);
  assert.equal(okMin.reason, "ok");

  const okReq = evaluateServiceAccess({ balance: 1000, pricePerMinute: 285, requiredCost: 570 });
  assert.equal(okReq.allowed, true);
  assert.equal(okReq.reason, "ok");
});

test("allows service access when pricePerMinute is 0 (free mode)", () => {
  const free = evaluateServiceAccess({ balance: 0, pricePerMinute: 0, requiredCost: 500 });
  assert.equal(free.allowed, true);
  assert.equal(free.reason, "free");
});
