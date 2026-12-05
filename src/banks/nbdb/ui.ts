import type { Page } from "playwright";
import { z } from "zod";
import { ConnectionError } from "../connection-errors.ts";
import { usable, visible } from "../locators.ts";

// Closing this message marks it read on the server, so a read-only import leaves it alone.
export async function postMessageOverlay(page: Page) {
  const dialogs = visible(page.getByRole("dialog"));
  return (
    (await dialogs.count()) === 1 &&
    (await visible(dialogs.locator("app-post-message app-modal")).count()) === 1
  );
}

const passwordInput =
  'input#password-hidden[formcontrolname="password"][type="password"]';

export function passwordField(page: Page) {
  return visible(
    page.locator(
      `app-sign-in-marketing-mode ${passwordInput}, app-sign-in-standard-mode ${passwordInput}`,
    ),
  );
}

export async function credentialControls(page: Page, userId: string) {
  const roots = visible(
    page.locator("app-sign-in-marketing-mode, app-sign-in-standard-mode"),
  );
  const password = passwordField(page);
  const form = visible(
    roots.locator("form").filter({ has: page.locator(passwordInput) }),
  );
  const submit = visible(
    form.getByRole("button", { name: "Sign in", exact: true }),
  );
  if (
    (await roots.count()) !== 1 ||
    (await form.count()) !== 1 ||
    !(await usable(password, true)) ||
    (await submit.count()) !== 1
  ) {
    throw new ConnectionError(
      "blocked",
      "NBDB did not show one recognized editable sign-in form.",
    );
  }
  const username = visible(
    form.locator('input#username[formcontrolname="username"]'),
  );
  if (await username.count()) {
    if (!(await usable(username, true))) {
      throw new ConnectionError(
        "blocked",
        "NBDB did not show one editable User ID.",
      );
    }
    return { username, password, submit };
  }
  const remembered = visible(
    roots.locator("app-remember-me app-user-card #remember-me-username"),
  );
  if (
    (await remembered.count()) !== 1 ||
    (await remembered.innerText()).trim() !== userId
  ) {
    throw new ConnectionError(
      "blocked",
      "The remembered NBDB identity could not be matched to your saved User ID.",
    );
  }
  return { username: undefined, password, submit };
}

export function methodControls(page: Page) {
  const root = visible(
    page.locator("app-validation-code-factor app-factor-choice"),
  );
  const options = new Map([
    ["Email", visible(root.locator('[data-test="choose-factor-type-email"]'))],
    ["Text", visible(root.locator('[data-test="choose-factor-type-sms"]'))],
  ]);
  return { root, options };
}

const codeInput = 'input#validation-code[data-test="validation-code-input"]';

export function codeControls(page: Page) {
  const root = visible(page.locator("app-validation-code"));
  const form = visible(
    root.locator("form").filter({ has: page.locator(codeInput) }),
  );
  const field = visible(form.locator(codeInput + '[type="text"]'));
  const submit = visible(
    form.locator(
      'button[data-test="validation-code-submit-button"][type="submit"]',
    ),
  );
  return { root, form, field, submit };
}

// The form's maxlength is the exact length of the code NBDB sends.
export async function codeLength(page: Page) {
  const { root, form, field, submit } = codeControls(page);
  if (
    (await root.count()) !== 1 ||
    (await form.count()) !== 1 ||
    !(await usable(field, true)) ||
    (await submit.count()) !== 1
  ) {
    throw new ConnectionError(
      "blocked",
      "NBDB did not show one recognized verification code form.",
    );
  }
  const length = z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .safeParse(await field.getAttribute("maxlength"));
  if (!length.success) {
    throw new ConnectionError(
      "unavailable",
      "NBDB did not disclose a supported verification code length.",
    );
  }
  return length.data;
}
