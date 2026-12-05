import type { Locator } from "playwright";

export function visible(locator: Locator) {
  return locator.filter({ visible: true });
}

export async function usable(control: Locator, editable = false) {
  return (
    (await control.count()) === 1 &&
    (await control.isVisible()) &&
    (await control.isEnabled()) &&
    (await control.getAttribute("aria-disabled")) !== "true" &&
    (!editable || (await control.isEditable()))
  );
}

export async function requireUsable(
  control: Locator,
  fail: () => never,
  editable = false,
) {
  if (!(await usable(control, editable))) fail();
  return control;
}
