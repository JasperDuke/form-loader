import type { Metadata, Viewport } from "next";
import { Figtree } from "next/font/google";
import { PublicEnvScript } from "next-runtime-env";
import { BRAND_LOGO, BRAND_NAME } from "@/lib/brand";
import "./globals.css";

const figtree = Figtree({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-sans",
});

export const metadata: Metadata = {
  title: BRAND_NAME,
  description: "Upload documents, run extraction workflows, and track submissions.",
  icons: { icon: { url: BRAND_LOGO, type: "image/svg+xml" } },
};

export const viewport: Viewport = { themeColor: "#1b1631" };

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <PublicEnvScript />
      </head>
      <body className={`${figtree.variable} font-sans antialiased`}>
        {children}
      </body>
    </html>
  );
}
