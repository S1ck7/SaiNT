/// <reference types="vite/client" />
import { createBrowserRouter, NavLink, Outlet, type RouteObject } from "react-router-dom";
import { AppShell } from "./components";
import { HumanGate } from "./features/demoSite";
import { CheckPage } from "./pages/check";
import { HomePage } from "./pages/home";
import { RecordPage } from "./pages/record";

const PRODUCT_NAV = [
  { path: "/record", label: "Record" },
  { path: "/check", label: "Check a video" },
];

function ProductLayout() {
  return (
    <AppShell navItems={PRODUCT_NAV}>
      <Outlet />
    </AppShell>
  );
}

const routeList: RouteObject[] = [
  {
    path: "/",
    Component: ProductLayout,
    children: [
      { index: true, Component: HomePage },
      // A passed CAPTCHA is needed first (Alex): the gate shows the human check in place of the page.
      { path: "record", element: <HumanGate><RecordPage /></HumanGate> },
      { path: "check", element: <HumanGate><CheckPage /></HumanGate> },
      {
        path: "*",
        element: (
          <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
            <h1 className="text-xl font-semibold text-slate-900">Page not found</h1>
            <p className="mt-2 text-sm text-slate-600">
              The page you requested does not exist.
            </p>
          </div>
        ),
      },
    ],
  },
];

// Dev-only forensic & tamper tools (D-018 #5): completely tree-shaken out of production builds.
if (import.meta.env.DEV) {
  function DevLayout() {
    const devLinks = [
      { path: "/dev/capture", label: "Capture" },
      { path: "/dev/verify", label: "Verify" },
      { path: "/dev/tamper", label: "Tamper" },
      { path: "/dev/steps", label: "Steps" },
      { path: "/", label: "← Product" },
    ];
    return (
      <div className="hud-grid-bg flex min-h-screen flex-col text-slate-100">
        <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur-md">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-3">
            <span className="font-mono text-xs font-semibold uppercase tracking-[0.16em] text-cyan-300">
              DEV TOOLS // Q&amp;A INSPECTOR
            </span>
            <nav className="flex flex-wrap items-center gap-1.5" aria-label="Developer tools">
              {devLinks.map(({ path, label }) => (
                <NavLink
                  key={path}
                  to={path}
                  end={path === "/"}
                  className={({ isActive }) =>
                    [
                      "rounded-md border px-3 py-1.5 font-mono text-xs uppercase tracking-wider transition-colors",
                      isActive
                        ? "border-cyan-400/60 bg-cyan-500/15 text-cyan-200"
                        : "border-transparent text-slate-300 hover:border-slate-700 hover:bg-slate-900 hover:text-white",
                    ].join(" ")
                  }
                >
                  {label}
                </NavLink>
              ))}
            </nav>
          </div>
        </header>
        <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-8">
          <Outlet />
        </main>
      </div>
    );
  }

  routeList.push({
    path: "/dev",
    Component: DevLayout,
    children: [
      {
        path: "capture",
        lazy: async () => ({ Component: (await import("./pages/capture")).CapturePage }),
      },
      {
        path: "verify",
        lazy: async () => ({ Component: (await import("./pages/verify")).VerifyPage }),
      },
      {
        path: "tamper",
        lazy: async () => ({ Component: (await import("./pages/tamper-lab")).TamperLabPage }),
      },
      {
        path: "steps",
        lazy: async () => ({
          Component: (await import("./features/captcha/steps/StepsPreviewPage")).StepsPreviewPage,
        }),
      },
    ],
  });
}

export const router = createBrowserRouter(routeList);
