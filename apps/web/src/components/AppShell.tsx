import type { ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";

export interface AppNavItem {
  path: string;
  label: string;
}

export interface AppShellProps {
  navItems: AppNavItem[];
  productName?: string;
  children: ReactNode;
}

/** Shared SaiNT mark from the pitch deck. */
export function BrandMark({ size = "sm", decorative = false }: { size?: "sm" | "lg"; decorative?: boolean }) {
  const pixels = size === "lg" ? 48 : 28;
  return (
    <img
      alt={decorative ? "" : "SaiNT"}
      className="shrink-0"
      width={pixels}
      height={pixels}
      src="/saint-logo-180.png"
      srcSet="/saint-logo-32.png 32w, /saint-logo-180.png 180w, /saint-logo-512.png 512w"
      sizes={`${pixels}px`}
    />
  );
}

/** Apple / iOS native sheet product shell with projector-safe contrast. */
export function AppShell({
  navItems,
  productName = "SaiNT",
  children,
}: AppShellProps) {
  return (
    <div className="hp-app-backdrop flex min-h-screen flex-col overflow-x-clip text-[#111114]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-full focus:bg-[#111114] focus:px-4 focus:py-2.5 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-30 border-b border-black/10 bg-white/75 backdrop-blur-xl">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-2 px-4 py-2 sm:px-6 sm:py-2.5">
          <Link
            to="/"
            className="inline-flex min-h-[44px] items-center gap-2.5 text-[15px] font-semibold tracking-[-0.015em] text-[#111114] transition-opacity hover:opacity-75 sm:text-base"
          >
            <BrandMark size="sm" decorative />
            <span className="whitespace-nowrap">{productName}</span>
          </Link>

          <nav
            className="inline-flex items-center rounded-full border border-black/12 bg-[#d6d9e0] p-0.5"
            aria-label="Main navigation"
          >
            {navItems.map(({ path, label }) => (
              <NavLink
                key={path}
                to={path}
                className={({ isActive }) =>
                  [
                    "inline-flex min-h-[44px] items-center whitespace-nowrap rounded-full px-3.5 text-[13px] tracking-[-0.008em] transition-all sm:px-4 sm:text-sm",
                    isActive
                      ? "border border-black/12 bg-white font-semibold text-[#111114] shadow-[0_1px_3px_rgba(0,0,0,0.14)]"
                      : "border border-transparent font-medium text-[#2d2d33] hover:text-[#111114]",
                  ].join(" ")
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>

      <main id="main-content" className="mx-auto w-full max-w-4xl flex-1 px-4 py-6 sm:px-6 sm:py-10">
        {children}
      </main>

      <footer className="mx-auto w-full max-w-4xl px-4 pb-8 pt-2 sm:px-6">
        <div className="flex items-center justify-center gap-1.5 text-center text-[13px] font-medium text-[#3f3f46]">
          <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 shrink-0 text-[#52525b]" aria-hidden="true">
            <rect x="3.25" y="7" width="9.5" height="6.75" rx="2" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span>Your video never leaves your device.</span>
        </div>
      </footer>
    </div>
  );
}
