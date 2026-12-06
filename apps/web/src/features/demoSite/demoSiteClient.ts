import type { FetchLike } from "../captcha/captchaClient";

export interface DemoSignUpInput {
  name: string;
  email: string;
  password: string;
  captchaProof: string;
}

export interface DemoSignUpAccount {
  name: string;
  email: string;
  createdAtIso: string;
}

export type DemoSignUpResult =
  | { readonly status: "ok"; readonly account: DemoSignUpAccount }
  | { readonly status: "expired"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

interface ApiSuccessBody {
  ok?: boolean;
  account?: {
    name?: string;
    email?: string;
    created_at_iso?: string;
  };
}

interface ApiErrorBody {
  error?: string;
}

const SERVICE_UNREACHABLE_MSG =
  "Can't reach the service right now. Check your connection and try again.";

export async function submitDemoSignUp(
  input: DemoSignUpInput,
  fetcher: FetchLike = fetch,
): Promise<DemoSignUpResult> {
  try {
    const response = await fetcher("/api/demo/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        password: input.password,
        captcha_token: input.captchaProof,
      }),
    });

    if (response.status === 401) {
      return {
        status: "expired",
        message: "Verification expired. Please check the box again.",
      };
    }

    if (response.status === 400) {
      let msg = "Please check your details and try again.";
      try {
        const body = (await response.json()) as ApiErrorBody;
        if (typeof body.error === "string" && body.error.length > 0 && body.error.length < 120) {
          msg = body.error;
        }
      } catch {
        // use plain fallback
      }
      return { status: "error", message: msg };
    }

    if (response.status >= 500 || response.status === 0) {
      return {
        status: "error",
        message: SERVICE_UNREACHABLE_MSG,
      };
    }

    if (!response.ok) {
      return {
        status: "error",
        message: "Could not create your account right now. Please try again.",
      };
    }

    const body = (await response.json()) as ApiSuccessBody;
    if (body.ok && body.account?.name && body.account?.email) {
      return {
        status: "ok",
        account: {
          name: body.account.name,
          email: body.account.email,
          createdAtIso: body.account.created_at_iso ?? new Date().toISOString(),
        },
      };
    }

    return {
      status: "error",
      message: "Could not create your account right now. Please try again.",
    };
  } catch {
    return {
      status: "error",
      message: SERVICE_UNREACHABLE_MSG,
    };
  }
}
