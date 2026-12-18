import type { Metadata } from "next";

export const metadata: Metadata = { title: "Operator dashboard — Pallas" };

export default function OperatorLayout({ children }: LayoutProps<"/operator">) {
  return children;
}
