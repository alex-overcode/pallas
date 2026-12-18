import type { Metadata } from "next";

export const metadata: Metadata = { title: "Simulation · No real calls — Pallas" };

export default function DemoLayout({ children }: LayoutProps<"/demo">) {
  return children;
}
