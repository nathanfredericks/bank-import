// Tangerine sign-in error codes → the problem a failed sync reports.
import assert from "node:assert/strict";
import test from "node:test";
import "../../helpers/bank-settings.ts";
import { ConnectionError } from "../../../src/banks/connection-errors.ts";
import { checkSignInCode } from "../../../src/banks/tangerine/Tangerine.ts";

function reason(errorCode: string, passwordStep: boolean) {
  try {
    checkSignInCode(errorCode, passwordStep);
  } catch (error) {
    if (error instanceof ConnectionError) return error.reason;
    throw error;
  }
}

test("a Tangerine captcha code is blocked on any step", () => {
  assert.equal(reason("CAPTCHA_REQUIRED", false), "blocked");
  assert.equal(reason("invalidCaptcha", true), "blocked");
});

test("a bad Tangerine login is reported only on the password step", () => {
  assert.equal(reason("INVALID_PERSONAL_CIF_OR_PASSWORD", true), "credentials");
  assert.equal(reason("INVALID_PERSONAL_CIF_OR_PASSWORD", false), "unavailable");
});
