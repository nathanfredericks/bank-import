import type { Page } from "playwright";

export type PageWidget = {
  provider: string;
  siteKey: string;
  size?: string;
  callback?: string;
  dataS?: string;
};

export type PageFacts = {
  url: string;
  scripts: string[];
  inlineScripts: string[];
  widgets: PageWidget[];
  hasResponseField: boolean;
  grecaptcha: boolean;
  enterprise: boolean;
};

export type CaptchaChallenge = {
  provider: "recaptcha-v2" | "recaptcha-v3" | "recaptcha-enterprise" | "image";
  websiteKey: string;
  action?: string;
  minScore?: 0.3 | 0.7 | 0.9;
  isInvisible?: boolean;
  dataS?: string;
  enterprisePayload?: Record<string, string>;
  callback?: string;
};

// Reads only the page facts the detector needs. Credentials, cookies and request bodies
// stay out of this structure.
async function readPageFactsWithEval(page: Page): Promise<PageFacts> {
  return page.evaluate(() => {
    const widgets = Array.from(
      document.querySelectorAll<HTMLElement>("div.g-recaptcha"),
    ).flatMap((element) => {
      const size = element.getAttribute("data-size") ?? undefined;
      if (size !== "invisible" && element.getClientRects().length === 0) {
        return [];
      }
      return [
        {
          provider: "recaptcha-v2",
          siteKey: element.getAttribute("data-sitekey") ?? "",
          size,
          callback: element.getAttribute("data-callback") ?? undefined,
          dataS: element.getAttribute("data-s") ?? undefined,
        },
      ];
    });
    const grecaptcha = (
      window as unknown as {
        grecaptcha?: { enterprise?: unknown };
      }
    ).grecaptcha;
    return {
      url: location.href,
      scripts: Array.from(document.scripts)
        .map((script) => script.src)
        .filter(Boolean),
      inlineScripts: Array.from(document.scripts)
        .filter((script) => !script.src)
        .map((script) => script.textContent ?? "")
        .filter((text) => /grecaptcha|recaptcha/i.test(text)),
      widgets,
      hasResponseField: Boolean(
        document.querySelector(
          'textarea[name="g-recaptcha-response"], #g-recaptcha-response',
        ),
      ),
      grecaptcha: typeof grecaptcha !== "undefined",
      enterprise: typeof grecaptcha?.enterprise !== "undefined",
    };
  });
}

// Some bank pages replace eval with a throwing shim. Their DOM and script tags are still
// readable, so fall back to serialized content and locator attributes.
async function readPageFactsFromContent(page: Page): Promise<PageFacts> {
  const html = await page.content();
  const scripts: string[] = [];
  const inlineScripts: string[] = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const attributes = match[1] ?? "";
    const source = /\bsrc=["']([^"']+)["']/i.exec(attributes)?.[1];
    const body = match[2] ?? "";
    if (source) scripts.push(source);
    else if (/grecaptcha|recaptcha/i.test(body)) inlineScripts.push(body);
  }

  const widgets: PageWidget[] = [];
  const widgetLocator = page.locator("div.g-recaptcha");
  const widgetCount = await widgetLocator.count();
  for (let index = 0; index < widgetCount; index += 1) {
    const widget = widgetLocator.nth(index);
    const size = (await widget.getAttribute("data-size")) ?? undefined;
    if (size !== "invisible" && !(await widget.isVisible().catch(() => false))) {
      continue;
    }
    widgets.push({
      provider: "recaptcha-v2",
      siteKey: (await widget.getAttribute("data-sitekey")) ?? "",
      size,
      callback: (await widget.getAttribute("data-callback")) ?? undefined,
      dataS: (await widget.getAttribute("data-s")) ?? undefined,
    });
  }

  const responseField = page.locator(
    'textarea[name="g-recaptcha-response"], #g-recaptcha-response',
  );
  const allText = [...scripts, ...inlineScripts].join("\n");
  return {
    url: page.url(),
    scripts,
    inlineScripts,
    widgets,
    hasResponseField: (await responseField.count()) > 0,
    grecaptcha: /grecaptcha|recaptcha\/api\.js|recaptcha\/enterprise\.js/i.test(
      allText,
    ),
    enterprise: /recaptcha\/enterprise\.js|grecaptcha\.enterprise/i.test(
      allText,
    ),
  };
}

export async function readPageFacts(page: Page): Promise<PageFacts> {
  try {
    return await readPageFactsWithEval(page);
  } catch {
    return readPageFactsFromContent(page);
  }
}

function renderKey(script: string) {
  try {
    const url = new URL(script);
    const render = url.searchParams.get("render");
    return render && render !== "explicit" ? render : undefined;
  } catch {
    return undefined;
  }
}

function scriptText(facts: PageFacts) {
  return [...facts.scripts, ...facts.inlineScripts].join("\n");
}

function siteKeyFromText(facts: PageFacts) {
  return scriptText(facts).match(/6L[a-zA-Z0-9_-]{20,}/)?.[0];
}

function actionFromText(facts: PageFacts) {
  const text = scriptText(facts);
  return (
    text.match(
      /grecaptcha(?:\.enterprise)?\.execute\(\s*["'][^"']+["']\s*,\s*\{[^}]*?action\s*:\s*["']([^"']+)["']/s,
    )?.[1] ?? text.match(/action\s*:\s*["']([^"']+)["']/)?.[1]
  );
}

function enterpriseScript(facts: PageFacts) {
  return facts.scripts.some((script) =>
    script.includes("recaptcha/enterprise.js"),
  );
}

function v3Script(facts: PageFacts) {
  return facts.scripts.find((script) => {
    if (!script.includes("recaptcha/api.js")) return false;
    return renderKey(script) !== undefined;
  });
}

export function detectCaptcha(facts: PageFacts): CaptchaChallenge | null {
  const enterprise = enterpriseScript(facts);
  const fallbackKey = siteKeyFromText(facts);
  const widget = facts.widgets.find((item) => item.siteKey || fallbackKey);
  const websiteKey = widget?.siteKey || fallbackKey;

  if (widget && websiteKey) {
    const dataS = widget.dataS;
    const common = {
      websiteKey,
      ...(widget.callback ? { callback: widget.callback } : {}),
      ...(dataS ? { dataS, enterprisePayload: { s: dataS } } : {}),
      ...(widget.size === "invisible" ? { isInvisible: true } : {}),
    };
    return enterprise || facts.enterprise
      ? { provider: "recaptcha-enterprise", ...common }
      : { provider: "recaptcha-v2", ...common };
  }

  const enterpriseRender = facts.scripts
    .filter((script) => script.includes("recaptcha/enterprise.js"))
    .map(renderKey)
    .find((key) => key !== undefined);
  if (enterpriseRender) {
    return {
      provider: "recaptcha-enterprise",
      websiteKey: enterpriseRender,
      action: actionFromText(facts) ?? "login",
      minScore: 0.9,
    };
  }

  const v3 = v3Script(facts);
  const v3Key = v3 ? renderKey(v3) : undefined;
  if (v3Key) {
    return {
      provider: "recaptcha-v3",
      websiteKey: v3Key,
      action: actionFromText(facts) ?? "login",
      minScore: 0.9,
    };
  }

  if (enterprise && websiteKey) {
    const action = actionFromText(facts);
    return {
      provider: "recaptcha-enterprise",
      websiteKey,
      ...(action ? { action } : {}),
      ...(facts.enterprise ? { minScore: 0.9 as const } : {}),
    };
  }

  if (facts.hasResponseField && facts.grecaptcha && websiteKey) {
    return { provider: "recaptcha-v2", websiteKey };
  }

  return null;
}
