/*
 * /record and /check need a passed CAPTCHA first (Alex). Passing it here or on the sign-up page unlocks both for
 * this browser tab (sessionStorage).
 * shortcut: client-side gate only (a UX gate, not a security boundary); upgrade: send the gate token to the API and
 * verify it with /api/captcha/check before a session/init, if access must be enforced.
 */
import { useState, type ReactNode } from "react";
import { BrandMark } from "../../components";
import { HumanCheck } from "../captcha";

const KEY = "hp-human-access";

export function hasHumanAccess(): boolean {
  try {
    return sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function grantHumanAccess(): void {
  try {
    sessionStorage.setItem(KEY, "1");
  } catch {
    // storage blocked: access lasts until the page reloads
  }
}

export function HumanGate({ children }: { children: ReactNode }) {
  const [ok, setOk] = useState(hasHumanAccess);
  if (ok) return <>{children}</>;
  return (
    <div className="mx-auto flex w-full max-w-[440px] flex-col justify-center py-2 sm:min-h-[calc(100vh-11rem)] sm:py-4">
      <div data-testid="human-gate" className="apple-sheet flex flex-col items-center rounded-[28px] p-6 text-center sm:p-9">
        <BrandMark size="lg" />
        <h1 className="mt-4 text-[24px] font-semibold leading-tight tracking-[-0.025em] text-[#111114]">
          Quick human check first
        </h1>
        <p className="mt-1.5 mb-6 max-w-[32ch] text-[15px] leading-snug text-[#3f3f46]">
          Recording and checking videos is for real people. Pass the check once to continue.
        </p>
        <HumanCheck
          onVerified={() => {
            grantHumanAccess();
            setOk(true);
          }}
        />
      </div>
    </div>
  );
}
