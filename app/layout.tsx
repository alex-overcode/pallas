import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

const geist = localFont({
  src: "./_pallas/fonts/geist.woff2",
  weight: "100 900",
  variable: "--geist",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Pallas — Wisdom on every call.",
  description: "Pallas spots signs of a phone scam, pauses the call and gives someone you trust time to help.",
  robots: { index: false, follow: false },
  icons: { icon: "/pallas/helmet.svg" },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#070809" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={geist.variable}>
      <body>{children}</body>
    </html>
  );
}
