import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { BrandMark } from "../../components";
import { HumanCheck } from "../captcha";
import { submitDemoSignUp, type DemoSignUpAccount } from "./demoSiteClient";
import { grantHumanAccess } from "./HumanGate";

export function DemoSignUpPage() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captchaProof, setCaptchaProof] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdAccount, setCreatedAccount] = useState<DemoSignUpAccount | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!captchaProof || submitting) return;

    setFormError(null);
    setSubmitting(true);

    const result = await submitDemoSignUp({
      name,
      email,
      password,
      captchaProof,
    });

    setSubmitting(false);

    if (result.status === "ok") {
      setCreatedAccount(result.account);
      setPassword("");
      setCaptchaProof(null);
      return;
    }

    if (result.status === "expired") {
      setCaptchaProof(null);
      setResetSignal((n) => n + 1);
      setFormError(result.message);
      return;
    }

    setFormError(result.message);
  };

  const handleStartOver = () => {
    setCreatedAccount(null);
    setName("");
    setEmail("");
    setPassword("");
    setCaptchaProof(null);
    setFormError(null);
    setResetSignal((n) => n + 1);
  };

  return (
    <div className="mx-auto flex w-full max-w-[440px] flex-col justify-center py-2 sm:min-h-[calc(100vh-11rem)] sm:py-4">
      <div className="apple-sheet rounded-[28px] p-6 text-[#111114] sm:p-9">
        {createdAccount ? (
          <div
            data-testid="signup-success"
            aria-live="polite"
            className="flex flex-col items-center py-3 text-center"
          >
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#def7e5] text-[#1e7a34]">
              <svg viewBox="0 0 24 24" fill="none" className="h-7 w-7" aria-hidden="true">
                <path
                  d="M5.5 12.5l4.2 4.2L18.5 7.5"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <h1 className="mt-4 text-2xl font-semibold tracking-[-0.025em] text-[#111114]">
              Welcome, {createdAccount.name}!
            </h1>
            <p className="mt-2 max-w-[32ch] break-words text-[15px] leading-relaxed text-[#3f3f46]">
              Your SaiNT account for{" "}
              <span className="font-semibold text-[#111114]">{createdAccount.email}</span> is ready.
            </p>
            <div className="mt-7 flex w-full flex-col gap-2.5">
              <Link
                to="/record"
                className="inline-flex min-h-[48px] w-full items-center justify-center rounded-full bg-[#0071e3] px-5 text-[15px] font-semibold text-white transition hover:bg-[#0077ed]"
              >
                Record a video
              </Link>
              <Link
                to="/check"
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full border border-black/15 bg-[#eef0f4] px-5 text-[15px] font-medium text-[#111114] transition hover:bg-[#e1e4eb]"
              >
                Check a video
              </Link>
              <button
                type="button"
                onClick={handleStartOver}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-full px-5 text-sm font-medium text-[#3f3f46] transition hover:bg-[#eef0f4] hover:text-[#111114]"
              >
                Sign up another account
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Apple Account-style centered SaiNT identity header */}
            <div className="mb-7 flex flex-col items-center text-center">
              <BrandMark size="lg" />
              <h1 className="mt-4 text-[26px] font-semibold leading-tight tracking-[-0.025em] text-[#111114] sm:text-[28px]">
                Create your account
              </h1>
              <p className="mt-1.5 max-w-[32ch] text-[15px] leading-snug text-[#3f3f46]">
                One SaiNT account for recording and sharing verified videos.
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-3.5">
                <div>
                  <label
                    htmlFor="signup-name"
                    className="mb-1.5 block text-[13px] font-semibold text-[#111114]"
                  >
                    Name
                  </label>
                  <input
                    id="signup-name"
                    name="name"
                    type="text"
                    required
                    autoComplete="name"
                    placeholder="Alex Rivera"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="apple-input min-h-[46px] w-full rounded-[14px] px-3.5 py-2.5 text-base placeholder:text-[#636369] sm:text-[15px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="signup-email"
                    className="mb-1.5 block text-[13px] font-semibold text-[#111114]"
                  >
                    Email
                  </label>
                  <input
                    id="signup-email"
                    name="email"
                    type="email"
                    required
                    autoComplete="email"
                    placeholder="alex@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="apple-input min-h-[46px] w-full rounded-[14px] px-3.5 py-2.5 text-base placeholder:text-[#636369] sm:text-[15px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="signup-password"
                    className="mb-1.5 block text-[13px] font-semibold text-[#111114]"
                  >
                    Password
                  </label>
                  <input
                    id="signup-password"
                    name="password"
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="At least 8 characters"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="apple-input min-h-[46px] w-full rounded-[14px] px-3.5 py-2.5 text-base placeholder:text-[#636369] sm:text-[15px]"
                  />
                </div>
              </div>

              {/* Human verification slot (our own SaiNT check) */}
              <div className="flex justify-center pt-1">
                <HumanCheck
                  resetSignal={resetSignal}
                  onVerified={(proof) => {
                    grantHumanAccess(); // also unlocks /record and /check for this tab
                    setCaptchaProof(proof);
                    setFormError(null);
                  }}
                  onExpired={() => {
                    setCaptchaProof(null);
                    setFormError("Verification expired. Please check the box again.");
                  }}
                />
              </div>

              {formError && (
                <div
                  role="alert"
                  className="rounded-[14px] border border-[#d70015]/30 bg-[#fff0ef] px-4 py-3 text-sm font-medium text-[#b5121b]"
                >
                  {formError}
                </div>
              )}

              <button
                type="submit"
                disabled={!captchaProof || submitting}
                className="mt-1 inline-flex min-h-[48px] w-full items-center justify-center rounded-full bg-[#0071e3] px-5 text-[15px] font-semibold text-white transition hover:bg-[#0077ed] active:scale-[0.99] disabled:cursor-not-allowed disabled:border disabled:border-black/12 disabled:bg-[#d5d8e0] disabled:text-[#454954] disabled:active:scale-100"
              >
                {submitting ? "Creating account…" : "Create account"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
