import type { ReactNode } from "react";

/** Apple-inspired centered product page frame with projector-safe contrast. */
export function PlainPage(props: { title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[700px] font-sans text-[#111114]">
      <header className="mb-6 flex flex-col gap-2 sm:mb-8">
        <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.028em] text-[#111114] sm:text-[34px]">
          {props.title}
        </h1>
        <p className="max-w-[56ch] text-[15px] leading-relaxed text-[#3f3f46] sm:text-[17px] sm:leading-[1.47]">
          {props.intro}
        </p>
      </header>
      <div className="flex flex-col gap-5 sm:gap-6">{props.children}</div>
    </div>
  );
}
