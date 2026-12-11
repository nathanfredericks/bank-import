// Every message the connections page and the alerts show for a sync, in one style.
// The connections page bundles this file, so it must not import anything.
//
// Style rules:
// - Progress: a fixed step from progressSteps. Present participle, sentence case, no period,
//   no bank name (the page already shows it). Banks pick a step; they never write their own.
// - Prompts: an imperative sentence that ends with a period.
// - Done: a short past-tense sentence that ends with a period.
// - Failures: what happened, then what to do, as sentences that end with periods. Plain words
//   only: HTTP statuses, error codes and field names go to the server log, never the message.
// - "{bank}" stands for the bank's name; the sync fills it in (see fillBank), so every message
//   names the bank the same way.
// - Curly apostrophes (’), US spelling, no ampersands, no "please".
// - "Sync" is the word for a run (Sync now, Sync again, Synced 2 hours ago); "import" means
//   writing to YNAB.
// - No text separators (·, •, |, dashes between fragments). Each fact is its own sentence or line.

export const progressSteps = {
  starting: "Starting",
  waitingForBrowser: "Waiting for the browser",
  opening: "Connecting",
  signingIn: "Signing in",
  sendingCode: "Sending your code",
  checkingCode: "Checking your code",
  waitingForApproval: "Waiting for approval in the app",
  waitingForBank: "Waiting for the bank",
  readingAccounts: "Reading accounts",
  readingBalances: "Reading balances",
  readingTransactions: "Reading transactions",
  checkingWithYnab: "Checking with YNAB",
} as const;
export type ProgressStep = keyof typeof progressSteps;

export const prompts = {
  chooseMethod: "Choose where {bank} sends your code.",
  approveInApp: "Approve this sign-in in the {bank} app, then choose I’ve approved.",
  approvedOption: "I’ve approved",
} as const;

// The code prompt for a method ("Email", "Text message"), with the length when it's known.
export function codePrompt(method: string, digits?: number) {
  const code = digits ? `the ${digits}-digit code` : "the code";
  const where = method.toLowerCase().includes("email") ? "your email" : "your phone";
  return `Enter ${code} {bank} sent to ${where}.`;
}

export function codeLengthPrompt(digits: number) {
  return `Enter all ${digits} digits of the code.`;
}

export const outcomes = {
  imported: "Imported your latest transactions.",
  previewed: "Checked your accounts. The budget was not changed.",
  canceled: "Canceled. Sync again when you’re ready.",
  manualStart: (streak: number) =>
    ` {bank} asked for a code ${streak} times in a row, so it now syncs only when you start it.`,
} as const;

export const failures = {
  // The sync itself
  bankTimedOut: "{bank} took too long to respond. Sync again in a few minutes.",
  ownerTimedOut: "The session timed out while it waited for you. Sync again when you’re ready.",
  restarted: "Bank Import restarted during this sync. Sync again to finish it.",
  stoppedAfterSignIn: "The sync stopped after signing in to {bank}. Sync again to retry.",
  stoppedBeforeSignIn: "Couldn’t connect to {bank}. Sync again to retry.",
  checkYnab: "{bank} worked, but the budget writer didn’t confirm the import. Check the budget before you sync again.",
  // Signing in
  loginRejected: "{bank} didn’t accept the saved login. Update the saved login, then sync again.",
  loginMissing: "The saved login for {bank} is missing. Add it to the settings, then sync again.",
  actionAtBank: "{bank} needs you to sign in on its website first. Open {bank}, then sync again.",
  securityCheck: "{bank} asked for a security check in the browser. Open {bank} and sign in there once, then sync again.",
  sessionExpired: "Your {bank} session expired. Sync again to sign in.",
  pageChanged: "{bank} changed its sign-in page. Bank Import needs an update before it can sign in.",
  unknownPage: "{bank} opened a page Bank Import doesn’t recognize. Open {bank} to check your account, then sync again.",
  unreachable: "Couldn’t reach {bank}. Check the network, then sync again.",
  // Codes
  noCodeMethod: "{bank} didn’t offer a way to get a code that Bank Import supports. Open {bank} to check your account.",
  codeNotSent: "{bank} didn’t send a code. Sync again in a few minutes.",
  codeRejected: "{bank} didn’t accept the code. Sync again to get a new one.",
  codeExpired: "The code expired. Sync again to get a new one.",
  // Reading
  throttled: "{bank} asked Bank Import to wait before trying again. Sync again later.",
  declined: "{bank} blocked this request. Open {bank} to check your account, then sync again.",
  bankError: "{bank} couldn’t complete the request. Sync again in a few minutes.",
  unexpectedReply: "{bank} replied in a way Bank Import doesn’t recognize. Sync again, and check the server log if it keeps happening.",
  incomplete: "{bank} sent account details Bank Import doesn’t recognize. Check the server log.",
  accountsDiffer: "{bank} listed different accounts than the settings expect. Check the account settings.",
  requestFailed: "A request to {bank} didn’t finish. Sync again in a few minutes.",
  // The bank browser
  browserClosed: "The bank browser closed during the sync. Sync again.",
  browserBusy: "The bank browser is busy. Sync again in a few minutes.",
  browserLicense: "CloakBrowser refused its license key. Check CLOAKBROWSER_LICENSE_KEY, then sync again.",
  // A step that failed for an unknown reason: "Couldn’t read your transactions at BMO. …"
  step: (what: string) =>
    `Couldn’t ${what} at {bank}. Sync again, and check the server log if it keeps happening.`,
} as const;

// Notifications: titles are fragments with no period; bodies are sentences.
export const alerts = {
  needsCodeTitle: "{bank} needs a code",
  needsCode: "Open Bank Import to finish signing in when you’re ready.",
  pausedTitle: "{bank} syncs are paused",
  failingTitle: (streak: number) => `{bank} sync failed ${streak} times in a row`,
  attentionTitle: "{bank} needs attention",
  attention: "Open Bank Import to check the connection.",
  manyTitle: (count: number) => `${count} connections need attention`,
} as const;

// Puts the bank's name in place of "{bank}".
export function fillBank(text: string, bank: string) {
  return text.replaceAll("{bank}", bank);
}
