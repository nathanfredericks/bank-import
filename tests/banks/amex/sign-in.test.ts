// American Express sign-in error codes → the problem a failed sync reports.
import assert from "node:assert/strict";
import test from "node:test";
import "../../helpers/bank-settings.ts";
import { checkLoginCode } from "../../../src/banks/amex/Amex.ts";
import { ConnectionError } from "../../../src/banks/connection-errors.ts";

function reason(errorCode: string) {
  try {
    checkLoginCode(errorCode);
  } catch (error) {
    if (error instanceof ConnectionError) return error.reason;
    throw error;
  }
  return "continue";
}

test("an Amex captcha code is blocked", () => {
  assert.equal(reason("RECAPTCHA_FAILED"), "blocked");
});

test("Amex LGON codes keep their meaning", () => {
  assert.equal(reason("LGON013"), "continue");
  assert.equal(reason("LGON001"), "credentials");
  assert.equal(reason("LGON005"), "blocked");
  assert.equal(reason("LGON999"), "unavailable");
});
