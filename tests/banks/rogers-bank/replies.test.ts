// Rogers Bank's send-code and check-code replies, as seen in the dry run.
import assert from "node:assert/strict";
import test from "node:test";
import {
  authBody,
  codeCheckedBody,
  codeSentBody,
} from "../../../src/banks/rogers-bank/schemas.ts";

test("Rogers Bank trusted-device sign-in reply parses", () => {
  const reply = authBody.parse({
    status: "SUCCESS",
    authenticateResponse: {
      authenticated: true,
      errorFound: false,
    },
  });
  assert.equal(reply.status, "SUCCESS");
});

test("Rogers Bank send-code reply parses", () => {
  assert.deepEqual(codeSentBody.parse({ success: true, statusCode: 200 }), {
    success: true,
    statusCode: 200,
  });
});

test("Rogers Bank check-code reply parses and keeps the outcome", () => {
  const reply = codeCheckedBody.parse({
    status: "SUCCESS",
    validateCodeResponse: {
      authenticated: true,
      errorFound: false,
      extra: "ignored",
    },
  });
  assert.equal(reply.validateCodeResponse.authenticated, true);
  assert.equal(reply.validateCodeResponse.errorFound, false);
});

test("A sign-in reply is not mistaken for a code reply", () => {
  const signIn = { status: 200 };
  assert.equal(codeSentBody.safeParse(signIn).success, false);
  assert.equal(codeCheckedBody.safeParse(signIn).success, false);
});
