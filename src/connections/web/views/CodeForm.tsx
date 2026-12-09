// The verification code field. With a known length it shows one box per digit; the boxes sit
// over a single real input with autocomplete="one-time-code", so iOS and Android offer the code
// from Messages or Mail, paste works, and screen readers see one field.
import { useId, useState } from "react";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { codePattern } from "../../../shared/connection-status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";

export function CodeForm({
  digits,
  prompt,
  disabled,
  onSubmit,
  onCancel,
}: {
  digits?: number;
  prompt: string;
  disabled: boolean;
  onSubmit: (code: string) => void;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState("");
  const promptId = useId();
  const fieldId = useId();
  const valid = digits
    ? value.length === digits && /^\d+$/.test(value)
    : codePattern.test(value.trim());
  function submit(code = value) {
    const trimmed = code.trim();
    if (disabled || !(digits ? trimmed.length === digits : codePattern.test(trimmed))) return;
    onSubmit(trimmed);
  }
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p id={promptId} className="text-sm text-muted-foreground">
        {prompt}
      </p>
      <label htmlFor={fieldId} className="sr-only">
        Verification code
      </label>
      {digits ? (
        <InputOTP
          id={fieldId}
          maxLength={digits}
          pattern={REGEXP_ONLY_DIGITS}
          inputMode="numeric"
          autoComplete="one-time-code"
          enterKeyHint="done"
          autoFocus
          aria-describedby={promptId}
          disabled={disabled}
          value={value}
          onChange={setValue}
          onComplete={(code: string) => submit(code)}
          containerClassName="justify-start max-w-full"
        >
          <InputOTPGroup className="max-w-full">
            {Array.from({ length: digits }, (_, index) => (
              <InputOTPSlot
                key={index}
                index={index}
                className={
                  digits > 6
                    ? "h-10 w-9 sm:size-11 text-base sm:text-lg"
                    : "size-11 text-lg"
                }
              />
            ))}
          </InputOTPGroup>
        </InputOTP>
      ) : (
        <Input
          id={fieldId}
          inputMode="text"
          autoComplete="one-time-code"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          maxLength={16}
          autoFocus
          aria-describedby={promptId}
          disabled={disabled}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          className="max-w-56"
        />
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={disabled || !valid}>
          Continue
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" disabled={disabled} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
