import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

const inter = localFont({
  src: "./_pallas/fonts/inter.woff2", weight: "100 900", variable: "--inter", display: "swap",
});
const cinzel = localFont({
  src: "./_pallas/fonts/cinzel.woff2", weight: "400 900", variable: "--cinzel", display: "swap",
});
const cormorant = localFont({
  src: "./_pallas/fonts/cormorant-garamond.woff2", weight: "500", style: "italic", variable: "--cormorant", display: "swap",
});

export const metadata: Metadata = {
  title: "Pallas — Wisdom on every call.",
  description: "Pallas spots signs of a phone scam, pauses the call and gives someone you trust time to help.",
  robots: { index: false, follow: false },
  icons: { icon: "/pallas/owl.svg" },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#F7F5F0" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} ${cinzel.variable} ${cormorant.variable}`}>
      <body>{children}</body>
    </html>
  );
}
