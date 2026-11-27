import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "EMAIL SHOP — Free Email Toolkit",
  description: "Extract, verify, sort and send email with EMAIL SHOP.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}